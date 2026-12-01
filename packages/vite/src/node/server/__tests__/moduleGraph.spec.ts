import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import type { Plugin } from '../../plugin'
import { createServer } from '../index'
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
    async function setup(hmr: boolean, plugins: Plugin[] = []) {
      const root = fs.realpathSync(
        fs.mkdtempSync(path.join(os.tmpdir(), 'vite-file-delete-')),
      )
      const file = path.join(root, 'a.js')
      fs.writeFileSync(file, 'export const a = "old"\n')
      const server = await createServer({
        configFile: false,
        root,
        logLevel: 'silent',
        server: { middlewareMode: true, ws: false, watch: null, hmr },
        plugins,
      })
      onTestFinished(async () => {
        await server.close()
        fs.rmSync(root, { recursive: true, force: true })
      })
      const deleteFile = async () => {
        const deleted = new Promise<void>((resolve) => {
          server.watcher.once('unlink', () => setTimeout(resolve))
        })
        fs.rmSync(file)
        server.watcher.emit('unlink', file)
        await deleted
        // wait for the watcher handler to reach the module graph
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
      return { file, environment: server.environments.ssr, deleteFile }
    }

    it.for([false, true])(
      'does not serve a cached transform of a deleted file (hmr: %s)',
      async (hmr) => {
        const { environment, deleteFile } = await setup(hmr)
        const result = await environment.transformRequest('/a.js')
        expect(result?.code).toContain('old')

        await deleteFile()
        await expect(environment.transformRequest('/a.js')).rejects.toThrow(
          expect.objectContaining({ code: 'ERR_LOAD_URL' }),
        )
      },
    )

    it.for([false, true])(
      'does not cache a transform that was in flight when the file was deleted (hmr: %s)',
      async (hmr) => {
        let started!: () => void
        const transformStarted = new Promise<void>((r) => (started = r))
        let release!: () => void
        const transformReleased = new Promise<void>((r) => (release = r))
        const { environment, deleteFile } = await setup(hmr, [
          {
            name: 'slow-transform',
            async transform(_code, id) {
              if (id.endsWith('/a.js')) {
                started()
                await transformReleased
              }
            },
          },
        ])

        const inFlight = environment.transformRequest('/a.js')
        await transformStarted
        await deleteFile()
        release()
        await inFlight

        await expect(environment.transformRequest('/a.js')).rejects.toThrow(
          expect.objectContaining({ code: 'ERR_LOAD_URL' }),
        )
      },
    )
  })
})
