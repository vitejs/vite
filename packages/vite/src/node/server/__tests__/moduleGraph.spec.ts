import { stringifyModuleId } from 'rolldown/utils'
import { describe, expect, it, vi } from 'vitest'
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
    it('clears transform result and breaks outgoing references', async () => {
      const moduleGraph = new EnvironmentModuleGraph('client', async (url) => ({
        id: url,
      }))

      const mod = await moduleGraph.ensureEntryFromUrl('/test.js', false)
      moduleGraph.updateModuleTransformResult(mod, {
        code: 'export default "test"',
        map: null,
        etag: 'W/"test-etag"',
      })
      mod.info = { some: 'info' }
      mod.meta = { some: 'meta' }

      // Add an imported module to verify outgoing reference cleanup
      const dep = await moduleGraph.ensureEntryFromUrl('/dep.js', false)
      mod.importedModules.add(dep)
      dep.importers.add(mod)

      moduleGraph.onFileDelete('/test.js')

      // transformResult/info/meta should be cleared so stale source code
      // is not served if the node is reused
      expect(mod.transformResult).toBe(null)
      expect(mod.info).toBeUndefined()
      expect(mod.meta).toBeUndefined()

      // Outgoing references should be broken
      expect(mod.importedModules.size).toBe(0)
      expect(dep.importers.has(mod)).toBe(false)

      // Module stays in all maps for HMR propagation
      expect(moduleGraph.urlToModuleMap.get('/test.js')).toBe(mod)
      expect(moduleGraph.idToModuleMap.get('/test.js')).toBe(mod)
      expect(moduleGraph.fileToModulesMap.get('/test.js')).toContain(mod)
    })

    it('reuses module node with cleared transform result after deletion', async () => {
      const moduleGraph = new EnvironmentModuleGraph('client', async (url) => ({
        id: url,
      }))

      const mod1 = await moduleGraph.ensureEntryFromUrl('/test.js', false)
      moduleGraph.updateModuleTransformResult(mod1, {
        code: 'export default "v1"',
        map: null,
        etag: 'W/"v1"',
      })

      moduleGraph.onFileDelete('/test.js')

      // Re-ensuring the URL reuses the same module node (it stays in the
      // maps for HMR propagation), but the transformResult is cleared so
      // stale source code is not served
      const mod2 = await moduleGraph.ensureEntryFromUrl('/test.js', false)
      expect(mod2).toBe(mod1)
      expect(mod2.transformResult).toBe(null)
    })

    it('keeps fileToModulesMap bounded on repeated create/delete cycles', async () => {
      const moduleGraph = new EnvironmentModuleGraph('client', async (url) => ({
        id: url,
      }))

      // Simulate repeated create/delete cycles. onFileDelete preserves the
      // module node in fileToModulesMap for HMR propagation, but the node is
      // reused on recreation so the set must not grow unboundedly.
      for (let i = 0; i < 5; i++) {
        const mod = await moduleGraph.ensureEntryFromUrl('/test.js', false)
        moduleGraph.updateModuleTransformResult(mod, {
          code: `export default "v${i}"`,
          map: null,
          etag: `W/"v${i}"`,
        })
        moduleGraph.onFileDelete('/test.js')
      }

      const fileMods = moduleGraph.fileToModulesMap.get('/test.js')
      expect(fileMods).toBeDefined()
      expect(fileMods!.size).toBe(1)

      // Final recreation reuses the same node with cleared transformResult
      const mod = await moduleGraph.ensureEntryFromUrl('/test.js', false)
      expect(mod.transformResult).toBe(null)
    })

    it('clears stale ETag mapping on file delete', async () => {
      const moduleGraph = new EnvironmentModuleGraph('client', async (url) => ({
        id: url,
      }))

      const mod = await moduleGraph.ensureEntryFromUrl('/test.js', false)
      moduleGraph.updateModuleTransformResult(mod, {
        code: 'export default "test"',
        map: null,
        etag: 'W/"test-etag"',
      })

      // ETag is registered before deletion
      expect(moduleGraph.getModuleByEtag('W/"test-etag"')).toBe(mod)

      moduleGraph.onFileDelete('/test.js')

      // ETag mapping must be cleaned up so getModuleByEtag does not
      // return a module whose transformResult has been cleared
      expect(moduleGraph.getModuleByEtag('W/"test-etag"')).toBeUndefined()
      expect(mod.transformResult).toBe(null)
    })

    it('clears transformResult for distinct deleted files', async () => {
      const moduleGraph = new EnvironmentModuleGraph('client', async (url) => ({
        id: url,
      }))

      // Simulate the original #23907 scenario: creating and deleting
      // distinct filenames. Each file gets its own module node, and
      // onFileDelete must clear the transformResult (the main memory
      // consumer) for each one.
      for (let i = 0; i < 5; i++) {
        const mod = await moduleGraph.ensureEntryFromUrl(`/file${i}.js`, false)
        moduleGraph.updateModuleTransformResult(mod, {
          code: `export default "v${i}"`,
          map: null,
          etag: `W/"file${i}"`,
        })
        moduleGraph.onFileDelete(`/file${i}.js`)
      }

      // Each distinct file has its own node, but all transformResults
      // (which hold the transformed source code) are cleared
      for (let i = 0; i < 5; i++) {
        const mod = moduleGraph.urlToModuleMap.get(`/file${i}.js`)
        expect(mod).toBeDefined()
        expect(mod!.transformResult).toBe(null)
        expect(moduleGraph.getModuleByEtag(`W/"file${i}"`)).toBeUndefined()
      }
    })
  })
})
