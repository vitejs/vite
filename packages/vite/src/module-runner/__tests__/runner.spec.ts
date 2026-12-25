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

test('does not cache bare specifiers across importers when server resolves per importer', async () => {
  const codeById: Record<string, string> = {
    '/p1/a.js': `__vite_ssr_exports__.value = (await __vite_ssr_dynamic_import__('lib')).default`,
    '/p2/b.js': `__vite_ssr_exports__.value = (await __vite_ssr_dynamic_import__('lib')).default`,
    '/p1/node_modules/lib/index.js': `__vite_ssr_exports__.default = 'lib from p1'`,
    '/p2/node_modules/lib/index.js': `__vite_ssr_exports__.default = 'lib from p2'`,
  }
  const transformed = new Set(['/p2/node_modules/lib/index.js'])

  const runner = new ModuleRunner({
    hmr: false,
    sourcemapInterceptor: false,
    transport: {
      async invoke(payload) {
        const { name, data } = (payload as any).data
        if (name === 'getBuiltins') return { result: [] }
        const [url, importer, opts] = data as [
          string,
          string | undefined,
          { cached?: boolean } | undefined,
        ]
        const id =
          url === 'lib'
            ? importer?.startsWith('/p1/')
              ? '/p1/node_modules/lib/index.js'
              : '/p2/node_modules/lib/index.js'
            : url
        if (opts?.cached && transformed.has(id)) {
          return { result: { cache: true } }
        }
        transformed.add(id)
        return {
          result: {
            code: codeById[id],
            id,
            url: id,
            file: id,
            invalidate: false,
          },
        }
      },
    },
  })

  const modA = await runner.import('/p1/a.js')
  const modB = await runner.import('/p2/b.js')

  expect(modA.value).toBe('lib from p1')
  expect(modB.value).toBe('lib from p2')
  expect(runner.evaluatedModules.getModuleByUrl('lib')).toBeUndefined()
})
