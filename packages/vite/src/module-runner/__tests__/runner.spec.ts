import { expect, test } from 'vitest'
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

test('dynamicRequest resolves relative imports against mod.url', async () => {
  const fetchedUrls: string[] = []
  const runner = new ModuleRunner({
    hmr: false,
    sourcemapInterceptor: false,
    transport: {
      async invoke(payload) {
        const { name, data } = (payload as any).data
        if (name === 'getBuiltins') return { result: [] }
        const [url] = data as [string]
        fetchedUrls.push(url)

        if (url === '/assets/entry.js') {
          return {
            result: {
              id: '/assets/entry.js',
              url: '/assets/entry.js',
              code: 'const chunk = await __vite_ssr_import__("./chunk.js"); __vite_ssr_exports__.load = chunk.load;',
            },
          }
        }
        if (url === './chunk.js') {
          return {
            result: {
              id: '/assets/chunk.js',
              url: '/assets/chunk.js',
              code: '__vite_ssr_exports__.load = async () => (await __vite_ssr_dynamic_import__("./page.js")).default;',
            },
          }
        }
        if (url === '/assets/page.js') {
          return {
            result: {
              id: '/assets/page.js',
              url: '/assets/page.js',
              code: '__vite_ssr_exports__.default = "ok";',
            },
          }
        }
        throw new Error(`Unexpected fetchModule url: ${url}`)
      },
    },
  })

  const mod = await runner.import('/assets/entry.js')
  expect(await mod.load()).toBe('ok')
  expect(fetchedUrls).toEqual(['/assets/entry.js', './chunk.js', '/assets/page.js'])
})
