import { expect, onTestFinished, test } from 'vitest'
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

test('resolves relative dynamic imports against the module canonical url', async () => {
  const fetched: Array<{ id: string; importer: string | undefined }> = []
  const runner = new ModuleRunner({
    hmr: false,
    sourcemapInterceptor: false,
    transport: {
      async invoke(payload) {
        if ((payload as any).data.name === 'getBuiltins') {
          return { result: [] }
        }
        const [id, importer] = (payload as any).data.data
        fetched.push({ id, importer })
        if (id === '/entry.js') {
          return {
            result: {
              id: 'assets/entry.js',
              url: 'assets/entry.js',
              file: '/out/assets/entry.js',
              code: `
                const router = await __vite_ssr_import__('./router.js')
                __vite_ssr_exports__.result = await router.loadPage()
              `,
            },
          }
        }
        if (id === './router.js') {
          return {
            result: {
              id: 'assets/router.js',
              url: 'assets/router.js',
              file: '/out/assets/router.js',
              code: `
                __vite_ssr_exports__.loadPage = async () =>
                  (await __vite_ssr_dynamic_import__('./page.js')).value
              `,
            },
          }
        }
        if (id === 'assets/page.js') {
          return {
            result: {
              id: 'assets/page.js',
              url: 'assets/page.js',
              file: '/out/assets/page.js',
              code: `__vite_ssr_exports__.value = 'ok'`,
            },
          }
        }
        throw new Error(`Unexpected fetch: ${id}`)
      },
    },
  })
  onTestFinished(() => runner.close())

  const mod = await runner.import('/entry.js')
  expect(mod.result).toBe('ok')
  expect(fetched).toStrictEqual([
    { id: '/entry.js', importer: undefined },
    { id: './router.js', importer: '/out/assets/entry.js' },
    { id: 'assets/page.js', importer: '/out/assets/router.js' },
  ])
})
