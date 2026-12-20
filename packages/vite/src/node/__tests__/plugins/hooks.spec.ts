import net from 'node:net'
import path from 'node:path'
import { describe, expect, onTestFinished, test, vi } from 'vitest'
import { promiseWithResolvers } from '../../../shared/utils'
import { build, createBuilder } from '../../build'
import { resolveConfig } from '../../config'
import { type Logger, createLogger } from '../../logger'
import type { Plugin } from '../../plugin'
import { preview } from '../../preview'
import { createServer } from '../../server'
import { DevEnvironment } from '../../server/environment'

const resolveConfigWithPlugin = (
  plugin: Plugin,
  command: 'serve' | 'build' = 'serve',
) => {
  return resolveConfig(
    { configFile: false, plugins: [plugin], logLevel: 'error' },
    command,
  )
}

const ENTRY_ID = 'entry.js'
const RESOLVED_ENTRY_ID = `\0${ENTRY_ID}`
const resolveEntryPlugin: Plugin = {
  name: 'resolve-entry.js',
  resolveId(id) {
    if (id === ENTRY_ID) {
      return RESOLVED_ENTRY_ID
    }
  },
  load(id) {
    if (id === RESOLVED_ENTRY_ID) {
      return 'export default {}'
    }
  },
}

const createServerWithPlugin = async (
  plugin: Plugin,
  customLogger?: Logger,
) => {
  const server = await createServer({
    configFile: false,
    root: import.meta.dirname,
    plugins: [plugin, resolveEntryPlugin],
    logLevel: 'error',
    customLogger,
    server: {
      middlewareMode: true,
      ws: false,
    },
  })
  onTestFinished(() => server.close())
  return server
}

const createPreviewServerWithPlugin = async (plugin: Plugin) => {
  const server = await preview({
    configFile: false,
    root: import.meta.dirname,
    plugins: [
      {
        name: 'mock-preview',
        configurePreviewServer({ httpServer }) {
          // NOTE: make httpServer.listen no-op to avoid starting a server
          httpServer.listen = () => {
            const lastListener = httpServer.listeners('listening').at(-1)!
            lastListener.call(httpServer)
            return httpServer as any
          }
        },
      },
      plugin,
    ],
    logLevel: 'error',
  })
  onTestFinished(() => server.close())
  return server
}

const buildWithPlugin = async (plugin: Plugin) => {
  await build({
    root: path.resolve(import.meta.dirname, '../packages/build-project'),
    logLevel: 'error',
    build: {
      write: false,
    },
    plugins: [plugin, resolveEntryPlugin],
  })
}

const buildAppWithPlugin = async (plugin: Plugin) => {
  const builder = await createBuilder({
    root: path.resolve(import.meta.dirname, '../packages/build-project'),
    logLevel: 'error',
    build: {
      write: false,
    },
    plugins: [plugin, resolveEntryPlugin],
  })
  await builder.buildApp()
}

const transformIndexHtmlWithPlugin = async (plugin: Plugin) => {
  const server = await createServerWithPlugin(plugin)
  await server.transformIndexHtml('/', '<html></html>')
}

const transformRequestWithPlugin = async (plugin: Plugin) => {
  const server = await createServerWithPlugin(plugin)
  await server.environments.client.transformRequest(ENTRY_ID)
}

describe('supports plugin context', () => {
  test('config hook', async () => {
    expect.assertions(4)

    await resolveConfigWithPlugin({
      name: 'test',
      config() {
        expect(this).toMatchObject({
          debug: expect.any(Function),
          info: expect.any(Function),
          warn: expect.any(Function),
          error: expect.any(Function),
          meta: expect.any(Object),
        })
        expect(this.meta.rollupVersion).toBeTypeOf('string')
        expect(this.meta.viteVersion).toBeTypeOf('string')
        // @ts-expect-error watchMode should not exist in types
        expect(this.meta.watchMode).toBeUndefined()
      },
    })
  })

  test('configEnvironment hook', async () => {
    expect.assertions(4)

    await resolveConfigWithPlugin({
      name: 'test',
      configEnvironment(name) {
        if (name !== 'client') return

        expect(this).toMatchObject({
          debug: expect.any(Function),
          info: expect.any(Function),
          warn: expect.any(Function),
          error: expect.any(Function),
          meta: expect.any(Object),
        })
        expect(this.meta.rollupVersion).toBeTypeOf('string')
        expect(this.meta.viteVersion).toBeTypeOf('string')
        // @ts-expect-error watchMode should not exist in types
        expect(this.meta.watchMode).toBeUndefined()
      },
    })
  })

  test('configResolved hook', async () => {
    expect.assertions(4)

    await resolveConfigWithPlugin({
      name: 'test',
      configResolved() {
        expect(this).toMatchObject({
          debug: expect.any(Function),
          info: expect.any(Function),
          warn: expect.any(Function),
          error: expect.any(Function),
          meta: expect.any(Object),
        })
        expect(this.meta.rollupVersion).toBeTypeOf('string')
        expect(this.meta.viteVersion).toBeTypeOf('string')
        expect(this.meta.watchMode).toBe(true)
      },
    })
  })

  test('configureServer hook', async () => {
    expect.assertions(4)

    await createServerWithPlugin({
      name: 'test',
      configureServer() {
        expect(this).toMatchObject({
          debug: expect.any(Function),
          info: expect.any(Function),
          warn: expect.any(Function),
          error: expect.any(Function),
          meta: expect.any(Object),
        })
        expect(this.meta.rollupVersion).toBeTypeOf('string')
        expect(this.meta.viteVersion).toBeTypeOf('string')
        expect(this.meta.watchMode).toBe(true)
      },
    })
  })

  test('configurePreviewServer hook', async () => {
    expect.assertions(4)

    await createPreviewServerWithPlugin({
      name: 'test',
      configurePreviewServer() {
        expect(this).toMatchObject({
          debug: expect.any(Function),
          info: expect.any(Function),
          warn: expect.any(Function),
          error: expect.any(Function),
          meta: expect.any(Object),
        })
        expect(this.meta.rollupVersion).toBeTypeOf('string')
        expect(this.meta.viteVersion).toBeTypeOf('string')
        expect(this.meta.watchMode).toBe(false)
      },
    })
  })

  test('transformIndexHtml hook in dev', async () => {
    expect.assertions(4)

    const server = await createServerWithPlugin({
      name: 'test',
      transformIndexHtml() {
        expect(this).toMatchObject({
          debug: expect.any(Function),
          info: expect.any(Function),
          warn: expect.any(Function),
          error: expect.any(Function),
          meta: expect.any(Object),
        })
        expect(this.meta.rollupVersion).toBeTypeOf('string')
        expect(this.meta.viteVersion).toBeTypeOf('string')
        expect(this.meta.watchMode).toBe(true)
      },
    })
    await server.transformIndexHtml('/index.html', '<html></html>')
  })

  test('transformIndexHtml hook in build', async () => {
    expect.assertions(4)

    await buildWithPlugin({
      name: 'test',
      transformIndexHtml() {
        expect(this).toMatchObject({
          debug: expect.any(Function),
          info: expect.any(Function),
          warn: expect.any(Function),
          error: expect.any(Function),
          meta: expect.any(Object),
        })
        expect(this.meta.rollupVersion).toBeTypeOf('string')
        expect(this.meta.viteVersion).toBeTypeOf('string')
        expect(this.meta.watchMode).toBe(false)
      },
    })
  })

  test('handleHotUpdate hook', async () => {
    expect.assertions(4)

    const { promise, resolve } = promiseWithResolvers<void>()
    const server = await createServerWithPlugin({
      name: 'test',
      handleHotUpdate() {
        expect(this).toMatchObject({
          debug: expect.any(Function),
          info: expect.any(Function),
          warn: expect.any(Function),
          error: expect.any(Function),
          meta: expect.any(Object),
        })
        expect(this.meta.rollupVersion).toBeTypeOf('string')
        expect(this.meta.viteVersion).toBeTypeOf('string')
        expect(this.meta.watchMode).toBe(true)
        resolve()
      },
    })
    server.watcher.emit(
      'change',
      path.resolve(import.meta.dirname, 'index.html'),
    )

    await promise
  })

  test('hotUpdate hook', async () => {
    expect.assertions(4)

    const { promise, resolve } = promiseWithResolvers<void>()
    const server = await createServerWithPlugin({
      name: 'test',
      hotUpdate() {
        if (this.environment.name !== 'client') return

        expect(this).toMatchObject({
          debug: expect.any(Function),
          info: expect.any(Function),
          warn: expect.any(Function),
          error: expect.any(Function),
          meta: expect.any(Object),
          environment: expect.any(Object),
        })
        expect(this.meta.rollupVersion).toBeTypeOf('string')
        expect(this.meta.viteVersion).toBeTypeOf('string')
        expect(this.meta.watchMode).toBe(true)
        resolve()
      },
    })
    server.watcher.emit(
      'change',
      path.resolve(import.meta.dirname, 'index.html'),
    )

    await promise
  })

  for (const { title, server: serverOptions, plugin, expectedEnvironments } of [
    {
      title: 'by default',
      server: {},
      plugin: {},
      expectedEnvironments: ['client', 'ssr'],
    },
    {
      title: 'with the server opt-out',
      server: {
        perEnvironmentStartEndDuringDev: false,
        perEnvironmentWatchChangeDuringDev: false,
      },
      plugin: {},
      expectedEnvironments: ['client'],
    },
    {
      title: 'with the server opt-out and the plugin opt-in',
      server: {
        perEnvironmentStartEndDuringDev: false,
        perEnvironmentWatchChangeDuringDev: false,
      },
      plugin: {
        perEnvironmentStartEndDuringDev: true,
        perEnvironmentWatchChangeDuringDev: true,
      },
      expectedEnvironments: ['client', 'ssr'],
    },
  ]) {
    test(`buildStart, buildEnd and watchChange are called for ${expectedEnvironments.join(' and ')} ${title}`, async () => {
      const environmentsByHook: Record<string, string[]> = {}
      const recordHook = (hook: string) =>
        function (this: { environment: { name: string } }) {
          ;(environmentsByHook[hook] ??= []).push(this.environment.name)
        }

      const server = await createServer({
        configFile: false,
        root: import.meta.dirname,
        plugins: [
          {
            name: 'test',
            ...plugin,
            buildStart: recordHook('buildStart'),
            buildEnd: recordHook('buildEnd'),
            watchChange: recordHook('watchChange'),
          },
        ],
        logLevel: 'error',
        server: { middlewareMode: true, ws: false, ...serverOptions },
      })
      onTestFinished(() => server.close())

      server.watcher.emit(
        'change',
        path.resolve(import.meta.dirname, 'some-file.js'),
      )
      await server.environments.ssr.pluginContainer.buildStart()
      await server.close()

      const sortedEnvironmentsByHook = Object.fromEntries(
        Object.entries(environmentsByHook).map(([hook, environments]) => [
          hook,
          environments.sort(),
        ]),
      )
      expect(sortedEnvironmentsByHook).toStrictEqual({
        buildStart: expectedEnvironments,
        buildEnd: expectedEnvironments,
        watchChange: expectedEnvironments,
      })
    })
  }

  test('transform hook in dev', async () => {
    expect.assertions(4)

    const server = await createServerWithPlugin({
      name: 'test',
      transform(_code, id) {
        if (id !== RESOLVED_ENTRY_ID) return
        expect(this).toMatchObject({
          debug: expect.any(Function),
          info: expect.any(Function),
          warn: expect.any(Function),
          error: expect.any(Function),
          meta: expect.any(Object),
        })
        expect(this.meta.rollupVersion).toBeTypeOf('string')
        expect(this.meta.viteVersion).toBeTypeOf('string')
        expect(this.meta.watchMode).toBe(true)
      },
    })
    await server.transformRequest(ENTRY_ID)
    await server.close()
  })

  test('transform hook in build', async () => {
    expect.assertions(4)

    await buildWithPlugin({
      name: 'test',
      transform(_code, id) {
        if (id !== RESOLVED_ENTRY_ID) return
        expect(this).toMatchObject({
          debug: expect.any(Function),
          info: expect.any(Function),
          warn: expect.any(Function),
          error: expect.any(Function),
          meta: expect.any(Object),
        })
        expect(this.meta.rollupVersion).toBeTypeOf('string')
        expect(this.meta.viteVersion).toBeTypeOf('string')
        expect(this.meta.watchMode).toBe(false)
      },
    })
  })

  test('this.fs is supported in dev', async () => {
    expect.hasAssertions()

    const server = await createServerWithPlugin({
      name: 'test',
      resolveId(id) {
        if (id !== ENTRY_ID) return
        expect(this.fs.readFile).toBeTypeOf('function')
      },
    })
    await server.transformRequest(ENTRY_ID)
    await server.close()
  })
})

describe('watcher add/unlink error handling', () => {
  test("'add' event logs error when watchChange throws", async () => {
    const { promise, resolve } = promiseWithResolvers<void>()
    const error = new Error('async watchChange error')

    const logError = vi.fn()
    const logger = createLogger('error')
    logger.error = (...args) => {
      logError(...args)
      resolve()
    }

    const server = await createServerWithPlugin(
      {
        name: 'test',
        watchChange() {
          return Promise.reject(error)
        },
      },
      logger,
    )

    server.watcher.emit(
      'add',
      path.resolve(import.meta.dirname, 'some-file.js'),
    )

    await promise
    expect(logError).toHaveBeenCalled()
    expect(logError).toHaveBeenCalledWith(error)
  })

  test("'change' event logs error when watchChange throws", async () => {
    const { promise, resolve } = promiseWithResolvers<void>()
    const error = new Error('async watchChange error')

    const logError = vi.fn()
    const logger = createLogger('error')
    logger.error = (...args) => {
      logError(...args)
      resolve()
    }

    const server = await createServerWithPlugin(
      {
        name: 'test',
        watchChange() {
          return Promise.reject(error)
        },
      },
      logger,
    )

    server.watcher.emit(
      'change',
      path.resolve(import.meta.dirname, 'some-file.js'),
    )

    await promise
    expect(logError).toHaveBeenCalled()
    expect(logError).toHaveBeenCalledWith(error)
  })

  test("'unlink' event logs error when watchChange throws", async () => {
    const { promise, resolve } = promiseWithResolvers<void>()
    const error = new Error('async watchChange error')

    const logError = vi.fn()
    const logger = createLogger('error')
    logger.error = (...args) => {
      logError(...args)
      resolve()
    }

    const server = await createServerWithPlugin(
      {
        name: 'test',
        watchChange() {
          return Promise.reject(error)
        },
      },
      logger,
    )

    server.watcher.emit(
      'unlink',
      path.resolve(import.meta.dirname, 'some-file.js'),
    )

    await promise
    expect(logError).toHaveBeenCalled()
    expect(logError).toHaveBeenCalledWith(error)
  })
})

describe('closeServer hook', () => {
  test('is called with reason "close" on server.close()', async () => {
    const closeServer = vi.fn()
    const server = await createServerWithPlugin({
      name: 'test',
      closeServer,
    })

    await server.close()

    expect(closeServer).toHaveBeenCalledTimes(1)
    expect(closeServer).toHaveBeenCalledWith({ reason: 'close' })
  })

  test('receives a minimal plugin context as `this`', async () => {
    expect.assertions(2)

    const server = await createServerWithPlugin({
      name: 'test',
      closeServer() {
        expect(this).toMatchObject({
          debug: expect.any(Function),
          info: expect.any(Function),
          warn: expect.any(Function),
          error: expect.any(Function),
          meta: expect.any(Object),
        })
        // Global hooks don't have an environment.
        expect(this).not.toHaveProperty('environment')
      },
    })

    await server.close()
  })

  test('is awaited before server.close() resolves', async () => {
    let hookDone = false
    const server = await createServerWithPlugin({
      name: 'test',
      async closeServer() {
        await new Promise((r) => setTimeout(r, 10))
        hookDone = true
      },
    })

    await server.close()

    // `server.close()` does not resolve until the async hook has completed.
    expect(hookDone).toBe(true)
  })

  test('runs after the server is torn down (after closeBundle)', async () => {
    const order: string[] = []
    const server = await createServerWithPlugin({
      name: 'test',
      closeBundle() {
        order.push('closeBundle')
      },
      closeServer() {
        order.push('closeServer')
      },
    })

    await server.close()

    // `closeBundle` runs as part of teardown (once per environment); the
    // `closeServer` hook runs afterwards, so it is the last event.
    expect(order.at(-1)).toBe('closeServer')
    expect(order.indexOf('closeBundle')).toBeLessThan(
      order.indexOf('closeServer'),
    )
  })

  test('runs hooks in parallel', async () => {
    const events: string[] = []
    const server = await createServer({
      configFile: false,
      root: import.meta.dirname,
      plugins: [
        {
          name: 'a',
          async closeServer() {
            events.push('a:start')
            await new Promise((r) => setTimeout(r, 20))
            events.push('a:end')
          },
        },
        {
          name: 'b',
          async closeServer() {
            events.push('b:start')
            await new Promise((r) => setTimeout(r, 20))
            events.push('b:end')
          },
        },
        resolveEntryPlugin,
      ],
      logLevel: 'error',
      server: { middlewareMode: true, ws: false },
    })

    await server.close()

    // Both hooks start before either finishes.
    expect(events.slice(0, 2)).toStrictEqual(['a:start', 'b:start'])
  })

  test('is called only once even if close() is called multiple times', async () => {
    const closeServer = vi.fn()
    const server = await createServerWithPlugin({
      name: 'test',
      closeServer,
    })

    await Promise.all([server.close(), server.close()])
    await server.close()

    expect(closeServer).toHaveBeenCalledTimes(1)
  })

  test('is called with reason "restart" on server.restart()', async () => {
    const closeServer = vi.fn()
    const server = await createServerWithPlugin({
      name: 'test',
      closeServer,
    })

    await server.restart()

    expect(closeServer).toHaveBeenCalledTimes(1)
    expect(closeServer).toHaveBeenCalledWith({ reason: 'restart' })

    await server.close()
  })
})

describe('createServer startup failure', () => {
  for (const hook of ['configureServer', 'buildStart']) {
    test(`closes the server when ${hook} throws in middleware mode`, async () => {
      const error = new Error(`${hook} failed`)
      const closeWrapper = vi.fn()

      await expect(
        createServerWithPlugin({
          name: 'test',
          configureServer(server) {
            const close = server.close.bind(server)
            server.close = () => {
              void close()
              closeWrapper()
              throw new Error('close failed')
            }
            if (hook === 'configureServer') throw error
          },
          buildStart() {
            if (hook === 'buildStart') throw error
          },
        }),
      ).rejects.toBe(error)
      expect(closeWrapper).toHaveBeenCalledOnce()
    })
  }

  for (const hook of ['options', 'createEnvironment']) {
    test(`closes the server when ${hook} throws`, async () => {
      const error = new Error(`${hook} failed`)
      const closeServer = vi.fn()

      await expect(
        createServerWithPlugin({
          name: 'test',
          config() {
            if (hook === 'createEnvironment') {
              return {
                environments: {
                  custom: {
                    dev: {
                      createEnvironment() {
                        throw error
                      },
                    },
                  },
                },
              }
            }
          },
          options() {
            if (hook === 'options') throw error
          },
          closeServer,
        }),
      ).rejects.toBe(error)
      expect(closeServer).toHaveBeenCalledOnce()
    })
  }

  test('closes the environment whose init failed', async () => {
    const error = new Error('options failed')
    const closeTransport = vi.fn()

    await expect(
      createServerWithPlugin({
        name: 'test',
        config() {
          return {
            environments: {
              custom: {
                dev: {
                  createEnvironment(name, config) {
                    return new DevEnvironment(name, config, {
                      hot: false,
                      transport: {
                        send: vi.fn(),
                        on: vi.fn(),
                        off: vi.fn(),
                        close: closeTransport,
                      },
                    })
                  },
                },
              },
            },
          }
        },
        options() {
          throw error
        },
      }),
    ).rejects.toBe(error)
    expect(closeTransport).toHaveBeenCalledOnce()
  })
})

describe('closePreviewServer hook', () => {
  test('is called on preview server.close()', async () => {
    const closePreviewServer = vi.fn()
    const server = await createPreviewServerWithPlugin({
      name: 'test',
      closePreviewServer,
    })

    await server.close()

    expect(closePreviewServer).toHaveBeenCalledTimes(1)
  })

  test('is awaited before server.close() resolves', async () => {
    let hookDone = false
    const server = await createPreviewServerWithPlugin({
      name: 'test',
      async closePreviewServer() {
        await new Promise((r) => setTimeout(r, 10))
        hookDone = true
      },
    })

    await server.close()

    // `server.close()` does not resolve until the async hook has completed.
    expect(hookDone).toBe(true)
  })
})

describe('preview startup failure', () => {
  test('closes the server when configurePreviewServer throws', async () => {
    const error = new Error('configurePreviewServer failed')
    const closePreviewServer = vi.fn()

    await expect(
      preview({
        configFile: false,
        root: import.meta.dirname,
        plugins: [
          {
            name: 'throws',
            configurePreviewServer() {
              throw error
            },
          },
          { name: 'test', closePreviewServer },
        ],
        logLevel: 'error',
      }),
    ).rejects.toBe(error)
    // the caller never gets a server to call close() on, so the hooks run here
    expect(closePreviewServer).toHaveBeenCalledOnce()
  })

  test('closes the server when a configurePreviewServer post hook throws', async () => {
    const error = new Error('post hook failed')
    const closePreviewServer = vi.fn()

    await expect(
      preview({
        configFile: false,
        root: import.meta.dirname,
        plugins: [
          {
            name: 'throws',
            configurePreviewServer() {
              return () => {
                throw error
              }
            },
          },
          { name: 'test', closePreviewServer },
        ],
        logLevel: 'error',
      }),
    ).rejects.toBe(error)
    expect(closePreviewServer).toHaveBeenCalledOnce()
  })

  test('closes the server when the port cannot be used', async () => {
    await using blocker = net.createServer()
    await new Promise<void>((resolve) =>
      blocker.listen(0, '127.0.0.1', resolve),
    )
    const port = (blocker.address() as net.AddressInfo).port
    const closePreviewServer = vi.fn()

    await expect(
      preview({
        configFile: false,
        root: import.meta.dirname,
        plugins: [{ name: 'test', closePreviewServer }],
        logLevel: 'error',
        preview: { port, strictPort: true, host: '127.0.0.1' },
      }),
    ).rejects.toThrow(`Port ${port} is already in use`)
    expect(closePreviewServer).toHaveBeenCalledOnce()
  })
})

describe('plugin hook errors', () => {
  for (const [hook, run] of [
    ['config', resolveConfigWithPlugin],
    ['configEnvironment', resolveConfigWithPlugin],
    ['configResolved', resolveConfigWithPlugin],
    ['configureServer', createServerWithPlugin],
    ['buildStart', createServerWithPlugin],
    ['buildApp', buildAppWithPlugin],
    ['transformIndexHtml', transformIndexHtmlWithPlugin],
    ['resolveId', transformRequestWithPlugin],
    ['load', transformRequestWithPlugin],
    ['transform', transformRequestWithPlugin],
  ] as const) {
    test(`${hook} hook error has the plugin and hook`, async () => {
      const plugin = {
        name: 'throws',
        [hook]() {
          throw new Error('missing apiKey')
        },
      } as Plugin

      await expect(run(plugin)).rejects.toMatchObject({
        plugin: 'throws',
        hook,
        message: 'missing apiKey',
      })
    })
  }

  for (const hook of ['load', 'transform'] as const) {
    test(`${hook} hook error has the module id`, async () => {
      const plugin = {
        name: 'throws',
        [hook]() {
          throw new Error('missing apiKey')
        },
      } as Plugin

      await expect(transformRequestWithPlugin(plugin)).rejects.toMatchObject({
        id: RESOLVED_ENTRY_ID,
      })
    })
  }

  for (const hook of ['hotUpdate', 'handleHotUpdate'] as const) {
    test(`${hook} hook error sent to the client has the plugin`, async () => {
      const server = await createServerWithPlugin({
        name: 'throws',
        [hook]() {
          throw new Error('missing apiKey')
        },
      } as Plugin)
      const { promise, resolve } = promiseWithResolvers<unknown>()
      vi.spyOn(server.environments.client.hot, 'send').mockImplementation(
        resolve as never,
      )

      server.watcher.emit(
        'change',
        path.resolve(import.meta.dirname, 'index.html'),
      )

      expect(await promise).toMatchObject({
        type: 'error',
        err: {
          plugin: 'throws',
          message: 'missing apiKey',
        },
      })
    })
  }

  for (const [hook, run] of [
    ['configureServer', createServerWithPlugin],
    ['load', transformRequestWithPlugin],
    ['transform', transformRequestWithPlugin],
  ] as const) {
    test(`${hook} hook keeps the plugin of an error that already has one`, async () => {
      const error = Object.assign(new Error('bad syntax'), { plugin: 'inner' })

      await expect(
        run({
          name: 'outer',
          [hook]() {
            throw error
          },
        } as Plugin),
      ).rejects.toMatchObject({ plugin: 'inner', message: 'bad syntax' })
    })
  }

  test('rethrows a non-error value as is', async () => {
    await expect(
      createServerWithPlugin({
        name: 'throws',
        configureServer() {
          throw 'oops'
        },
      }),
    ).rejects.toBe('oops')
  })

  test('error has the new plugin name after a rename', async () => {
    let fail = false
    const plugin: Plugin = {
      name: 'before',
      resolveId() {
        if (fail) throw new Error('missing apiKey')
      },
    }
    const server = await createServerWithPlugin(plugin)
    const { pluginContainer } = server.environments.client
    await pluginContainer.resolveId('id')

    plugin.name = 'after'
    fail = true

    await expect(pluginContainer.resolveId('id')).rejects.toMatchObject({
      plugin: 'after',
    })
  })
})

test('runs the new hook after a plugin replaces it', async () => {
  const plugin: Plugin = { name: 'replaces', resolveId: () => '/first' }
  const server = await createServerWithPlugin(plugin)
  const { pluginContainer } = server.environments.client
  await pluginContainer.resolveId('id')

  plugin.resolveId = () => '/second'

  expect(await pluginContainer.resolveId('id')).toMatchObject({
    id: '/second',
  })
})
