import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { DevRuntime } from 'rolldown/experimental/runtime'
import { type MockInstance, onTestFailed, vi } from 'vitest'
import type { BundledDevUpdatePayload } from '#types/hmrPayload'
import type { ModuleRunner } from '../../../../module-runner'
import type { BundledDevHMRClient } from '../../../../shared/bundledDevHmr'
import { BUNDLED_DEV_HMR_PATCH_FILENAME } from '../../../../shared/constants'
import { promiseWithResolvers } from '../../../../shared/utils'
import type { BundledDev } from '../../../server/bundledDev'
import { createServerModuleRunner } from '../serverModuleRunner'
import { runnerTest } from './utils'

type Push = BundledDevUpdatePayload

/** A call that a hook stopped. `release()` lets it go on. */
export interface HeldCall<T> {
  reached: Promise<T>
  release: () => void
}

/** Pushes that reached the runner's client but were not handed to it. */
export interface PushGate {
  next: () => Promise<Push>
  deliver: (push: Push) => void
  /** The client never gets the push, as if the message was lost */
  drop: (push: Push) => void
}

/** A payload the runner fetched, and the module id its sourcemap is kept under */
export interface FetchedPayload {
  url: string
  id: string
}

/**
 * `edit`, `holdPushes` and `settle` need a runner with HMR: a runner without
 * HMR gets no pushes.
 */
export interface BundledDevControl {
  /** Writes `file` and resolves with the real push that names it. */
  edit: (file: string, next: string) => Promise<Push>
  holdPushes: () => PushGate
  /**
   * Holds the next pull that `match` accepts. `render-later` renders the
   * patch after `release()`, so the answer has the edits made in between.
   * `render-now` renders it at once and holds only the answer: `reached`
   * resolves when the patch is rendered.
   */
  holdPull: (
    match: (query: URLSearchParams) => boolean,
    mode: 'render-later' | 'render-now',
  ) => HeldCall<URLSearchParams>
  /** Holds the result of the next fetch of a URL that `match` accepts. */
  holdFetch: (match: (url: string) => boolean) => HeldCall<string>
  /**
   * The dev engine answers the next pull with a reload, and Vite turns that
   * into its own reload body.
   */
  answerReload: (reason: string) => void
  /** The queries of the pulls the server rendered */
  pulls: () => URLSearchParams[]
  /**
   * The queries the dev engine rendered: Vite resolved their tokens and
   * filled in `g`
   */
  enginePulls: () => URLSearchParams[]
  /** The payloads the runner fetched, in order */
  payloads: () => FetchedPayload[]
  /**
   * The runtime a runner uses now, by default the fixture runner. A full
   * reload replaces it.
   */
  runtime: (runner?: ModuleRunner) => DevRuntime
  /**
   * Resolves when the server got the next build output of the dev engine,
   * with the error of a failed build
   */
  nextOutput: () => Promise<Error | undefined>
  /** The reasons of the full reloads the runners asked the server for */
  reloadNeeded: () => string[]
  /**
   * Waits until the client of a runner, by default the fixture runner, has
   * no queued update and no pull of dropped factories left
   */
  settle: (runner?: ModuleRunner) => Promise<void>
  /**
   * Starts another runner. Its client registers now, so it gets only the
   * pushes from now on. Close the fixture runner first: all runners get the
   * pushes of every client, as they share the HMR channel.
   */
  openRunner: () => ModuleRunner
}

interface Hold<T, Extra = object> {
  match: (value: T) => boolean
  reached: (value: T) => void
  released: Promise<void>
  extra: Extra
}

function createHold<T, Extra>(
  holds: Hold<T, Extra>[],
  match: (value: T) => boolean,
  extra: Extra,
): HeldCall<T> {
  const reached = promiseWithResolvers<T>()
  const released = promiseWithResolvers<void>()
  holds.push({
    match,
    reached: reached.resolve,
    released: released.promise,
    extra,
  })
  return { reached: reached.promise, release: () => released.resolve() }
}

/** Removes and returns the first hold that matches `value` */
function takeHold<T, Extra>(
  holds: Hold<T, Extra>[],
  value: T,
): Hold<T, Extra> | undefined {
  const index = holds.findIndex((hold) => hold.match(value))
  if (index === -1) return undefined
  return holds.splice(index, 1)[0]
}

/**
 * A runner on real bundled dev output. Each test gets its own copy of
 * `files`, as the engine watches and rebuilds them.
 */
export const bundledDevTest = runnerTest
  .extend('files', {} as Record<string, string>)
  .extend('entries', ['./main.js'])
  .extend('root', ({ files }, { onCleanup }) => {
    // module ids use the real path: on macOS the temp dir is a symlink, and
    // on Windows it can have short (8.3) names that only `.native` expands
    const root = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), 'vite-bundled-dev-')),
    )
    onCleanup(() =>
      // Windows can still hold a file of the closed watcher for a moment
      fs.rmSync(root, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100,
      }),
    )
    for (const [file, code] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
      fs.writeFileSync(path.join(root, file), code)
    }
    return root
  })
  .extend('fullBundle', ({ entries }) => entries)
  .extend('config', ({ root }) => ({
    root,
    server: { hmr: true, watch: { usePolling: true, interval: 10 } },
  }))
  .extend('bundled', async ({ root, runner, environment }, { onCleanup }) => {
    const bundledDev: BundledDev = environment.bundledDev!
    const hmrClient = runner._bundledDevHmrClient
    const needsHmr = () => {
      if (!hmrClient) throw new Error('the runner has no HMR')
      return hmrClient
    }

    let pushWaiters: { file: string; resolve: (push: Push) => void }[] = []
    let gate: { held: Push[]; waiters: ((push: Push) => void)[] } | undefined
    // the client that got each held push
    const receivers = new WeakMap<Push, (push: Push) => void>()
    const spies: MockInstance[] = []
    const watchPushes = (client: BundledDevHMRClient) => {
      const handlePush = client.handlePush.bind(client)
      const spy = vi.spyOn(client, 'handlePush').mockImplementation((push) => {
        const named = pushWaiters.filter(({ file }) =>
          push.changedIds.some((id) => id.endsWith(`/${file}`)),
        )
        pushWaiters = pushWaiters.filter((waiter) => !named.includes(waiter))
        for (const { resolve } of named) resolve(push)
        if (!gate) return handlePush(push)
        receivers.set(push, handlePush)
        const waiter = gate.waiters.shift()
        if (waiter) waiter(push)
        else gate.held.push(push)
      })
      spies.push(spy)
    }
    if (hmrClient) watchPushes(hmrClient)

    const pulls: URLSearchParams[] = []
    const pullHolds: Hold<
      URLSearchParams,
      { mode: 'render-later' | 'render-now' }
    >[] = []
    const renderPatch = bundledDev.renderPatch.bind(bundledDev)
    const renderSpy = vi
      .spyOn(bundledDev, 'renderPatch')
      .mockImplementation(async (query) => {
        const params = new URLSearchParams(query)
        pulls.push(params)
        const hold = takeHold(pullHolds, params)
        if (!hold) return renderPatch(query)
        if (hold.extra.mode === 'render-later') {
          hold.reached(params)
          await hold.released
          return renderPatch(query)
        }
        const result = await renderPatch(query)
        hold.reached(params)
        await hold.released
        return result
      })

    const fetchHolds: Hold<string>[] = []
    const payloads: FetchedPayload[] = []
    const fetchModule = environment.fetchModule.bind(environment)
    const fetchSpy = vi
      .spyOn(environment, 'fetchModule')
      .mockImplementation(async (url, ...rest) => {
        const result = await fetchModule(url, ...rest)
        if (
          url.startsWith(`/${BUNDLED_DEV_HMR_PATCH_FILENAME}?`) &&
          'id' in result
        ) {
          payloads.push({ url, id: result.id })
        }
        const hold = takeHold(fetchHolds, url)
        if (hold) {
          hold.reached(url)
          await hold.released
        }
        return result
      })

    const reasons: string[] = []
    const onReloadNeeded = (payload: { reason: string }) => {
      reasons.push(payload.reason)
    }
    environment.hot.on('vite:bundled-dev:reload-needed', onReloadNeeded)

    // A silent reload request and a server full reload both leave a test's
    // log short, so a failed test names them
    let runnerReloads = 0
    let settledState = 'never settled'
    if (hmrClient) {
      const reset = hmrClient.resetForFullReload.bind(hmrClient)
      spies.push(
        vi.spyOn(hmrClient, 'resetForFullReload').mockImplementation((r) => {
          runnerReloads++
          return reset(r)
        }),
      )
    }
    onTestFailed(() => {
      console.error(
        `[bundled dev harness] reload requests: ${JSON.stringify(reasons)}, ` +
          `runner full reloads: ${runnerReloads}, last settle: ${settledState}`,
      )
    })

    const engineRenderSpy = vi.spyOn(bundledDev['devEngine'], 'renderPatch')

    let outputWaiters: ((error: Error | undefined) => void)[] = []
    // the dev engine calls `handleOutput` through `this`, so a spy on the
    // instance sees it
    const outputHandler = bundledDev as unknown as {
      handleOutput: (result: unknown, ...rest: unknown[]) => void
    }
    const handleOutput = outputHandler.handleOutput.bind(bundledDev)
    spies.push(
      vi
        .spyOn(outputHandler, 'handleOutput')
        .mockImplementation((result, ...rest) => {
          handleOutput(result, ...rest)
          const waiters = outputWaiters
          outputWaiters = []
          for (const resolve of waiters) {
            resolve(result instanceof Error ? result : undefined)
          }
        }),
    )

    const openedRunners: ModuleRunner[] = []

    onCleanup(async () => {
      environment.hot.off('vite:bundled-dev:reload-needed', onReloadNeeded)
      for (const spy of spies) spy.mockRestore()
      await Promise.all(openedRunners.map((opened) => opened.close()))
      renderSpy.mockRestore()
      fetchSpy.mockRestore()
      engineRenderSpy.mockRestore()
    })

    const control: BundledDevControl = {
      edit(file, next) {
        needsHmr()
        const { promise, resolve } = promiseWithResolvers<Push>()
        pushWaiters.push({ file, resolve })
        fs.writeFileSync(path.join(root, file), next)
        return promise
      },
      holdPushes() {
        needsHmr()
        const held: NonNullable<typeof gate> = { held: [], waiters: [] }
        gate = held
        return {
          next: () =>
            new Promise((resolve) => {
              const push = held.held.shift()
              if (push) resolve(push)
              else held.waiters.push(resolve)
            }),
          deliver: (push) => receivers.get(push)!(push),
          drop: () => {},
        }
      },
      holdPull: (match, mode) => createHold(pullHolds, match, { mode }),
      holdFetch: (match) => createHold(fetchHolds, match, {}),
      answerReload(reason) {
        engineRenderSpy.mockResolvedValueOnce({ type: 'Reload', reason })
      },
      pulls: () => [...pulls],
      enginePulls: () =>
        engineRenderSpy.mock.calls.map(([query]) => new URLSearchParams(query)),
      payloads: () => [...payloads],
      runtime: (of = runner) => of['rolldownDevRuntime']!,
      nextOutput() {
        const { promise, resolve } = promiseWithResolvers<Error | undefined>()
        outputWaiters.push(resolve)
        return promise
      },
      reloadNeeded: () => [...reasons],
      async settle(of = runner) {
        const client = of === runner ? needsHmr() : of._bundledDevHmrClient!
        // an update can queue another one (`invalidate()`, for example), and
        // a pull of dropped factories can bring a catch-up
        let queue
        do {
          queue = client['applyQueue']
          await queue
          await client['runtime'].refetching
        } while (
          queue !== client['applyQueue'] ||
          client['runtime'].refetching !== undefined
        )
        settledState =
          `reloadPending=${client['reloadPending']} lastSeq=${client['lastSeq']} ` +
          `appliedGen=${client['runtime'].appliedGen} knownGen=${client['runtime'].knownGen}`
      },
      openRunner() {
        const opened = createServerModuleRunner(environment)
        openedRunners.push(opened)
        watchPushes(opened._bundledDevHmrClient!)
        return opened
      },
    }
    return control
  })
