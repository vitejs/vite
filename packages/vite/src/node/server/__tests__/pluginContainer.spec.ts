import path from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import MagicString from 'magic-string'
import { describe, expect, it, vi } from 'vitest'
import { promiseWithResolvers } from '../../../shared/utils'
import type { UserConfig } from '../../config'
import { resolveConfig } from '../../config'
import { createLogger } from '../../logger'
import type { Plugin } from '../../plugin'
import { normalizePath } from '../../utils'
import { DevEnvironment } from '../environment'

describe('plugin container', () => {
  describe('getModuleInfo', () => {
    it('can pass metadata between hooks', async () => {
      const entryUrl = '/x.js'

      const metaArray: any[] = []
      const plugin: Plugin = {
        name: 'p1',
        resolveId(id) {
          if (id === entryUrl) {
            // The module hasn't been resolved yet, so its info is null.
            const moduleInfo = this.getModuleInfo(entryUrl)
            expect(moduleInfo).toBeNull()

            return { id, meta: { x: 1 } }
          }
        },
        load(id) {
          if (id === entryUrl) {
            const { meta } = this.getModuleInfo(entryUrl) ?? {}
            metaArray.push(meta)

            return { code: 'export {}', meta: { x: 2 } }
          }
        },
        transform(_code, id) {
          if (id === entryUrl) {
            const { meta } = this.getModuleInfo(entryUrl) ?? {}
            metaArray.push(meta)

            return { meta: { x: 3 } }
          }
        },
        buildEnd() {
          const { meta } = this.getModuleInfo(entryUrl) ?? {}
          metaArray.push(meta)
        },
      }

      await using environment = await getDevEnvironment({
        plugins: [plugin],
      })

      const entryModule = await environment.moduleGraph.ensureEntryFromUrl(
        entryUrl,
        false,
      )
      expect(entryModule.meta).toStrictEqual({ x: 1 })

      const loadResult: any = await environment.pluginContainer.load(entryUrl)
      expect(loadResult?.meta).toStrictEqual({ x: 2 })

      await environment.pluginContainer.transform(loadResult.code, entryUrl)
      await environment.pluginContainer.close()

      expect(metaArray).toStrictEqual([{ x: 1 }, { x: 2 }, { x: 3 }])
    })

    it('resolveId metadata for imports with a query (#6766)', async () => {
      const root = path.resolve(import.meta.dirname, 'fixtures/resolve-id-meta')
      const depId = normalizePath(path.join(root, 'dep.js'))
      const onTransform = vi.fn()
      const plugin: Plugin = {
        name: 'resolve-id-meta',
        enforce: 'pre',
        resolveId(id) {
          if (id === './dep.js?xoption=21') {
            return { id: depId, meta: { x: 21 } }
          }
        },
        transform(_code, id) {
          if (id === depId) {
            onTransform(this.getModuleInfo(id)?.meta.x)
          }
        },
      }
      await using environment = await getDevEnvironment({
        root,
        plugins: [plugin],
        optimizeDeps: { noDiscovery: true },
      })

      const entry = await environment.transformRequest('/entry.js')
      expect(entry?.code).toMatch(/["']\/dep\.js["']/)

      await environment.transformRequest('/dep.js')
      expect(onTransform).toHaveBeenCalledWith(21)
    })

    it('can pass metadata between plugins', async () => {
      const entryUrl = '/x.js'

      const plugin1: Plugin = {
        name: 'p1',
        resolveId(id) {
          if (id === entryUrl) {
            return { id, meta: { x: 1 } }
          }
        },
      }

      const plugin2: Plugin = {
        name: 'p2',
        load(id) {
          if (id === entryUrl) {
            const { meta } = this.getModuleInfo(entryUrl) ?? {}
            expect(meta).toStrictEqual({ x: 1 })
            return null
          }
        },
      }

      await using environment = await getDevEnvironment({
        plugins: [plugin1, plugin2],
      })

      await environment.moduleGraph.ensureEntryFromUrl(entryUrl, false)
      await environment.pluginContainer.load(entryUrl)

      expect.assertions(1)
    })

    it('can pass custom resolve opts between plugins', async () => {
      const entryUrl = '/x.js'

      const plugin1: Plugin = {
        name: 'p1',
        resolveId(id) {
          if (id === entryUrl) {
            return this.resolve('foobar', 'notreal', {
              custom: { p1: 'success' },
              isEntry: true,
            } as any)
          }
        },
      }

      const plugin2: Plugin = {
        name: 'p2',
        resolveId(id, importer, opts) {
          if (id === 'foobar') {
            expect(importer).toBe('notreal')
            expect(opts).toStrictEqual(
              expect.objectContaining({
                custom: { p1: 'success' },
                isEntry: true,
              }),
            )
            return entryUrl
          }
        },
        load(id) {
          if (id === entryUrl) {
            return null
          }
        },
      }

      await using environment = await getDevEnvironment({
        plugins: [plugin1, plugin2],
      })

      await environment.moduleGraph.ensureEntryFromUrl(entryUrl, false)
      await environment.pluginContainer.load(entryUrl)

      expect.assertions(2)
    })
  })

  describe('options', () => {
    it('should not throw errors when this.debug is called', async () => {
      const plugin: Plugin = {
        name: 'p1',
        options() {
          this.debug('test')
        },
      }
      await using _ = await getDevEnvironment({
        plugins: [plugin],
      })
    })

    const logFunctions = ['info', 'warn'] as const
    for (const logFunction of logFunctions) {
      it(`should support this.${logFunction}`, async () => {
        const logger = createLogger()
        const mockedFn = vi
          .spyOn(logger, logFunction)
          .mockImplementation(() => {})
        const plugin: Plugin = {
          name: 'p1',
          options() {
            this[logFunction]('test')
          },
        }
        await using _ = await getDevEnvironment({
          plugins: [plugin],
          customLogger: logger,
        })
        expect(mockedFn).toHaveBeenCalledOnce()
      })
    }

    it('should support this.error', async () => {
      const plugin: Plugin = {
        name: 'p1',
        options() {
          this.error('test')
        },
      }
      await expect(() =>
        getDevEnvironment({
          plugins: [plugin],
        }),
      ).rejects.toThrowError('test')
    })
  })

  describe('load', () => {
    for (const { result, source } of [
      { result: null, source: {} },
      { result: '', source: { code: '' } },
      { result: { code: 'export {}' }, source: { code: 'export {}' } },
    ]) {
      it(`includes addedImports only when requested (${JSON.stringify(result)})`, async () => {
        const watchedFile = '/watched.js'
        await using environment = await getDevEnvironment({
          plugins: [
            {
              name: 'watch-on-load',
              load() {
                this.addWatchFile(watchedFile)
                return result
              },
            },
          ],
        })

        expect(await environment.pluginContainer.load('/x.js')).toStrictEqual(
          result,
        )
        expect(
          await environment.pluginContainer.load('/x.js', {
            withMetadata: true,
          }),
        ).toStrictEqual({ ...source, addedImports: new Set([watchedFile]) })
      })
    }

    it('forwards the module type from this.load() to the transform hook', async () => {
      const entryId = '/x.js'
      const dataId = '\0virtual.data'
      const transformJson = vi.fn()
      await using environment = await getDevEnvironment({
        plugins: [
          {
            name: 'load-data',
            resolveId(id) {
              if (id === dataId) return id
            },
            async load(id) {
              if (id === entryId) await this.load({ id: dataId })
              if (id === dataId) return { code: '"hello"', moduleType: 'json' }
            },
          },
          {
            name: 'transform-json',
            transform: {
              filter: { moduleType: ['json'] },
              handler: transformJson,
            },
          },
        ],
      })

      await environment.pluginContainer.load(entryId)

      expect(transformJson).toHaveBeenCalledExactlyOnceWith(
        '"hello"',
        dataId,
        expect.objectContaining({ moduleType: 'json' }),
      )
    })

    it('can resolve a secondary module', async () => {
      const entryUrl = '/x.js'

      const plugin: Plugin = {
        name: 'p1',
        resolveId(id) {
          return id
        },
        load(id) {
          if (id === entryUrl) return { code: '1', meta: { x: 1 } }
          else return { code: '2', meta: { x: 2 } }
        },
        async transform(code, id) {
          if (id === entryUrl)
            return {
              code: `${
                (await this.load({ id: '/secondary.js' })).meta.x || undefined
              }`,
            }
          return { code }
        },
      }

      await using environment = await getDevEnvironment({
        plugins: [plugin],
      })
      await environment.moduleGraph.ensureEntryFromUrl(entryUrl, false)
      const loadResult: any = await environment.pluginContainer.load(entryUrl)
      const result: any = await environment.pluginContainer.transform(
        loadResult.code,
        entryUrl,
      )
      expect(result.code).equals('2')
    })

    it('will load and transform the module', async () => {
      const entryUrl = '/x.js'
      const otherUrl = '/y.js'

      const plugin: Plugin = {
        name: 'p1',
        resolveId(id) {
          return id
        },
        load(id) {
          if (id === entryUrl) return { code: '1' }
          else if (id === otherUrl) return { code: '2', meta: { code: '2' } }
        },
        async transform(_code, id) {
          if (id === entryUrl) {
            // NOTE: ModuleInfo.code not implemented, used `.meta.code` for now
            return (await this.load({ id: otherUrl }))?.meta.code
          } else if (id === otherUrl) {
            return { code: '3', meta: { code: '3' } }
          }
        },
      }

      await using environment = await getDevEnvironment({
        plugins: [plugin],
      })
      await environment.moduleGraph.ensureEntryFromUrl(entryUrl, false)
      const loadResult: any = await environment.pluginContainer.load(entryUrl)
      const result: any = await environment.pluginContainer.transform(
        loadResult.code,
        entryUrl,
      )
      expect(result.code).equals('3')
    })

    it('should not throw errors when this.debug is called', async () => {
      const plugin: Plugin = {
        name: 'p1',
        load() {
          this.debug({ message: 'test', pos: 12 })
        },
      }
      await using environment = await getDevEnvironment({
        plugins: [plugin],
      })
      await environment.pluginContainer.load('foo')
    })

    const logFunctions = ['info', 'warn'] as const
    for (const logFunction of logFunctions) {
      it(`should support this.${logFunction}`, async () => {
        const logger = createLogger()
        const mockedFn = vi
          .spyOn(logger, logFunction)
          .mockImplementation(() => {})
        const plugin: Plugin = {
          name: 'p1',
          load() {
            this[logFunction]({ message: 'test', pos: 12 })
          },
        }
        await using environment = await getDevEnvironment({
          plugins: [plugin],
          customLogger: logger,
        })
        await environment.pluginContainer.load('foo')
        expect(mockedFn).toHaveBeenCalledOnce()
        expect(stripVTControlCharacters(mockedFn.mock.calls[0][0])).toBe(
          `${logFunction === 'warn' ? 'warning' : logFunction}: test\n` +
            '  Plugin: p1\n' +
            '  File: foo',
        )
      })
    }

    it('should support this.error', async () => {
      const plugin: Plugin = {
        name: 'p1',
        load() {
          this.error({ message: 'test', pos: 12 })
        },
      }
      await using environment = await getDevEnvironment({
        plugins: [plugin],
      })
      await expect(() => environment.pluginContainer.load('foo')).rejects
        .toThrowErrorMatchingInlineSnapshot(`
        {
          "id": "foo",
          "message": "test",
          "plugin": "p1",
          "pos": 12,
        }
      `)
    })
  })

  describe('transform', () => {
    it('combines a plugin sourcemap with `sources: [""]` (#13657)', async () => {
      const entryUrl = '/zoo.js'
      const originalCode = `export const zoo = 'zoo'\n`

      const plugin: Plugin = {
        name: 'p1',
        transform(code, id) {
          if (id === entryUrl) {
            const ms = new MagicString(code)
            ms.append('// add comment')
            return {
              code: ms.toString(),
              // NOTE: MagicString without `filename` option generates
              //       a sourcemap with `sources: ['']` or `sources: [null]`
              map: ms.generateMap({ hires: true }),
            }
          }
        },
      }

      await using environment = await getDevEnvironment({ plugins: [plugin] })
      await environment.moduleGraph.ensureEntryFromUrl(entryUrl, false)
      const result = await environment.pluginContainer.transform(
        originalCode,
        entryUrl,
      )

      expect(result.code).toContain('// add comment')
      // the empty source must be replaced with the module id + original code
      expect(result.map).toMatchInlineSnapshot(`
        {
          "file": undefined,
          "mappings": "AAAA,CAAC,CAAC,CAAC,CAAC,CAAC,CAAC,CAAC,CAAC,CAAC,CAAC,CAAC,CAAC,CAAC,CAAC,CAAC,CAAC,CAAC,CAAC,CAAC,CAAC,CAAC,CAAC,CAAC;",
          "names": [],
          "sources": [
            "/zoo.js",
          ],
          "sourcesContent": [
            "export const zoo = 'zoo'
        ",
          ],
          "version": 3,
        }
      `)
    })
  })

  describe('resolveId', () => {
    it('defaults external to false for results from this.resolve()', async () => {
      await using environment = await getDevEnvironment({
        plugins: [
          {
            name: 'resolve-probe',
            async resolveId(id, importer) {
              if (id === 'probe') {
                const resolve = (target: string) =>
                  this.resolve(target, importer)
                expect(await resolve('virtual:string')).toStrictEqual({
                  id: '\0virtual:string',
                  external: false,
                })
                expect(await resolve('virtual:object')).toStrictEqual({
                  id: '\0virtual:object',
                  external: false,
                  meta: { source: 'plugin' },
                })
                expect(await resolve('virtual:external')).toStrictEqual({
                  id: 'external-module',
                  external: true,
                })
                expect(await resolve('virtual:unresolved')).toBeNull()
              }
            },
          },
          {
            name: 'resolve-targets',
            resolveId(id) {
              if (id === 'virtual:string') return '\0virtual:string'
              if (id === 'virtual:object') {
                return { id: '\0virtual:object', meta: { source: 'plugin' } }
              }
              if (id === 'virtual:external') {
                return { id: 'external-module', external: true }
              }
            },
          },
        ],
      })

      await environment.pluginContainer.resolveId('probe')
      expect.assertions(4)
    })

    describe('skipSelf', () => {
      it('should skip the plugin itself when skipSelf is true', async () => {
        let calledCount = 0
        const plugin: Plugin = {
          name: 'p1',
          async resolveId(id, importer) {
            if (id !== '/x.js') return
            calledCount++
            if (calledCount <= 1) {
              return await this.resolve(id, importer, { skipSelf: true })
            }
            return id
          },
        }

        await using environment = await getDevEnvironment({ plugins: [plugin] })
        await environment.pluginContainer.resolveId('/x.js')
        expect(calledCount).toBe(1)
      })

      it('should skip the plugin only when id and importer is same', async () => {
        const p1: Plugin = {
          name: 'p1',
          async resolveId(id, importer) {
            if (id === 'foo/modified') {
              return 'success'
            }
            return await this.resolve(id, importer, { skipSelf: true })
          },
        }
        const p2: Plugin = {
          name: 'p2',
          async resolveId(id, importer) {
            const resolved = await this.resolve(id + '/modified', importer, {
              skipSelf: true,
            })
            return resolved ?? 'failed'
          },
        }

        await using environment = await getDevEnvironment({ plugins: [p1, p2] })
        const result = await environment.pluginContainer.resolveId('foo')
        expect(result).toStrictEqual({ id: 'success', external: false })
      })

      it('should skip the plugin if it has been called before with the same id and importer (1)', async () => {
        const p1: Plugin = {
          name: 'p1',
          async resolveId(id, importer) {
            return (
              (await this.resolve(id.replace(/\/modified$/, ''), importer, {
                skipSelf: true,
              })) ?? 'success'
            )
          },
        }
        const p2: Plugin = {
          name: 'p2',
          async resolveId(id, importer) {
            return await this.resolve(id + '/modified', importer, {
              skipSelf: true,
            })
          },
        }
        await using environment = await getDevEnvironment({ plugins: [p1, p2] })
        const result = await environment.pluginContainer.resolveId('foo')
        expect(result).toStrictEqual({ id: 'success', external: false })
      })

      it('should skip the plugin if it has been called before with the same id and importer (2)', async () => {
        const p1: Plugin = {
          name: 'p1',
          async resolveId(id, importer) {
            return (
              (await this.resolve(id.replace(/\/modified$/, ''), importer, {
                skipSelf: true,
              })) ?? 'failure1'
            )
          },
        }
        const p2: Plugin = {
          name: 'p2',
          async resolveId(id, importer) {
            return await this.resolve(id + '/modified', importer, {
              skipSelf: true,
            })
          },
        }
        const p3: Plugin = {
          name: 'p3',
          resolveId(id) {
            if (id.endsWith('/modified')) {
              return 'success'
            }
            return 'failure2'
          },
        }
        await using environment = await getDevEnvironment({
          plugins: [p1, p2, p3],
        })
        const result = await environment.pluginContainer.resolveId('foo')
        expect(result).toStrictEqual({ id: 'success', external: false })
      })
    })
  })

  describe('closeBundle', () => {
    for (const rejectClose of [false, true]) {
      it(`waits for an overlapping close when closeBundle rejects: ${rejectClose}`, async () => {
        const finish = promiseWithResolvers<void>()
        const error = new Error('closeBundle failed')
        const closeBundle = vi.fn(() => finish.promise)
        await using environment = await getDevEnvironment({
          plugins: [
            {
              name: 'delayed-close-bundle',
              closeBundle,
            },
          ],
        })

        const closes = [
          environment.pluginContainer.close(),
          environment.pluginContainer.close(),
        ]
        const results = Promise.allSettled(closes)
        try {
          await expect(
            Promise.race([closes[1], Promise.resolve('pending')]),
          ).resolves.toBe('pending')
        } finally {
          if (rejectClose) finish.reject(error)
          else finish.resolve()
          await results
        }
        const expected = rejectClose
          ? { status: 'rejected', reason: error }
          : { status: 'fulfilled', value: undefined }
        expect(await results).toStrictEqual([expected, expected])
        await expect(
          environment.pluginContainer.close(),
        ).resolves.toBeUndefined()
        expect(closeBundle).toHaveBeenCalledOnce()
      })
    }

    it('passes buildEnd errors to closeBundle', async () => {
      const buildEndError = new Error('buildEnd failed')
      let closeBundleError: Error | undefined
      const environment = await getDevEnvironment({
        plugins: [
          {
            name: 'failing-build-end',
            buildEnd() {
              throw buildEndError
            },
          },
          {
            name: 'close-bundle-cleanup',
            closeBundle(error) {
              closeBundleError = error
            },
          },
        ],
      })

      await expect(environment.pluginContainer.close()).rejects.toBe(
        buildEndError,
      )
      expect(closeBundleError).toBe(buildEndError)
    })

    it('passes no error to closeBundle when buildEnd succeeds', async () => {
      let buildEndCalled = false
      let closeBundleCalled = false
      let closeBundleError: Error | undefined
      const environment = await getDevEnvironment({
        plugins: [
          {
            name: 'successful-build-end',
            buildEnd() {
              buildEndCalled = true
            },
          },
          {
            name: 'close-bundle-cleanup',
            closeBundle(error) {
              closeBundleCalled = true
              closeBundleError = error
            },
          },
        ],
      })

      await expect(environment.pluginContainer.close()).resolves.toBeUndefined()
      expect(buildEndCalled).toBe(true)
      expect(closeBundleCalled).toBe(true)
      expect(closeBundleError).toBeUndefined()
    })
  })
})

describe('dev environment init and close lifecycle', () => {
  function createTransport() {
    return {
      send: vi.fn(),
      on: vi.fn(),
      off: vi.fn(),
      close: vi.fn(),
    }
  }

  async function createUninitializedEnvironment(plugins: Plugin[] = []) {
    const config = await resolveConfig(
      {
        configFile: false,
        logLevel: 'error',
        optimizeDeps: { noDiscovery: true },
        plugins,
      },
      'serve',
    )
    // @ts-expect-error remove pre-alias plugins from the config
    config.plugins = config.plugins.filter((p) => !p.name.includes('pre-alias'))

    const transport = createTransport()
    const environment = new DevEnvironment('client', config, {
      hot: false,
      transport,
    })
    return { environment, transport }
  }

  it('closes the transport when closed before being initialized', async () => {
    const { environment, transport } = await createUninitializedEnvironment()

    await environment.close()

    expect(environment._pluginContainer).toBeUndefined()
    expect(transport.close).toHaveBeenCalledOnce()
  })

  it('waits for an in-flight init and closes the plugin container it creates', async () => {
    const deferred = promiseWithResolvers<void>()
    let closeBundleCalled = false
    const { environment, transport } = await createUninitializedEnvironment([
      {
        name: 'slow-options',
        options() {
          return deferred.promise
        },
      },
      {
        name: 'track-close',
        closeBundle() {
          closeBundleCalled = true
        },
      },
    ])

    const initPromise = environment.init()
    const closePromise = environment.close()
    deferred.resolve()
    await initPromise

    expect(environment._pluginContainer).toBeDefined()

    await closePromise

    expect(closeBundleCalled).toBe(true)
    expect(transport.close).toHaveBeenCalledOnce()
  })

  it('does not create a plugin container when init is called after close', async () => {
    const { environment } = await createUninitializedEnvironment()

    await environment.close()
    await environment.init()

    expect(environment._pluginContainer).toBeUndefined()
  })

  it('allows retrying a failed init', async () => {
    const error = new Error('init failed')
    let shouldFail = true
    const { environment, transport } = await createUninitializedEnvironment([
      {
        name: 'flaky-options',
        options() {
          if (shouldFail) {
            throw error
          }
        },
      },
    ])

    await expect(environment.init()).rejects.toBe(error)
    expect(environment._pluginContainer).toBeUndefined()

    shouldFail = false
    await environment.init()
    expect(environment._pluginContainer).toBeDefined()

    await environment.close()
    expect(transport.close).toHaveBeenCalledOnce()
  })
})

async function getDevEnvironment(
  inlineConfig?: UserConfig,
): Promise<DevEnvironmentWithClose> {
  const config = await resolveConfig(
    { configFile: false, ...inlineConfig },
    'serve',
  )

  // @ts-expect-error This plugin requires a ViteDevServer instance.
  config.plugins = config.plugins.filter((p) => !p.name.includes('pre-alias'))

  const environment = new DevEnvironmentWithClose('client', config, {
    hot: true,
  })
  await environment.init()

  return environment
}

class DevEnvironmentWithClose extends DevEnvironment {
  async [Symbol.asyncDispose]() {
    await this.close()
  }
}
