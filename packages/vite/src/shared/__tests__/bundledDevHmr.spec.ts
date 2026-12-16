import { DevRuntime } from 'rolldown/experimental/runtime'
import { describe, expect, test } from 'vitest'
import type { BundledDevUpdatePayload, HotPayload } from '#types/hmrPayload'
import { BundledDevHMRClient, BundledDevHMRContext } from '../bundledDevHmr'
import type { NormalizedModuleRunnerTransport } from '../moduleRunnerTransport'

const EPOCH = 7

/**
 * A page that ran the full build `main -> dep` (numbers 0 and 1), where `dep`
 * accepts itself. `importPatch` answers each request with `respond`.
 */
function setup() {
  const sent: HotPayload[] = []
  const transport: NormalizedModuleRunnerTransport = {
    send: async (payload) => {
      sent.push(payload)
    },
    invoke: async () => {
      throw new Error('unused')
    },
  }
  const runtime = new DevRuntime()
  const requests: URLSearchParams[] = []
  let respond: (request: URLSearchParams) => void = () => {}
  runtime.importPatch = async (url: string) => {
    const request = new URLSearchParams(url.slice(url.indexOf('?') + 1))
    requests.push(request)
    respond(request)
  }
  let beforeApplyCalls = 0
  const client = new BundledDevHMRClient(
    { error: () => {}, debug: () => {} },
    transport,
    runtime,
    {
      partialAccept: false,
      beforeApply: () => {
        beforeApplyCalls++
        return 'continue'
      },
    },
  )
  runtime.hooks = {
    createModuleHotContext: (id: string) =>
      new BundledDevHMRContext(client, id),
    onModuleCacheRemoval: (id: string) => client.handleModuleCacheRemoval(id),
    onMissingFactory: (id: string) => client.handleMissingFactory(id),
    onReloadNeeded: (reason: string) => client.handleReloadNeeded(reason),
    onCaughtUp: () => client.catchUpMissedUpdates(),
  }

  const accepted: unknown[] = []
  runtime.registerGraph({
    ids: ['main', 'dep'],
    localCount: 2,
    edges: [[1], []],
    nums: [0, 1],
    epoch: EPOCH,
    entries: [0],
  })
  runtime.registerModule('dep', { exports: { value: 0 } })
  runtime.registerModule('main', { exports: {} })
  new BundledDevHMRContext(client, 'dep').accept((mod: unknown) =>
    accepted.push(mod),
  )

  /** What a patch rendered at `gen` runs first */
  const payload = (gen: number) => runtime.beginPayload(gen)

  /** The rows and the factory of `dep` in a patch rendered at `gen` */
  const shipDep = (gen: number, value: number, scope = payload(gen)) => {
    scope.registerGraph({ ids: ['dep'], localCount: 1, edges: [[]], nums: [1] })
    scope.registerFactory('dep', (id) =>
      runtime.registerModule(id, { exports: { value } }),
    )
  }

  const settle = () =>
    (client as unknown as { applyQueue: Promise<void> }).applyQueue
  let seq = 0
  const push = (update: Omit<BundledDevUpdatePayload, 'type' | 'seq'>) => {
    client.handlePush({ type: 'bundled-dev-update', seq: ++seq, ...update })
    return settle()
  }

  const reloadReasons = () =>
    sent.flatMap((payload) =>
      payload.type === 'custom' &&
      payload.event === 'vite:bundled-dev:reload-needed'
        ? [payload.data.reason as string]
        : [],
    )

  return {
    runtime,
    client,
    requests,
    accepted,
    payload,
    shipDep,
    push,
    settle,
    reloadReasons,
    beforeApplyCalls: () => beforeApplyCalls,
    setRespond: (fn: typeof respond) => {
      respond = fn
    },
  }
}

describe('BundledDevHMRClient', () => {
  // server-bundled-dev.spec.ts runs more cases of this client on real output

  test('requests a full reload when the request fails', async () => {
    const t = setup()
    // a healthy server never fails the request
    t.setRespond(() => {
      throw new Error('500')
    })

    await t.push({ changedIds: ['dep'], staleIds: ['dep'], gen: 1 })

    expect(t.accepted).toStrictEqual([])
    expect(t.runtime.isExecuted('dep')).toBe(true)
    expect(t.reloadReasons()).toStrictEqual([
      'failed to request the hmr patch: Error: 500',
    ])
  })

  test('requests a full reload when the server answers with a reload', async () => {
    for (const { reason, gen } of [
      { reason: 'the epoch does not match', gen: 1 },
      // an engine full reload at gen 1 sends no push
      { reason: 'generation 0 is too old to catch up', gen: 2 },
    ]) {
      const t = setup()
      // what the body of a reload answer runs
      t.setRespond(() => t.runtime.reloadNeeded(reason))

      await t.push({ changedIds: ['dep'], staleIds: ['dep'], gen })

      expect(t.requests).toHaveLength(1)
      expect(t.accepted).toStrictEqual([])
      expect(t.runtime.isExecuted('dep')).toBe(true)
      expect(t.reloadReasons()).toStrictEqual([reason])
    }
  })

  test('requests a full reload when the code is still missing', async () => {
    const t = setup()
    // only an empty answer gets here: the engine ships each factory it is asked for

    await t.push({ changedIds: ['dep'], staleIds: ['dep'], gen: 1 })

    expect(t.requests).toHaveLength(2)
    expect(t.runtime.isExecuted('dep')).toBe(true)
    expect(t.reloadReasons()).toStrictEqual([
      'no factory for dep after 2 requests',
    ])
  })

  test('requests a full reload on a sequence gap', async () => {
    const t = setup()
    // only a lost push gives a gap
    t.client.handlePush({
      type: 'bundled-dev-update',
      changedIds: ['dep'],
      staleIds: ['dep'],
      gen: 1,
      seq: 2,
    })
    await t.settle()

    expect(t.requests).toHaveLength(0)
    expect(t.reloadReasons()).toStrictEqual([
      'hmr update sequence gap (expected 1, got 2)',
    ])
  })

  test('prepares the update again when a catch-up drops its code before the apply', async () => {
    const t = setup()
    // real output has no point to hold between the prepare and the apply
    let caughtUp = false
    new BundledDevHMRContext(t.client, 'main').on(
      'vite:beforeUpdate',
      async () => {
        if (caughtUp) return
        caughtUp = true
        // a lazy chunk requested before the push lands: dep changed again at gen 2
        t.payload(2).catchUp([
          { gen: 2, changedIds: ['dep'], staleIds: ['dep'] },
        ])
      },
    )
    t.setRespond(() =>
      t.requests.length === 1 ? t.shipDep(1, 1) : t.shipDep(2, 2),
    )

    await t.push({ changedIds: ['dep'], staleIds: ['dep'], gen: 1 })

    expect(t.requests).toHaveLength(2)
    expect(t.requests[1].get('g')).toBe('2')
    expect(t.accepted).toStrictEqual([{ value: 2 }])
    expect(t.runtime.appliedGen).toBe(2)
    expect(t.reloadReasons()).toStrictEqual([])
  })

  test('a catch-up that only repeats the update in progress is not counted', async () => {
    const t = setup()
    // two such answers come only from pulls that left before the push
    let pulls = 0
    t.setRespond(() => {
      pulls++
      // a pull that left before this push brings the push's own change again
      const scope = t.payload(1)
      scope.catchUp([{ gen: 1, changedIds: ['dep'], staleIds: ['dep'] }])
      if (pulls === 2) t.shipDep(1, 1, scope)
    })

    await t.push({ changedIds: ['dep'], staleIds: ['dep'], gen: 1 })

    expect(pulls).toBe(2)
    expect(t.accepted).toStrictEqual([{ value: 1 }])
    expect(t.reloadReasons()).toStrictEqual([])
  })

  test('an update older than a build error does not clear the error', async () => {
    const t = setup()
    // only the browser client calls `recordError`
    t.setRespond(() => {
      // the next build failed while this pull waited for the bundler
      t.client.recordError()
      t.shipDep(1, 1)
    })
    await t.push({ changedIds: ['dep'], staleIds: ['dep'], gen: 1 })
    expect(t.accepted).toStrictEqual([{ value: 1 }])
    expect(t.beforeApplyCalls()).toBe(0)

    // the update that fixes the error is newer
    t.setRespond(() => t.shipDep(2, 2))
    await t.push({ changedIds: ['dep'], staleIds: ['dep'], gen: 2 })
    expect(t.accepted).toStrictEqual([{ value: 1 }, { value: 2 }])
    expect(t.beforeApplyCalls()).toBe(1)
  })

  test('a queued update older than a build error does not clear the error', async () => {
    const t = setup()
    // only the browser client calls `recordError`
    let pulls = 0
    t.setRespond(() => {
      pulls++
      if (pulls === 1) {
        // while this pull waits, build 2 succeeds and build 3 fails
        t.client.handlePush({
          type: 'bundled-dev-update',
          changedIds: ['dep'],
          staleIds: ['dep'],
          gen: 2,
          seq: 2,
        })
        t.client.recordError()
        t.shipDep(1, 1)
      } else {
        t.shipDep(pulls, pulls)
      }
    })

    await t.push({ changedIds: ['dep'], staleIds: ['dep'], gen: 1 })
    // `push` returned the queue from before gen 2 joined it
    await t.settle()
    expect(t.accepted).toStrictEqual([{ value: 1 }, { value: 2 }])
    expect(t.beforeApplyCalls()).toBe(0)

    // the build that fixes the error is newer
    t.client.handlePush({
      type: 'bundled-dev-update',
      changedIds: ['dep'],
      staleIds: ['dep'],
      gen: 3,
      seq: 3,
    })
    await t.settle()
    expect(t.accepted).toStrictEqual([{ value: 1 }, { value: 2 }, { value: 3 }])
    expect(t.beforeApplyCalls()).toBe(1)
    expect(t.reloadReasons()).toStrictEqual([])
  })

  test('an update of modules that never ran clears a build error', async () => {
    const t = setup()
    // only the browser client calls `recordError`
    t.client.recordError()
    // the update that fixes the error changes only a module this page never ran
    await t.push({ changedIds: ['lazy'], staleIds: ['lazy'], gen: 1 })
    expect(t.requests).toHaveLength(0)
    expect(t.beforeApplyCalls()).toBe(1)
    expect(t.runtime.appliedGen).toBe(1)

    // an update older than the error does not clear it
    t.client.handlePush({
      type: 'bundled-dev-update',
      changedIds: ['lazy'],
      staleIds: ['lazy'],
      gen: 2,
      seq: 2,
    })
    t.client.recordError()
    await t.settle()
    expect(t.beforeApplyCalls()).toBe(1)
  })

  describe('the server state', () => {
    test('pulls the updates it missed when the server is at a newer generation', async () => {
      const t = setup()
      // the pushes of gen 1 and gen 2 went out before this client registered
      t.setRespond(() => {
        const scope = t.payload(2)
        scope.catchUp([
          { gen: 1, changedIds: ['dep'], staleIds: ['dep'] },
          { gen: 2, changedIds: ['dep'], staleIds: ['dep'] },
        ])
        t.shipDep(2, 2, scope)
      })

      t.client.handleState({ type: 'bundled-dev-state', gen: 2, outputGen: 0 })
      await t.settle()

      expect(t.requests[0].get('g')).toBe('0')
      expect(t.accepted).toStrictEqual([{ value: 2 }])
      expect(t.runtime.knownGen).toBe(2)
      expect(t.runtime.appliedGen).toBe(2)
      expect(t.reloadReasons()).toStrictEqual([])
    })

    test('pulls nothing when the client is at the generation of the server', async () => {
      const t = setup()
      t.client.handleState({ type: 'bundled-dev-state', gen: 0, outputGen: 0 })
      await t.settle()
      expect(t.requests).toHaveLength(0)
    })

    test('a client that does not know its generation compares the one of the stored output', async () => {
      const t = setup()
      // a page whose HTML has no generation (backend integration)
      t.runtime.knownGen = -1
      t.client.handleState({ type: 'bundled-dev-state', gen: 3, outputGen: 3 })
      await t.settle()
      expect(t.requests).toHaveLength(0)

      t.setRespond(() => t.payload(4).catchUp([]))
      t.client.handleState({ type: 'bundled-dev-state', gen: 4, outputGen: 3 })
      await t.settle()
      // the server fills in the generation of the stored output
      expect(t.requests[0].has('g')).toBe(false)
      expect(t.runtime.knownGen).toBe(4)
    })
  })
})
