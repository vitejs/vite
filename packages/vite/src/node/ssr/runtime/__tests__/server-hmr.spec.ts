import fs from 'node:fs'
import { resolve } from 'node:path'
import { assert, describe, expect, onTestFinished, vi } from 'vitest'
import { createHMRHandlerForRunner } from '../../../../module-runner/hmrHandler'
import { promiseWithResolvers } from '../../../../shared/utils'
import { runnerTest as it } from './utils'

describe(
  'module runner hmr works as expected',
  () => {
    it.override('config', {
      server: {
        // override watch options because it's disabled by default
        watch: {},
        hmr: true,
      },
    })

    it('hmr options are defined', async ({ runner }) => {
      expect(runner.hmrClient).toBeDefined()

      const mod = await runner.import('/fixtures/hmr.js')
      expect(mod).toHaveProperty('hmr')
      expect(mod.hmr).toHaveProperty('accept')
    })

    it('correctly populates hmr client', async ({ runner }) => {
      const mod = await runner.import('/fixtures/d')
      expect(mod.d).toBe('a')

      const fixtureC = '/fixtures/c.ts'
      const fixtureD = '/fixtures/d.ts'

      assert(runner.hmrClient)
      expect(runner.hmrClient.hotModulesMap.size).toBe(2)
      expect(runner.hmrClient.dataMap.size).toBe(2)
      expect(runner.hmrClient.ctxToListenersMap.size).toBe(2)

      for (const fixture of [fixtureC, fixtureD]) {
        expect(runner.hmrClient.hotModulesMap.has(fixture)).toBe(true)
        expect(runner.hmrClient.dataMap.has(fixture)).toBe(true)
        expect(runner.hmrClient.ctxToListenersMap.has(fixture)).toBe(true)
      }
    })

    it('ignores updates for a pruned self-accepting module', async ({
      runner,
    }) => {
      const path = '/fixtures/hmr.js'
      const { hmr } = await runner.import(path)
      const accept = vi.fn()
      const dispose = vi.fn()
      const prune = vi.fn()
      hmr.accept(accept)
      hmr.dispose(dispose)
      hmr.prune(prune)

      const client = runner.hmrClient
      assert(client)
      await client.prunePaths([path])
      expect(dispose).toHaveBeenCalledTimes(1)
      expect(prune).toHaveBeenCalledTimes(1)

      await client.queueUpdate({
        type: 'js-update',
        path,
        acceptedPath: path,
        timestamp: Date.now(),
      })
      expect(accept).not.toHaveBeenCalled()
      expect(dispose).toHaveBeenCalledTimes(1)
    })

    it('evaluates a pruned module again when it is imported again', async ({
      runner,
      environment,
    }) => {
      const path = '/fixtures/hmr.js'
      const mod1 = await runner.import(path)
      const hot1 = mod1.hmr
      hot1.accept(() => {})
      hot1.data.value = 1
      const pruned = promiseWithResolvers<void>()
      hot1.prune(() => pruned.resolve())

      environment.hot.send({ type: 'prune', paths: [path] })
      await pruned.promise
      await vi.waitFor(() => {
        expect(runner.evaluatedModules.getModuleByUrl(path)?.evaluated).toBe(
          false,
        )
      })
      expect(runner.hmrClient?.hotModulesMap.has(path)).toBe(false)

      const mod2 = await runner.import(path)
      expect(mod2).not.toBe(mod1)
      expect(mod2.hmr).not.toBe(hot1)
      expect(mod2.hmr.data).toStrictEqual({})
    })

    for (const hook of ['dispose', 'prune'] as const) {
      it(`evaluates a pruned module again after its ${hook} hook fails`, async ({
        runner,
      }) => {
        const path = '/fixtures/hmr.js'
        const original = await runner.import(path)
        original.hmr.accept(() => {})
        original.hmr[hook](() => {
          throw new Error('hook failed')
        })

        const handleHmr = createHMRHandlerForRunner(runner)
        await expect(
          handleHmr({ type: 'prune', paths: [path] }),
        ).rejects.toThrow('hook failed')

        expect(runner.hmrClient?.hotModulesMap.has(path)).toBe(false)
        const reimported = await runner.import(path)
        expect(reimported).not.toBe(original)
        expect(reimported.hmr.data).toStrictEqual({})
      })
    }

    it('does not expose partial exports during concurrent updates', async ({
      runner,
    }) => {
      const testGlobal = globalThis as any
      const sharedUrl = '/fixtures/hmr-reexport-race/shared.js'
      const coreUrl = '/fixtures/hmr-reexport-race/core.js'
      const entryAUrl = '/fixtures/hmr-reexport-race/entry-a.js'
      const entryBUrl = '/fixtures/hmr-reexport-race/entry-b.js'

      testGlobal.__vite_ssr_hmr_reexport_race__ = {
        wait: () => Promise.resolve(),
      }
      onTestFinished(() => {
        delete testGlobal.__vite_ssr_hmr_reexport_race__
      })

      await runner.import(entryAUrl)
      await runner.import(entryBUrl)

      const sharedModule = runner.evaluatedModules.getModuleByUrl(sharedUrl)
      const coreModule = runner.evaluatedModules.getModuleByUrl(coreUrl)
      const entryAModule = runner.evaluatedModules.getModuleByUrl(entryAUrl)
      const entryBModule = runner.evaluatedModules.getModuleByUrl(entryBUrl)
      assert(sharedModule)
      assert(coreModule)
      assert(entryAModule)
      assert(entryBModule)

      const { promise: waitStartedPromise, resolve: waitStarted } =
        promiseWithResolvers<void>()
      const { promise: waitPromise, resolve: releaseWait } =
        promiseWithResolvers<void>()

      testGlobal.__vite_ssr_hmr_reexport_race__ = {
        wait: () => {
          waitStarted()
          return waitPromise
        },
      }

      for (const module of [
        entryAModule,
        entryBModule,
        sharedModule,
        coreModule,
      ]) {
        runner.evaluatedModules.invalidateModule(module)
      }

      const importA = runner.import(entryAUrl)
      await waitStartedPromise

      const importB = runner.import(entryBUrl)
      // Wait deterministically until entry-b has reached the point where it
      // observes shared as in-flight. The `mod.imports.add(depMod.id)` line
      // in `request()` runs synchronously immediately before `cachedRequest`
      // executes its cycle-detection prefix, so observing this edge means
      // the buggy/fixed branch has either just run or is about to run on
      // the same microtask. `imports` is cleared by invalidateModule, so
      // this is a fresh signal (unlike `importers`, which is preserved).
      await vi.waitUntil(() => entryBModule.imports.has(sharedModule.id))
      releaseWait()
      const results = await Promise.allSettled([importA, importB] as const)

      expect(results).toStrictEqual([
        {
          status: 'fulfilled',
          value: expect.objectContaining({ result: 'a' }),
        },
        {
          status: 'fulfilled',
          value: expect.objectContaining({ result: 'b' }),
        },
      ])

      assert(runner.hmrClient)
      const hmrListeners = runner.hmrClient.hotModulesMap
      expect(hmrListeners.has(entryAUrl)).toBe(true)
      expect(hmrListeners.has(entryBUrl)).toBe(true)
    })

    it('does not treat evaluated imports as live circular requests', async ({
      runner,
    }) => {
      const testGlobal = globalThis as any
      const sharedUrl = '/fixtures/hmr-evaluated-import-race/shared.js'
      const evaluatedUrl = '/fixtures/hmr-evaluated-import-race/evaluated.js'

      testGlobal.__vite_ssr_hmr_evaluated_import_race__ = {
        wait: () => Promise.resolve(),
        importShared: () => false,
      }
      onTestFinished(() => {
        delete testGlobal.__vite_ssr_hmr_evaluated_import_race__
      })

      await runner.import(sharedUrl)

      const sharedModule = runner.evaluatedModules.getModuleByUrl(sharedUrl)
      const evaluatedModule =
        runner.evaluatedModules.getModuleByUrl(evaluatedUrl)
      assert(sharedModule)
      assert(evaluatedModule)

      const { promise: waitStartedPromise, resolve: waitStarted } =
        promiseWithResolvers<void>()
      const { promise: waitPromise, resolve: releaseWait } =
        promiseWithResolvers<void>()
      const {
        promise: evaluatedWaitStartedPromise,
        resolve: evaluatedWaitStarted,
      } = promiseWithResolvers<void>()
      const { promise: evaluatedWaitPromise, resolve: releaseEvaluatedWait } =
        promiseWithResolvers<void>()

      let evaluatedRequestCount = 0
      testGlobal.__vite_ssr_hmr_evaluated_import_race__ = {
        wait: () => {
          waitStarted()
          return waitPromise
        },
        importShared: async () => {
          if (evaluatedRequestCount++ === 0) {
            evaluatedWaitStarted()
            await evaluatedWaitPromise
            return true
          }
          return false
        },
      }

      runner.evaluatedModules.invalidateModule(sharedModule)

      const sharedRequest = runner.import(sharedUrl)
      await waitStartedPromise
      expect(sharedModule.imports.has(evaluatedModule.id)).toBe(true)

      // Start an evaluation that pauses before dynamically importing shared.
      runner.evaluatedModules.invalidateModule(evaluatedModule)

      let staleEvaluatedRequestSettled = false
      const staleEvaluatedRequest = runner
        .import(evaluatedUrl)
        .then((result) => {
          staleEvaluatedRequestSettled = true
          return result
        })
      await evaluatedWaitStartedPromise

      // Simulate HMR restarting evaluated while the older evaluation is still
      // paused. The newer evaluation completes without importing shared.
      runner.evaluatedModules.invalidateModule(evaluatedModule)
      await runner.import(evaluatedUrl)
      expect(evaluatedModule.evaluated).toBe(true)

      releaseEvaluatedWait()
      await vi.waitUntil(() => evaluatedModule.imports.has(sharedModule.id))
      expect(staleEvaluatedRequestSettled).toBe(false)

      releaseWait()
      const [sharedResult, evaluatedResult] = await Promise.all([
        sharedRequest,
        staleEvaluatedRequest,
      ])
      expect(sharedResult.value).toBe('ready')
      expect(evaluatedResult.sharedValue).toBe('ready')
    })

    describe('full bundle mode', () => {
      it.override('fullBundle', ['./fixtures/simple-hmr.js'])
      it.override('config', {
        server: {
          hmr: true,
          watch: { usePolling: true, interval: 10 },
        },
      })

      it('the exports object is updated', async ({ runner }) => {
        const exports1 = await runner.import('/fixtures/simple-hmr.js')

        expect(exports1).toHaveProperty('test', 'I am initialized')
        expect(exports1).not.toHaveProperty('hmr')

        const hmrCode = `\nexport const hmr = true;globalThis.__HMR_PROMISE__.resolve()`

        editFile('./fixtures/simple-hmr.js', (code) => code + hmrCode)
        onTestFinished(() => {
          ;(globalThis as any).__HMR_PROMISE__ = undefined
          editFile('./fixtures/simple-hmr.js', (code) =>
            code.replace(hmrCode, ''),
          )
        })

        await (globalThis as any).__HMR_PROMISE__

        const exports2 = await runner.import('/fixtures/simple-hmr.js')
        expect(exports2).toMatchObject({
          test: 'I am initialized',
          hmr: true,
        })
      })
    })
  },
  process.env.CI ? 50_00 : 5_000,
)

function editFile(file: string, callback: (content: string) => string) {
  const filepath = resolve(import.meta.dirname, file)
  const content = fs.readFileSync(filepath, 'utf-8')
  fs.writeFileSync(filepath, callback(content), 'utf-8')
}

for (const partialAccept of [false, true]) {
  describe(`full bundle partial acceptance (${partialAccept})`, () => {
    it.override('fullBundle', ['virtual:partial-accept-entry'])
    it.override('config', {
      experimental: { hmrPartialAccept: partialAccept },
      server: { hmr: true },
      plugins: [
        {
          name: 'partial-accept-fixture',
          resolveId(id) {
            if (id.startsWith('virtual:partial-accept-')) return id
          },
          load(id) {
            if (id === 'virtual:partial-accept-entry') {
              return `
                import { accepted } from 'virtual:partial-accept-dep'
                export const value = () => accepted
              `
            }
            if (id === 'virtual:partial-accept-dep') {
              return `
                export const accepted = 1
                export const other = 2
                import.meta.hot.acceptExports(['accepted'])
              `
            }
          },
        },
      ],
    })

    it('respects the configured partial acceptance during propagation', async ({
      runner,
    }) => {
      const mod = await runner.import('virtual:partial-accept-entry')
      expect(mod.value()).toBe(1)
      const update = runner._bundledDevHmrClient!.computeHmrUpdate([
        'virtual:partial-accept-dep',
      ])
      expect(update).toStrictEqual({
        type: 'update',
        boundaries: [
          {
            boundary: 'virtual:partial-accept-dep',
            acceptedVia: 'virtual:partial-accept-dep',
            isWithinCircularImport: false,
          },
        ],
        updateSet: partialAccept
          ? ['virtual:partial-accept-dep']
          : ['virtual:partial-accept-dep', 'virtual:partial-accept-entry'],
      })
    })
  })
}
