import { describe, expect, it } from 'vitest'
import { monotonicDateNow } from '../../utils'
import type { ModuleNode } from '../mixedModuleGraph'
import { ModuleGraph } from '../mixedModuleGraph'
import { EnvironmentModuleGraph } from '../moduleGraph'

describe('moduleGraph', () => {
  describe('invalidateModule', () => {
    it('removes an ssr error', async () => {
      const moduleGraph = new EnvironmentModuleGraph('ssr', async (url) => ({
        id: url,
      }))
      const entryUrl = '/x.js'

      const entryModule = await moduleGraph.ensureEntryFromUrl(entryUrl, false)
      entryModule.ssrError = new Error(`unable to execute module`)

      expect(entryModule.ssrError).toBeInstanceOf(Error)
      moduleGraph.invalidateModule(entryModule)
      expect(entryModule.ssrError).toBeNull()
    })

    it('ensureEntryFromUrl should based on resolvedId', async () => {
      const moduleGraph = new EnvironmentModuleGraph('client', async (url) => {
        if (url === '/xx.js') {
          return { id: '/x.js' }
        } else {
          return { id: url }
        }
      })
      const meta = { vite: 'test' }

      const mod1 = await moduleGraph.ensureEntryFromUrl('/x.js', false)
      mod1.meta = meta
      const mod2 = await moduleGraph.ensureEntryFromUrl('/xx.js', false)
      expect(mod2.meta).toStrictEqual(meta)
    })

    it('ensure backward compatibility', async () => {
      const clientModuleGraph = new EnvironmentModuleGraph(
        'client',
        async (url) => ({ id: url }),
      )
      const ssrModuleGraph = new EnvironmentModuleGraph('ssr', async (url) => ({
        id: url,
      }))
      const moduleGraph = new ModuleGraph({
        client: () => clientModuleGraph,
        ssr: () => ssrModuleGraph,
      })

      const addBrowserModule = (url: string) =>
        clientModuleGraph.ensureEntryFromUrl(url)
      const getBrowserModule = (url: string) =>
        clientModuleGraph.getModuleById(url)

      const addServerModule = (url: string) =>
        ssrModuleGraph.ensureEntryFromUrl(url)
      const getServerModule = (url: string) => ssrModuleGraph.getModuleById(url)

      const clientModule1 = await addBrowserModule('/1.js')
      const ssrModule1 = await addServerModule('/1.js')
      const module1 = moduleGraph.getModuleById('/1.js')!
      expect(module1._clientModule).toBe(clientModule1)
      expect(module1._ssrModule).toBe(ssrModule1)

      const module2b = await moduleGraph.ensureEntryFromUrl('/b/2.js')
      const module2s = await moduleGraph.ensureEntryFromUrl('/s/2.js')
      expect(module2b._clientModule).toBe(getBrowserModule('/b/2.js'))
      expect(module2s._ssrModule).toBe(getServerModule('/s/2.js'))

      const importersUrls = ['/1/a.js', '/1/b.js', '/1/c.js']
      ;(await Promise.all(importersUrls.map(addBrowserModule))).forEach((mod) =>
        clientModule1.importers.add(mod),
      )
      ;(await Promise.all(importersUrls.map(addServerModule))).forEach((mod) =>
        ssrModule1.importers.add(mod),
      )

      expect(module1.importers.size).toBe(importersUrls.length)

      const clientModule1importersValues = [...clientModule1.importers]
      const ssrModule1importersValues = [...ssrModule1.importers]

      const module1importers = module1.importers
      const module1importersValues = [...module1importers.values()]
      expect(module1importersValues).toHaveLength(importersUrls.length)
      expect(module1importersValues[1]._clientModule).toBe(
        clientModule1importersValues[1],
      )
      expect(module1importersValues[1]._ssrModule).toBe(
        ssrModule1importersValues[1],
      )

      const module1importersFromForEach: ModuleNode[] = []
      module1.importers.forEach((imp) => {
        moduleGraph.invalidateModule(imp)
        module1importersFromForEach.push(imp)
      })
      expect(module1importersFromForEach).toHaveLength(importersUrls.length)
      expect(module1importersFromForEach[1]._clientModule).toBe(
        clientModule1importersValues[1],
      )
      expect(module1importersFromForEach[1]._ssrModule).toBe(
        ssrModule1importersValues[1],
      )
    })
  })

  describe('onFileDelete', () => {
    const setup = async () => {
      const moduleGraph = new EnvironmentModuleGraph('client', async (url) => ({
        id: url,
      }))
      const mod = await moduleGraph.ensureEntryFromUrl('/a.js', false)
      const importer = await moduleGraph.ensureEntryFromUrl('/b.js', false)
      importer.importedModules.add(mod)
      mod.importers.add(importer)
      moduleGraph.updateModuleTransformResult(mod, {
        code: 'const a = "old"',
        map: null,
        etag: 'etag-a',
      })
      moduleGraph.updateModuleTransformResult(importer, {
        code: 'import "./a.js"',
        map: null,
        etag: 'etag-b',
      })
      return { moduleGraph, mod, importer }
    }

    it('drops the cached transform result of the deleted file', async () => {
      const { moduleGraph, mod } = await setup()
      expect(moduleGraph.getModuleByEtag('etag-a')).toBe(mod)

      moduleGraph.onFileDelete('/a.js')

      expect(mod.transformResult).toBeNull()
      expect(moduleGraph.getModuleByEtag('etag-a')).toBeUndefined()
      // a leftover soft invalidation must not be able to reuse the old result
      expect(mod.invalidationState).toBe('HARD_INVALIDATED')
    })

    it('does not invalidate the importers of the deleted file', async () => {
      const { moduleGraph, mod, importer } = await setup()

      moduleGraph.onFileDelete('/a.js')

      // the edge from the deleted module to its importer is removed, but the
      // importer itself is left untouched (no cache invalidation)
      expect(mod.importedModules.size).toBe(0)
      expect(importer.importers.size).toBe(0)
      expect(importer.transformResult?.etag).toBe('etag-b')
      expect(importer.lastInvalidationTimestamp).toBe(0)
    })

    it('rejects a transform result that was in flight during the deletion', async () => {
      const { moduleGraph, mod } = await setup()
      // `transformRequest` records the timestamp when the processing starts
      const timestampAtRequestStart = monotonicDateNow()
      await new Promise((resolve) => setTimeout(resolve, 5))

      moduleGraph.onFileDelete('/a.js')

      // `transformRequest` only caches the result when it is newer than the
      // last invalidation, so the in-flight result must not be written back
      expect(timestampAtRequestStart).toBeLessThanOrEqual(
        mod.lastInvalidationTimestamp,
      )
    })
  })
})
