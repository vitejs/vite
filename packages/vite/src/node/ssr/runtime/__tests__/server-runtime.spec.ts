import { existsSync, readdirSync } from 'node:fs'
import { posix, resolve, win32 } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { describe, expect, vi } from 'vitest'
import type { HMRLogger, ModuleRunner } from '../../../../module-runner'
import type { ExternalFetchResult } from '../../../../shared/invokeMethods'
import { isWindows, slash } from '../../../../shared/utils'
import { createServer } from '../../../server'
import {
  createRunnableDevEnvironment,
  isRunnableDevEnvironment,
} from '../../../server/environments/runnableEnvironment'
import { createFixtureEditor, runnerTest as it } from './utils'

const _URL = URL

for (const { fullBundle, title } of [
  {
    fullBundle: [
      './fixtures/dynamic-import.js',
      './fixtures/simple.js',
      './fixtures/test.css',
      './fixtures/test.module.css',
      './fixtures/assets.js',
      './fixtures/top-level-object.js',
      './fixtures/cyclic2/test11/index.js',
      './fixtures/cyclic2/test10/index.js',
      './fixtures/cyclic2/test9/index.js',
      './fixtures/live-binding/test4/index.js',
      './fixtures/live-binding/test3/index.js',
      './fixtures/live-binding/test2/index.js',
      './fixtures/live-binding/test1/index.js',
      './fixtures/execution-order-re-export/index.js',
      './fixtures/cyclic2/test7/Ion.js',
      './fixtures/cyclic2/test6/index.js',
      './fixtures/cyclic2/test5/index.js',
      './fixtures/cyclic2/test4/index.js',
      './fixtures/cyclic2/test3/index.js',
      './fixtures/cyclic2/test2/index.js',
      './fixtures/cyclic2/test1/index.js',
      './fixtures/no-this/importer.js',
      './fixtures/native.js',
      './fixtures/installed.js',
      './fixtures/virtual.js',
      './fixtures/cyclic/entry.js',
      './fixtures/tla-circular/index.js',
      './fixtures/has-error.js',
      './fixtures/basic.js',
      './fixtures/simple.js?raw',
      './fixtures/simple.js?url',
      './fixtures/test.css?inline',
      './fixtures/oxc-runtime-helper.ts',

      // TODO: this fails during bundle, not at runtime
      // './fixtures/esm-external-non-existing.js',
      // './fixtures/cjs-external-non-existing.js',
    ],
    title: 'full bundle mode',
  },
  { fullBundle: [], title: 'dev mode' },
]) {
  describe(`module runner initialization (${title})`, () => {
    it.override('fullBundle', fullBundle)
    it.override('config', {
      resolve: {
        external: ['tinyglobby'],
        noExternal: ['@oxc-project/runtime'],
      },
    })

    it('correctly runs ssr code', async ({ runner }) => {
      const mod = await runner.import('./fixtures/simple.js')
      expect(mod.test).toBe('I am initialized')

      // loads the same module if id is a file url
      const fileUrl = new _URL('./fixtures/simple.js', import.meta.url)
      const mod2 = await runner.import(fileUrl.toString())
      expect(mod).toBe(mod2)

      // loads the same module if id is a file path
      const filePath = fileURLToPath(fileUrl)
      const mod3 = await runner.import(filePath)
      expect(mod).toBe(mod3)
    })

    it('css is loaded correctly', async ({ runner }) => {
      const css = await runner.import('/fixtures/test.css')
      expect(css.default).toBeUndefined()
      const module = await runner.import('/fixtures/test.module.css')
      expect(module).toMatchObject({
        default: {
          test: expect.stringMatching(/^_test_/),
        },
        test: expect.stringMatching(/^_test_/),
      })
    })

    it('assets are loaded correctly', async ({ runner, fullBundle }) => {
      const assets = await runner.import('/fixtures/assets.js')
      if (fullBundle.length) {
        expect(assets).toMatchObject({
          mov: 'data:video/quicktime;base64,',
          txt: 'data:text/plain;base64,',
          png: 'data:image/png;base64,',
          webp: 'data:image/webp;base64,',
        })
      } else {
        expect(assets).toMatchObject({
          mov: '/fixtures/assets/placeholder.mov',
          txt: '/fixtures/assets/placeholder.txt',
          png: '/fixtures/assets/placeholder.png',
          webp: '/fixtures/assets/placeholder.webp',
        })
      }
    })

    it('ids with Vite queries are loaded correctly', async ({
      runner,
      fullBundle,
    }) => {
      const raw = await runner.import('/fixtures/simple.js?raw')
      expect(raw.default).toMatchInlineSnapshot(`
      "export const test = 'I am initialized'

      import.meta.hot?.accept()
      "
    `)
      const url = await runner.import('/fixtures/simple.js?url')
      if (fullBundle.length) {
        expect(url.default).toMatch('/assets')
      } else {
        expect(url.default).toMatchInlineSnapshot(`"/fixtures/simple.js"`)
      }
      const inline = await runner.import('/fixtures/test.css?inline')
      expect(inline.default).toMatchInlineSnapshot(`
      ".test {
        color: red;
      }
      "
    `)
    })

    it('modules with query strings are treated as different modules', async ({
      runner,
      fullBundle,
      skip,
    }) => {
      skip(!!fullBundle.length)
      const modSimple = await runner.import('/fixtures/simple.js')
      const modUrl = await runner.import('/fixtures/simple.js?url')
      expect(modSimple).not.toBe(modUrl)
      expect(modUrl.default).toBe('/fixtures/simple.js')
    })

    it('exports is not modifiable', async ({ runner, skip, fullBundle }) => {
      // TODO: fix in rolldown https://github.com/rolldown/rolldown/issues/7722
      skip(!!fullBundle.length, "rolldown's module is not sealed")

      const mod = await runner.import('/fixtures/simple.js')
      expect(Object.isSealed(mod)).toBe(true)
      expect(() => {
        mod.test = 'I am modified'
      }).toThrowErrorMatchingInlineSnapshot(
        `[TypeError: Cannot set property test of [object Module] which has only a getter]`,
      )
      expect(() => {
        delete mod.test
      }).toThrowErrorMatchingInlineSnapshot(
        `[TypeError: Cannot delete property 'test' of [object Module]]`,
      )
      expect(() => {
        Object.defineProperty(mod, 'test', { value: 'I am modified' })
      }).toThrowErrorMatchingInlineSnapshot(
        `[TypeError: Cannot redefine property: test]`,
      )
      expect(() => {
        mod.other = 'I am added'
      }).toThrowErrorMatchingInlineSnapshot(
        `[TypeError: Cannot add property other, object is not extensible]`,
      )
    })

    it('throws the same error', async ({ runner }) => {
      expect.assertions(3)
      const s = Symbol()
      try {
        await runner.import('/fixtures/has-error.js')
      } catch (e: any) {
        expect(e[s]).toBeUndefined()
        e[s] = true
        expect(e[s]).toBe(true)
      }

      try {
        await runner.import('/fixtures/has-error.js')
      } catch (e: any) {
        expect(e[s]).toBe(true)
      }
    })

    it('correctly imports a virtual module', async ({ runner }) => {
      const mod = await runner.import('/fixtures/virtual.js')
      expect(mod.msg0).toBe('virtual0')
      expect(mod.msg).toBe('virtual')
    })

    it('importing package from node_modules', async ({ runner }) => {
      const mod = (await runner.import(
        '/fixtures/installed.js',
      )) as typeof import('tinyspy')
      const fn = mod.spy()
      fn()
      expect(fn.called).toBe(true)
    })

    it('importing native node package', async ({ runner }) => {
      const mod = await runner.import('/fixtures/native.js')
      expect(mod.readdirSync).toBe(readdirSync)
      expect(mod.existsSync).toBe(existsSync)
    })

    it('resolves circular imports between modules with top-level await', async ({
      runner,
    }) => {
      const mod = await runner.import('/fixtures/tla-circular/index.js')

      expect(mod.a).toBe('a')
      expect(mod.b).toBe('b')
      expect(mod.getA()).toBe('a')
      expect(mod.getB()).toBe('b')
    })

    it('this of the exported function should be undefined', async ({
      runner,
    }) => {
      const mod = await runner.import('/fixtures/no-this/importer.js')
      expect(mod.result).toBeUndefined()
    })

    for (const entry of [
      '/fixtures/cyclic2/test1/index.js',
      '/fixtures/cyclic2/test2/index.js',
      '/fixtures/cyclic2/test3/index.js',
      '/fixtures/cyclic2/test4/index.js',
    ]) {
      it(`cyclic ${entry}`, async ({ runner }) => {
        const mod = await runner.import(entry)
        expect({ ...mod }).toStrictEqual({
          dep1: {
            ok: true,
          },
          dep2: {
            ok: true,
          },
        })
      })
    }

    it(`cyclic invalid 1`, async ({ runner }) => {
      // Node also fails but with a different message
      //   $ node packages/vite/src/node/ssr/runtime/__tests__/fixtures/cyclic2/test5/index.js
      //   ReferenceError: Cannot access 'dep1' before initialization
      await expect(() =>
        runner.import('/fixtures/cyclic2/test5/index.js'),
      ).rejects.toMatchInlineSnapshot(
        `[TypeError: Cannot read properties of undefined (reading 'ok')]`,
      )
    })

    it(`cyclic with mixed import and re-export`, async ({ runner }) => {
      const mod = await runner.import('/fixtures/cyclic2/test7/Ion.js')
      expect(mod).toMatchInlineSnapshot(`
      {
        "IonTypes": {
          "BLOB": "Blob",
        },
        "dom": {
          "Blob": "Blob",
        },
      }
    `)
    })

    for (const entry of [
      '/fixtures/cyclic2/test10/index.js',
      '/fixtures/cyclic2/test11/index.js',
    ]) {
      it(`cyclic export * from a module still evaluating ${entry}`, async ({
        runner,
      }) => {
        const mod = await runner.import(entry)
        expect(mod.result).toStrictEqual({
          fromA: 42,
          fromB: 42,
          bKeys: ['value'],
        })
      })
    }

    // an unrelated import that has not settled must not delay anything
    async function startPendingImport(
      runner: ModuleRunner,
      onTestFinished: (fn: () => void | Promise<void>) => void,
    ) {
      let resolve!: () => void
      let started!: () => void
      const isStarted = new Promise<void>((r) => (started = r))
      ;(globalThis as any).__viteTestPending__ = {
        promise: new Promise<void>((r) => (resolve = r)),
        started,
      }
      const pending = runner.import('/fixtures/cyclic2/test10/pending.js')
      onTestFinished(async () => {
        resolve()
        await pending
        delete (globalThis as any).__viteTestPending__
      })
      // wait until pending.js is evaluating
      await isStarted
    }

    for (const withPending of [false, true]) {
      it(`cyclic export * namespaces are sealed once evaluated (pending import: ${withPending})`, async ({
        runner,
        fullBundle,
        skip,
        onTestFinished,
      }) => {
        skip(!!fullBundle.length, "rolldown's module is not sealed")
        if (withPending) await startPendingImport(runner, onTestFinished)

        await runner.import('/fixtures/cyclic2/test10/index.js')
        const a = await runner.import('/fixtures/cyclic2/test10/a.js')
        const b = await runner.import('/fixtures/cyclic2/test10/b.js')
        // not part of the cycle, evaluated after it
        const downstream = await runner.import(
          '/fixtures/cyclic2/test10/downstream.js',
        )
        expect(downstream.value).toBe(42)
        expect(Object.isSealed(a)).toBe(true)
        expect(Object.isSealed(b)).toBe(true)
        expect(Object.isSealed(downstream)).toBe(true)
      })
    }

    for (const withPending of [false, true]) {
      it(`cyclic export * does not retain re-evaluated namespaces (pending import: ${withPending})`, async ({
        runner,
        fullBundle,
        skip,
        onTestFinished,
      }) => {
        skip(!!fullBundle.length)
        if (withPending) await startPendingImport(runner, onTestFinished)
        setFlagsFromString('--expose-gc')
        const gc: () => void = runInNewContext('gc')

        const files = ['a.js', 'b.js', 'leaf.js', 'index.js', 'downstream.js']
        const url = '/fixtures/cyclic2/test10/downstream.js'
        await runner.import('/fixtures/cyclic2/test10/index.js')
        const first = new WeakRef(await runner.import(url))
        for (const file of files) {
          const mod = runner.evaluatedModules.getModuleByUrl(
            `/fixtures/cyclic2/test10/${file}`,
          )
          if (mod) runner.evaluatedModules.invalidateModule(mod)
        }
        await runner.import('/fixtures/cyclic2/test10/index.js')
        expect((await runner.import(url)).value).toBe(42)

        await setTimeout(0)
        gc()
        expect(first.deref()).toBeUndefined()
      })
    }

    it(`execution order with mixed import and re-export`, async ({
      runner,
      onTestFinished,
    }) => {
      const spy = vi.spyOn(console, 'log').mockImplementation(() => {})
      onTestFinished(() => spy.mockRestore())

      await runner.import('/fixtures/execution-order-re-export/index.js')
      expect(spy.mock.calls.map((v) => v[0])).toMatchInlineSnapshot(`
      [
        "dep1",
        "dep2",
      ]
    `)
    })

    it(`live binding (export default function f)`, async ({ runner }) => {
      const mod = await runner.import('/fixtures/live-binding/test1/index.js')
      expect(mod.default).toMatchInlineSnapshot(`
      [
        2,
        3,
      ]
    `)
    })

    it(`live binding (export default f)`, async ({ runner }) => {
      const mod = await runner.import('/fixtures/live-binding/test2/index.js')
      expect(mod.default).toMatchInlineSnapshot(`
      [
        1,
        1,
      ]
    `)
    })

    it(`live binding (export { f as default })`, async ({ runner }) => {
      const mod = await runner.import('/fixtures/live-binding/test3/index.js')
      expect(mod.default).toMatchInlineSnapshot(`
      [
        2,
        3,
      ]
    `)
    })

    it(`live binding (export default class C)`, async ({ runner }) => {
      const mod = await runner.import('/fixtures/live-binding/test4/index.js')
      expect(mod.default).toMatchInlineSnapshot(`
      [
        2,
        3,
      ]
    `)
    })

    it(`export default getter is hoisted`, async ({ runner }) => {
      // Node error is `ReferenceError: Cannot access 'dep' before initialization`
      // It should be an error but currently `undefined` fallback.
      expect(
        await runner.import('/fixtures/cyclic2/test9/index.js'),
      ).toMatchInlineSnapshot(
        `
      {
        "default": undefined,
      }
    `,
      )
    })

    it('oxc runtime helpers are loadable', async ({ runner }) => {
      const mod = await runner.import('/fixtures/oxc-runtime-helper.ts')
      expect(mod.result).toMatchInlineSnapshot(`
      "<script>
        console.log('hi')
      </script>"
    `)
    })

    it(`handle Object variable`, async ({ runner }) => {
      const mod = await runner.import('/fixtures/top-level-object.js')
      expect(mod).toMatchInlineSnapshot(`
      {
        "Object": "my-object",
      }
    `)
    })

    it('dynamic imports in FBM', async ({ runner }) => {
      const mod = await runner.import('./fixtures/dynamic-import.js')
      const modules = await mod.initialize(true)

      expect(modules.static).toBe(modules.dynamicProcessed)
      expect(modules.dynamicProcessed.test).toBeTypeOf('string')
      expect(modules.dynamicProcessed.test).toBe(modules.static.test)
    })
  })
}

describe('not supported by bundle mode', () => {
  // if bundle throws an error, we should stopn waiting
  it('importing external cjs library checks exports', async ({ runner }) => {
    await expect(() => runner.import('/fixtures/cjs-external-non-existing.js'))
      .rejects.toThrowErrorMatchingInlineSnapshot(`
      [SyntaxError: [vite] Named export 'nonExisting' not found. The requested module '@vitejs/cjs-external' is a CommonJS module, which may not support all module.exports as named exports.
      CommonJS modules can always be imported via the default export, for example using:

      import pkg from '@vitejs/cjs-external';
      const {nonExisting} = pkg;
      ]
    `)
    // subsequent imports of the same external package should not throw if imports are correct
    await expect(
      runner.import('/fixtures/cjs-external-existing.js'),
    ).resolves.toMatchObject({
      result: 'world',
    })
  })

  it('importing external esm library checks exports', async ({ runner }) => {
    await expect(() =>
      runner.import('/fixtures/esm-external-non-existing.js'),
    ).rejects.toThrowErrorMatchingInlineSnapshot(
      `[SyntaxError: [vite] The requested module '@vitejs/esm-external' does not provide an export named 'nonExisting']`,
    )
    // subsequent imports of the same external package should not throw if imports are correct
    await expect(
      runner.import('/fixtures/esm-external-existing.js'),
    ).resolves.toMatchObject({
      result: 'world',
    })
  })

  it("dynamic import doesn't produce duplicates", async ({ runner }) => {
    const mod = await runner.import('/fixtures/dynamic-import.js')
    const modules = await mod.initialize()
    // toBe checks that objects are actually the same, not just structurally
    // using toEqual here would be a mistake because it check the structural difference
    expect(modules.static).toBe(modules.dynamicProcessed)
    expect(modules.static).toBe(modules.dynamicRelative)
    expect(modules.static).toBe(modules.dynamicAbsolute)
    expect(modules.static).toBe(modules.dynamicAbsoluteExtension)
    expect(modules.static).toBe(modules.dynamicAbsoluteFull)
    expect(modules.static).toBe(modules.dynamicFileUrl)
  })

  it('can load virtual modules as an entry point', async ({ runner }) => {
    const mod = await runner.import('virtual:test')
    expect(mod.msg).toBe('virtual')

    // already resolved id works similar to `transformRequest`
    expect(await runner.import(`\0virtual:normal`)).toMatchInlineSnapshot(`
      {
        "default": "ok",
      }
    `)

    // escaped virtual module id works
    expect(await runner.import(`/@id/__x00__virtual:normal`))
      .toMatchInlineSnapshot(`
      {
        "default": "ok",
      }
    `)

    // timestamp query works
    expect(await runner.import(`virtual:normal?t=${Date.now()}`))
      .toMatchInlineSnapshot(`
      {
        "default": "ok",
      }
    `)

    // other arbitrary queries don't work
    await expect(() =>
      runner.import('virtual:normal?abcd=1234'),
    ).rejects.toMatchObject({
      message: expect.stringContaining(
        'Failed to load url virtual:normal?abcd=1234',
      ),
    })
  })

  // files are virtual, so url is not defined
  it('correctly resolves module url', async ({ runner, server }) => {
    const { meta } = await runner.import('/fixtures/basic.js')
    const basicUrl = new _URL('./fixtures/basic.js', import.meta.url).toString()
    expect(meta.url).toBe(basicUrl)

    const filename = meta.filename!
    const dirname = meta.dirname!

    if (isWindows) {
      const cwd = process.cwd()
      const drive = `${cwd[0].toUpperCase()}:\\`
      const root = server.config.root.replace(/\\/g, '/')

      expect(filename.startsWith(drive)).toBe(true)
      expect(dirname.startsWith(drive)).toBe(true)

      expect(filename).toBe(win32.join(root, '.\\fixtures\\basic.js'))
      expect(dirname).toBe(win32.join(root, '.\\fixtures'))
    } else {
      const root = server.config.root

      expect(posix.join(root, './fixtures/basic.js')).toBe(filename)
      expect(posix.join(root, './fixtures')).toBe(dirname)
    }
  })

  it(`no maximum call stack error ModuleRunner.isCircularImport`, async ({
    runner,
  }) => {
    // entry.js ⇔ entry-cyclic.js
    //   ⇓
    // action.js
    const mod = await runner.import('./fixtures/cyclic/entry.js')
    await mod.setupCyclic()
    const action = await mod.importAction('/fixtures/cyclic/action')
    expect(action).toBeDefined()
  })

  // rolldown doesn't support this
  // - Cannot access 'dep1' before initialization
  it(`cyclic invalid 2`, async ({ runner }) => {
    // It should be an error but currently `undefined` fallback.
    expect(
      await runner.import('/fixtures/cyclic2/test6/index.js'),
    ).toMatchInlineSnapshot(
      `
      {
        "dep1": "dep1: dep2: undefined",
      }
    `,
    )
  })
})

describe('optimize-deps', () => {
  it.override('config', {
    cacheDir: 'node_modules/.vite-test',
    ssr: {
      noExternal: true,
      optimizeDeps: {
        include: ['@vitejs/cjs-external'],
      },
    },
  })

  it('optimized dep as entry', async ({ runner }) => {
    const mod = await runner.import('@vitejs/cjs-external')
    expect(mod.default.hello()).toMatchInlineSnapshot(`"world"`)
  })
})

describe('resolveId absolute path entry', () => {
  it.override('config', {
    plugins: [
      {
        name: 'test-resolevId',
        enforce: 'pre',
        resolveId(source) {
          if (
            source === 'virtual:basic-alias' ||
            source ===
              posix.join(this.environment.config.root, 'fixtures/basic.js')
          ) {
            return '\0virtual:basic'
          }
        },
        load(id) {
          if (id === '\0virtual:basic') {
            return `export const name = "virtual:basic"`
          }
        },
      },
    ],
  })

  it('ssrLoadModule', async ({ server }) => {
    const mod = await server.ssrLoadModule(
      posix.join(server.config.root, 'fixtures/basic.js'),
    )
    expect(mod.name).toMatchInlineSnapshot(`"virtual:basic"`)
  })

  it('runner', async ({ server, runner }) => {
    const mod = await runner.import(
      posix.join(server.config.root, 'fixtures/basic.js'),
    )
    expect(mod.name).toMatchInlineSnapshot(`"virtual:basic"`)
  })

  describe('in full bundle mode', () => {
    const entry = posix.join(slash(import.meta.dirname), 'fixtures/basic.js')
    it.override('fullBundle', [entry])

    it('accepts any ID that resolves to an entry facade', async ({
      runner,
    }) => {
      const mod = await runner.import('virtual:basic-alias')
      expect(mod.name).toMatchInlineSnapshot(`"virtual:basic"`)
    })
  })
})

describe('virtual module hmr', () => {
  let state = 'init'

  it.override('config', {
    server: {
      hmr: true,
    },
    plugins: [
      {
        name: 'test-resolevId',
        enforce: 'pre',
        resolveId(source) {
          if (source === 'virtual:test') {
            return '\0' + source
          }
        },
        load(id) {
          if (id === '\0virtual:test') {
            return `export default ${JSON.stringify(state)}`
          }
        },
      },
    ],
  })

  it('full reload', async ({ environment, runner }) => {
    const mod = await runner.import('virtual:test')
    expect(mod.default).toBe('init')
    state = 'reloaded'
    environment.moduleGraph.invalidateAll()
    environment.hot.send({ type: 'full-reload' })
    await vi.waitFor(() => {
      const mod = runner.evaluatedModules.getModuleById('\0virtual:test')
      expect(mod?.exports.default).toBe('reloaded')
    })
  })

  it("the external module's ID and file are resolved correctly", async ({
    server,
    runner,
  }) => {
    await runner.import(
      posix.join(server.config.root, 'fixtures/import-external.ts'),
    )
    const moduleNode = runner.evaluatedModules.getModuleByUrl('tinyglobby')!
    const meta = moduleNode.meta as ExternalFetchResult
    if (process.platform === 'win32') {
      expect(meta.externalize).toMatch(/^file:\/\/\/\w:\//) // file:///C:/
      expect(moduleNode.id).toMatch(/^\w:\//) // C:/
      expect(moduleNode.file).toMatch(/^\w:\//) // C:/
    } else {
      expect(meta.externalize).toMatch(/^file:\/\/\//) // file:///
      expect(moduleNode.id).toMatch(/^\//) // /
      expect(moduleNode.file).toMatch(/^\//) // /
    }
  })
})

describe('full reload in full bundle mode', () => {
  const hmrLogs: string[] = []
  it.override('fullBundle', ['./fixtures/full-reload.js'])
  it.override('runnerOptions', {
    hmr: {
      logger: {
        debug: (...messages) => hmrLogs.push(messages.join(' ')),
        error: (error) => hmrLogs.push(String(error)),
      },
    },
  })
  it.override('config', {
    server: {
      hmr: true,
      watch: { usePolling: true, interval: 10 },
    },
  })

  it('continues HMR after re-importing the entrypoint', async ({ runner }) => {
    const filename = resolve(import.meta.dirname, './fixtures/full-reload.js')
    const { editFile } = createFixtureEditor()

    expect(await runner.import('/fixtures/full-reload.js')).toHaveProperty(
      'value',
      'initial',
    )

    editFile(
      filename,
      (code) =>
        code.replace('initial', 'updated') + '\nimport.meta.hot?.accept()\n',
    )
    await vi.waitFor(
      () => {
        expect(
          [...runner.evaluatedModules.idToModuleMap.values()].find(
            (module) => module.exports?.value === 'updated',
          )?.exports,
        ).toHaveProperty('value', 'updated')
      },
      { timeout: 3_000 },
    )

    editFile(filename, (code) => code.replace('updated', 'updated-again'))
    await vi.waitFor(
      () => {
        expect(
          hmrLogs.some((log) => /hot updated: .*full-reload\.js/.test(log)),
        ).toBe(true)
      },
      { timeout: 3_000 },
    )
    expect(await runner.import('/fixtures/full-reload.js')).toHaveProperty(
      'value',
      'updated-again',
    )
  })
})

describe('fallback-only full reload in bundled mode', () => {
  it.override('fullBundle', ['./fixtures/fallback-only-reload.js'])
  it.override('config', { server: { hmr: true } })

  // the server sends this reload when the first build ends, which can be
  // while a request is running
  it('keeps the modules and the runtime', async ({ environment, runner }) => {
    const mod = await runner.import('/fixtures/fallback-only-reload.js')
    const runs = (globalThis as any).__fallbackOnlyReloadRuns
    const runtime = runner['rolldownDevRuntime']

    const notify = vi.spyOn(runner.hmrClient!, 'notifyListeners')
    environment.hot.send({ type: 'full-reload', path: '*', ifFallback: true })
    // payloads are handled in order
    environment.hot.send({ type: 'custom', event: 'test:handled' })
    await vi.waitFor(() =>
      expect(notify).toHaveBeenCalledWith('test:handled', undefined),
    )

    expect(runner['rolldownDevRuntime']).toBe(runtime)
    expect((globalThis as any).__fallbackOnlyReloadRuns).toBe(runs)
    // after a runtime reset, the chunk of this import is registered in the
    // new runtime, and the old one finds no factory for it
    expect(await mod.loadDep()).toHaveProperty('value', 'dep')
  })
})

describe('invalid package', () => {
  it.override('config', {
    environments: {
      ssr: {
        resolve: {
          noExternal: true,
        },
      },
    },
  })

  it('can catch resolve error on runtime', async ({ runner }) => {
    const mod = await runner.import('./fixtures/invalid-package/test.js')
    expect(await mod.test()).toMatchInlineSnapshot(`
      {
        "data": [Error: Failed to resolve entry for package "test-dep-invalid-exports". The package may have incorrect main/module/exports specified in its package.json.],
        "ok": false,
      }
    `)
  })
})

describe('full-reload during close', () => {
  it('does not error when server closes during full-reload re-import', async () => {
    const errors: (string | Error)[] = []
    const logger: HMRLogger = {
      error: (msg) => errors.push(msg),
      debug: () => {},
    }

    const server = await createServer({
      root: import.meta.dirname,
      logLevel: 'error',
      server: {
        middlewareMode: true,
        watch: null,
        ws: false,
      },
      optimizeDeps: {
        disabled: true,
        noDiscovery: true,
      },
      environments: {
        ssr: {
          dev: {
            createEnvironment(name, config) {
              return createRunnableDevEnvironment(name, config, {
                runnerOptions: { hmr: { logger } },
              })
            },
          },
        },
      },
      plugins: [
        {
          name: 'test-slow-virtual',
          enforce: 'pre',
          resolveId(source) {
            if (source === 'virtual:slow') return '\0virtual:slow'
          },
          async load(id) {
            if (id === '\0virtual:slow') {
              await setTimeout(10)
              return `export default "ok"`
            }
          },
        },
      ],
    })

    const env = server.environments.ssr
    if (!isRunnableDevEnvironment(env)) {
      throw new Error('expected RunnableDevEnvironment')
    }

    const mod = await env.runner.import('virtual:slow')
    expect(mod.default).toBe('ok')

    // re-import will run async via the HMR queue
    env.moduleGraph.invalidateAll()
    env.hot.send({ type: 'full-reload' })

    // server.close() -> environment.close() -> runner.close() ->
    // transport.disconnect() rejects the pending fetchModule RPC
    await server.close()
    await setTimeout(100) // Give the HMR handler time to settle

    expect(
      errors.some((e) => e.toString().includes('transport was disconnected')),
    ).toBe(false)
  })
})

describe('server.fs check', () => {
  it.override('config', {
    server: {
      fs: {
        allow: [resolve(import.meta.dirname, './fixtures/circular')],
      },
    },
  })

  it('it is not applied to the server module runner', async ({ runner }) => {
    const mod = await runner.import('/fixtures/basic.js')
    expect(mod.name).toBe('basic')
  })
})
