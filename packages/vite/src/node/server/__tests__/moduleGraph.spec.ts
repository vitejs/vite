import { stringifyModuleId } from 'rolldown/utils'
import { describe, expect, it, vi } from 'vitest'
import { monotonicDateNow } from '../../utils'
import type { ModuleNode } from '../mixedModuleGraph'
import { ModuleGraph } from '../mixedModuleGraph'
import { EnvironmentModuleGraph } from '../moduleGraph'
import { withModuleUrlAttributes } from '../moduleUrl'

describe('moduleGraph', () => {
  for (const importAttributes of [true, false]) {
    it(`encodes effective attributes in ModuleURLs with importAttributes=${importAttributes}`, async () => {
      const requestAttributes = { kind: 'requested' }
      const attributes = { kind: 'resolved' }
      const rawId = '/root/x.ts?raw'
      const resolveId = vi.fn(async () => ({ id: rawId, attributes }))
      const moduleGraph = new EnvironmentModuleGraph(
        'client',
        resolveId,
        importAttributes,
      )
      const rawModuleUrl = withModuleUrlAttributes('/x?raw', requestAttributes)

      expect(await moduleGraph._resolveUrl(rawModuleUrl)).toMatchObject({
        moduleUrl: importAttributes
          ? withModuleUrlAttributes('/x.ts?raw', requestAttributes)
          : rawModuleUrl.replace('/x?', '/x.ts?'),
        id: importAttributes
          ? stringifyModuleId(rawId, requestAttributes)
          : rawId,
        rawId,
        attributes: importAttributes ? requestAttributes : {},
      })
      expect(resolveId).toHaveBeenCalledExactlyOnceWith(
        importAttributes ? '/x?raw' : rawModuleUrl,
        importAttributes ? requestAttributes : undefined,
      )
      expect(await moduleGraph._resolveUrl('/x?raw')).toMatchObject({
        moduleUrl: importAttributes
          ? withModuleUrlAttributes('/x.ts?raw', attributes)
          : '/x.ts?raw',
        id: importAttributes ? stringifyModuleId(rawId, attributes) : rawId,
      })
    })
  }

  it('shares pending resolutions by URL and requested attributes', async () => {
    const url = '/entry?raw'
    const id = '/root/entry.ts?raw'
    const firstAttributes = { kind: 'first', lang: 'en' }
    const secondAttributes = { kind: 'second', lang: 'en' }
    const firstUrl = withModuleUrlAttributes(url, firstAttributes)
    const secondUrl = withModuleUrlAttributes(url, secondAttributes)
    const resolveId = vi.fn(async () => ({ id }))
    const moduleGraph = new EnvironmentModuleGraph('client', resolveId, true)

    const first = moduleGraph.ensureEntryFromUrl(firstUrl)
    const reordered = moduleGraph.ensureEntryFromUrl(
      withModuleUrlAttributes(url, { lang: 'en', kind: 'first' }),
    )
    const second = moduleGraph.ensureEntryFromUrl(secondUrl)

    const [firstModule, reorderedModule, secondModule] = await Promise.all([
      first,
      reordered,
      second,
    ])
    expect(firstModule).toBe(reorderedModule)
    expect(firstModule).not.toBe(secondModule)
    expect(await moduleGraph.getModuleByUrl(firstUrl)).toBe(firstModule)
    expect(await moduleGraph.getModuleByUrl(secondUrl)).toBe(secondModule)
    expect(resolveId).toHaveBeenNthCalledWith(1, url, firstAttributes)
    expect(resolveId).toHaveBeenNthCalledWith(2, url, secondAttributes)
  })

  it('keeps pre-resolved URLs with different attributes separate', async () => {
    const url = '/x.js'
    const firstAttributes = { kind: 'first' }
    const secondAttributes = { kind: 'second' }
    const firstUrl = withModuleUrlAttributes(url, firstAttributes)
    const secondUrl = withModuleUrlAttributes(url, secondAttributes)
    const resolveId = vi.fn(async () => null)
    const moduleGraph = new EnvironmentModuleGraph('client', resolveId, true)
    const first = await moduleGraph._ensureEntryFromUrl(firstUrl, true, {
      id: url,
      attributes: firstAttributes,
    })
    const plain = await moduleGraph._ensureEntryFromUrl(url, true, { id: url })
    const second = await moduleGraph._ensureEntryFromUrl(secondUrl, true, {
      id: url,
      attributes: secondAttributes,
    })

    expect(first).toMatchObject({
      id: stringifyModuleId(url, firstAttributes),
      attributes: firstAttributes,
    })
    expect(plain).toMatchObject({ id: url, attributes: {} })
    expect(second).toMatchObject({
      id: stringifyModuleId(url, secondAttributes),
      attributes: secondAttributes,
    })
    expect(await moduleGraph.getModuleByUrl(firstUrl)).toBe(first)
    expect(await moduleGraph.getModuleByUrl(url)).toBe(plain)
    expect(await moduleGraph.getModuleByUrl(secondUrl)).toBe(second)
    expect(resolveId).not.toHaveBeenCalled()
  })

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
