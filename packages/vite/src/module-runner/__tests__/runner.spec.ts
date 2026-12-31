import { expect, onTestFinished, test, vi } from 'vitest'
import { promiseWithResolvers } from '../../shared/utils'
import { ModuleRunner } from '../runner'

test('closing during a fetch leaves the module cache empty', async () => {
  const fetchStarted = promiseWithResolvers<void>()
  const finishFetch = promiseWithResolvers<void>()
  const url = '/entry.js'
  const runner = new ModuleRunner({
    hmr: false,
    sourcemapInterceptor: false,
    transport: {
      async invoke(payload) {
        if ((payload as any).data.name === 'getBuiltins') return { result: [] }
        fetchStarted.resolve()
        await finishFetch.promise
        return { result: { id: url, url, code: '' } }
      },
    },
  })

  const pending = Promise.allSettled([runner.import(url)])
  await fetchStarted.promise
  const closing = runner.close()
  finishFetch.resolve()
  await Promise.all([closing, pending])

  expect(runner.evaluatedModules.idToModuleMap.size).toBe(0)
  expect(runner.evaluatedModules.getModuleByUrl(url)).toBeUndefined()
  expect(runner.evaluatedModules.getModulesByFile(url)).toBeUndefined()
})

test('clearCache clears moduleHotContexts and reinitializes hot.data on re-import', async () => {
  const url = '/entry.js'
  const runner = new ModuleRunner({
    hmr: { logger: false },
    sourcemapInterceptor: false,
    transport: {
      connect: vi.fn(),
      async invoke(payload) {
        if (payload.type === 'custom' && payload.data.name === 'getBuiltins') {
          return { result: [] }
        }
        return {
          result: {
            id: url,
            url,
            code:
              `__vite_ssr_import_meta__.hot.data.count = (__vite_ssr_import_meta__.hot.data.count ?? 0) + 1;` +
              `__vite_ssr_exports__.count = __vite_ssr_import_meta__.hot.data.count;`,
          },
        }
      },
    },
  })
  onTestFinished(() => runner.close())

  expect(await runner.import(url)).toMatchObject({ count: 1 })
  expect(runner['moduleHotContexts'].size).toBe(1)

  runner.clearCache()
  expect(runner['moduleHotContexts'].size).toBe(0)

  expect(await runner.import(url)).toMatchObject({ count: 1 })
})
