import type { DevRuntime } from 'rolldown/experimental/runtime'
import { expect, onTestFinished, test, vi } from 'vitest'
import type { HotPayload } from '#types/hmrPayload'
import { genSourceMapUrl } from '../../node/server/sourcemap'
import type { ModuleRunnerTransportHandlers } from '../../shared/moduleRunnerTransport'
import { promiseWithResolvers } from '../../shared/utils'
import { createDefaultImportMeta } from '../createImportMeta'
import { ModuleRunner } from '../runner'
import type { ModuleRunnerOptions } from '../types'

/**
 * Code that calls `run` with the runtime that runs the code. `run` is copied
 * as source text, so it can use only its arguments.
 */
function runtimeCode<A extends unknown[]>(
  run: (runtime: DevRuntime, ...args: A) => void,
  ...args: A
): string {
  const argList = args.map((arg) => `, ${JSON.stringify(arg)}`).join('')
  return `(${run.toString()})(__rolldown_runtime__${argList});`
}

/** Vite's own answer to a pull that the dev engine cannot serve */
const reloadNeeded = (reason: string) =>
  runtimeCode((runtime, reason) => runtime.reloadNeeded(reason), reason)

/** The output at gen 1 runs `main.js -> dep.js`, and `dep.js` accepts itself. */
const files: Record<string, string> = {
  'main.js': runtimeCode((runtime) => {
    runtime.registerGraph({
      ids: ['main.js', 'dep.js'],
      localCount: 2,
      edges: [[1], []],
      nums: [0, 1],
      epoch: 7,
      entries: [0],
    })
    const depHot = runtime.createModuleHotContext('dep.js')
    runtime.registerModule('dep.js', { exports: { value: 'old' } })
    depHot.accept()
    runtime.createModuleHotContext('main.js')
    runtime.registerModule('main.js', {
      exports: {
        get value() {
          return runtime.loadExports('dep.js').value
        },
      },
    })
  }),
}

/**
 * A patch rendered at `gen`. It catches up every update after gen 1, and each
 * of them changed `dep.js`.
 */
const depPatch = (gen: number, value: string) =>
  runtimeCode(
    (runtime, gen, value) => {
      const payload = runtime.beginPayload(gen)
      const missed = []
      for (let missedGen = 2; missedGen <= gen; missedGen++) {
        missed.push({
          gen: missedGen,
          changedIds: ['dep.js'],
          staleIds: ['dep.js'],
        })
      }
      payload.catchUp(missed)
      payload.registerGraph({
        ids: ['dep.js'],
        localCount: 1,
        edges: [[]],
        nums: [1],
      })
      payload.registerFactory('dep.js', (id) => {
        const hot = runtime.createModuleHotContext(id)
        runtime.registerModule(id, { exports: { value } })
        hot.accept()
      })
    },
    gen,
    value,
  )

function createRunner({
  hmr = true,
  createImportMeta,
}: {
  hmr?: boolean
  createImportMeta?: ModuleRunnerOptions['createImportMeta']
} = {}) {
  let handlers: ModuleRunnerTransportHandlers | undefined
  const patchQueries: URLSearchParams[] = []
  const sent: HotPayload[] = []
  const server: {
    answerPatch?: (query: URLSearchParams) => string | Promise<string>
  } = {}
  const runner = new ModuleRunner({
    rolldownRuntime: true,
    createImportMeta,
    hmr: hmr ? { logger: false } : false,
    sourcemapInterceptor: false,
    transport: {
      connect: (h) => {
        handlers = h
      },
      send: (payload) => {
        sent.push(payload)
      },
      invoke: async (payload) => {
        const { name, data } = (payload as any).data
        if (name === 'getBuiltins') return { result: [] }
        if (name === 'resetBundledDevClient') return { result: undefined }
        const url: string = data[0]
        const [path, query] = url.slice(1).split('?')
        let code = files[path]
        if (query) {
          const params = new URLSearchParams(query)
          patchQueries.push(params)
          code = await server.answerPatch!(params)
        }
        const isEntry = path === 'main.js'
        return {
          result: {
            code,
            url,
            id: query ? `/out${url}` : url,
            file: `/out/${path}`,
            invalidate: false,
            rolldownModuleId: isEntry ? path : undefined,
            rolldownGeneration: isEntry ? 1 : undefined,
          },
        }
      },
    },
  })
  return { runner, handlers: handlers!, patchQueries, sent, server }
}

test('a payload that an update pulls settles while the runtime still misses an update', async () => {
  const { runner, handlers, server, sent } = createRunner()
  onTestFinished(() => runner.close())
  await runner.import('/main.js')
  const runtime = runner['rolldownDevRuntime']!
  const importPatch = vi.spyOn(runtime, 'importPatch')

  // The push of gen 3 skips gen 2, and the first patch catches up only gen 2.
  // So the update waits for a payload, and after the payload ran the runtime
  // still misses gen 3.
  const firstRequest = promiseWithResolvers<void>()
  const firstPatch = promiseWithResolvers<string>()
  server.answerPatch = () => {
    firstRequest.resolve()
    return firstPatch.promise
  }
  handlers.onMessage({
    type: 'bundled-dev-update',
    changedIds: ['dep.js'],
    staleIds: ['dep.js'],
    gen: 3,
    seq: 1,
  } satisfies HotPayload)
  await firstRequest.promise
  // the next pull of the update gets the catch-up of gen 3
  server.answerPatch = () => depPatch(3, 'newer')
  firstPatch.resolve(depPatch(2, 'new'))

  // A payload that waited for the catch-up of gen 3 would wait for the update
  // that waits for the payload, and the test would time out.
  await importPatch.mock.results[0]!.value
  expect(runtime.missedUpdate()).toBe(true)

  await runner._bundledDevHmrClient!.catchUpMissedUpdates()
  expect(runtime.missedUpdate()).toBe(false)
  expect(runtime.loadExports('dep.js').value).toBe('newer')
  expect(
    sent.filter(
      (p) =>
        p.type === 'custom' && p.event === 'vite:bundled-dev:reload-needed',
    ),
  ).toStrictEqual([])
})

test('the runner sends a long query in the request and never posts it', async () => {
  const { runner, server, patchQueries } = createRunner()
  onTestFinished(() => runner.close())
  server.answerPatch = () => '// nothing to install'

  // 60000 executed modules: the set `e` alone is a bitset of 10000 characters.
  const runtime = runner['rolldownDevRuntime']!
  const ids = Array.from({ length: 60000 }, (_, i) => `m${i}.js`)
  runtime.registerGraph({
    ids,
    localCount: ids.length,
    edges: ids.map(() => []),
    nums: ids.map((_, i) => i + 2),
  })
  for (const id of ids) runtime.registerModule(id, { exports: {} })
  const requestQuery = vi.spyOn(runtime, 'requestQuery')
  await runtime.pullPatch(new Set())

  expect(requestQuery).toHaveBeenCalledOnce()
  // a posted query comes back as `t=<token>&n=<nonce>`
  await expect(requestQuery.mock.results[0]!.value).resolves.not.toMatch(/^t=/)
  expect(patchQueries.at(-1)!.get('e')!.length).toBeGreaterThan(6000)
})

test('a payload requested before a full reload runs against the runtime that asked for it', async () => {
  const { runner, sent, server } = createRunner()
  onTestFinished(() => runner.close())
  await runner.import('/main.js')
  const oldRuntime = runner['rolldownDevRuntime']!

  const patch = promiseWithResolvers<string>()
  server.answerPatch = () => patch.promise
  const pull = oldRuntime.pullPatch(new Set(['dep.js']))
  await runner._resetBundledDevRuntime()
  const newRuntime = runner['rolldownDevRuntime']!
  expect(newRuntime).not.toBe(oldRuntime)

  patch.resolve(reloadNeeded('x'))
  await pull

  expect(oldRuntime.reloadReason).toBe('x')
  expect(newRuntime.reloadReason).toBeUndefined()
  expect(
    sent.filter(
      (p) =>
        p.type === 'custom' && p.event === 'vite:bundled-dev:reload-needed',
    ),
  ).toStrictEqual([])
})

/**
 * A runner whose first payload stops before the runner builds its context:
 * after `_importPayload` let it run, so a full reload can swap the runtime
 * there.
 */
function createRunnerWithHeldPayload() {
  const reached = promiseWithResolvers<void>()
  const release = promiseWithResolvers<void>()
  let hold = true
  const created = createRunner({
    hmr: false,
    createImportMeta: async (path) => {
      if (hold && path.endsWith('__rolldown_hmr_patch.js')) {
        hold = false
        reached.resolve()
        await release.promise
      }
      return createDefaultImportMeta(path)
    },
  })
  onTestFinished(() => created.runner.close())
  return {
    ...created,
    payloadReached: reached.promise,
    releasePayload: () => release.resolve(),
  }
}

test('a payload that a full reload overtakes while it starts runs against the runtime that asked for it', async () => {
  const { runner, server, payloadReached, releasePayload } =
    createRunnerWithHeldPayload()
  const oldRuntime = runner['rolldownDevRuntime']!

  server.answerPatch = () => reloadNeeded('old')
  const pull = oldRuntime.pullPatch(new Set())
  await payloadReached
  await runner._resetBundledDevRuntime()
  const newRuntime = runner['rolldownDevRuntime']!
  expect(newRuntime).not.toBe(oldRuntime)
  releasePayload()
  await Promise.allSettled([pull])

  // A Reload answer to the old request must not mark the new runtime, or the
  // runner would start again from the output a second time.
  expect(newRuntime.reloadReason).toBeUndefined()
  expect(runner['rolldownDevRuntimeNeedsReset']).toBe(false)
})

test('a payload of an old runtime runs against it when a new runtime asks for the same URL', async () => {
  const { runner, server, payloadReached, releasePayload } =
    createRunnerWithHeldPayload()
  const oldRuntime = runner['rolldownDevRuntime']!
  const importPatch = vi.spyOn(oldRuntime, 'importPatch')

  server.answerPatch = () => reloadNeeded('old')
  const pull = oldRuntime.pullPatch(new Set())
  await payloadReached
  await runner._resetBundledDevRuntime()
  const newRuntime = runner['rolldownDevRuntime']!
  // The runtimes of a runner never build the same URL, but which runtime a
  // payload runs against must not depend on that.
  server.answerPatch = () => '// nothing to install'
  await runner._importPayload(newRuntime, importPatch.mock.calls[0]![0])
  releasePayload()
  await Promise.allSettled([pull])

  expect(oldRuntime.reloadReason).toBe('old')
  expect(newRuntime.reloadReason).toBeUndefined()
  expect(runner['rolldownDevRuntimeNeedsReset']).toBe(false)
})

test('the runtimes of a runner never pull the same URL', async () => {
  const { runner, server, patchQueries } = createRunner({ hmr: false })
  onTestFinished(() => runner.close())
  server.answerPatch = () => '// nothing to install'
  const oldRuntime = runner['rolldownDevRuntime']!
  await oldRuntime.pullPatch(new Set())
  await oldRuntime.pullPatch(new Set())
  await runner._resetBundledDevRuntime()
  const newRuntime = runner['rolldownDevRuntime']!

  await newRuntime.pullPatch(new Set())
  // module code from before the full reload still pulls with the old runtime
  await oldRuntime.pullPatch(new Set())

  const queries = patchQueries.map((query) => query.toString())
  expect(queries).toHaveLength(4)
  expect(new Set(queries).size).toBe(4)
})

// A real edit does not give, on demand, a newer payload that marks the factory
// stale and sends no new one during the import.
test('the runner releases the old sourcemap when a newer payload removes its factory during import', async () => {
  const { runner, server } = createRunner({ hmr: false })
  onTestFinished(() => runner.close())
  const runtime = runner['rolldownDevRuntime']!
  // the runtime releases only payloads it pulled, so the test pulls them
  const importPatch = vi.spyOn(runtime, 'importPatch')
  const pullUrl = (i: number) => importPatch.mock.calls[i]?.[0]
  const olderEvaluated = promiseWithResolvers<void>()
  const finishOlderImport = promiseWithResolvers<void>()
  const evaluate = runner.evaluator.runInlinedModule.bind(runner.evaluator)
  vi.spyOn(runner.evaluator, 'runInlinedModule').mockImplementation(
    async (context, code, module) => {
      await evaluate(context, code, module)
      if (module.url === pullUrl(0)) {
        olderEvaluated.resolve()
        await finishOlderImport.promise
      }
    },
  )

  const map = JSON.stringify({
    version: 3,
    sources: ['lazy.ts'],
    names: [],
    mappings: 'AAAA',
  })
  const sourcemap = `//# sourceMappingURL=${genSourceMapUrl(map)}`
  const nonce = (query: URLSearchParams) => Number(query.get('n'))
  server.answerPatch = (query) =>
    runtimeCode((runtime, nonce) => {
      runtime.beginPayload(1, nonce).registerFactory('lazy.js', () => {})
    }, nonce(query)) + `\n${sourcemap}`
  const olderImport = runtime.pullPatch(new Set())
  try {
    await Promise.race([olderEvaluated.promise, olderImport])
    const olderId = `/out${pullUrl(0)}`
    expect(runtime.factories.has('lazy.js')).toBe(true)
    expect(
      runner.evaluatedModules.getModuleSourceMapById(olderId),
    ).not.toBeNull()

    server.answerPatch = (query) =>
      runtimeCode((runtime, nonce) => {
        runtime
          .beginPayload(2, nonce)
          .catchUp([{ gen: 2, staleIds: ['lazy.js'] }])
      }, nonce(query)) + `\n${sourcemap}`
    await runtime.pullPatch(new Set())
    expect(runtime.factories.has('lazy.js')).toBe(false)
  } finally {
    finishOlderImport.resolve()
    await olderImport
  }

  const olderId = `/out${pullUrl(0)}`
  const newerId = `/out${pullUrl(1)}`
  expect(runner.evaluatedModules.getModuleSourceMapById(olderId)).toBeNull()
  expect(runner.evaluatedModules.getModuleSourceMapById(newerId)).toBeNull()
})
