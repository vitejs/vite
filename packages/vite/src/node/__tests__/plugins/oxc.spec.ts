import path from 'node:path'
import { describe, expect, test, vi } from 'vitest'
import { PartialEnvironment } from '../../baseEnvironment'
import { resolveConfig } from '../../config'
import { reloadOnTsconfigChange } from '../../plugins/esbuild'
import {
  oxcPlugin,
  resolveNativeTransformPluginOptions,
  transformWithOxc,
} from '../../plugins/oxc'
import type { ViteDevServer } from '../../server'
import { normalizePath } from '../../utils'

describe('oxcPlugin', () => {
  test('lowers standard decorators and auto-accessors by default', async () => {
    const config = await resolveConfig({ configFile: false }, 'serve')
    const plugin = oxcPlugin(config)
    const environment = new PartialEnvironment('client', config)
    const transform = plugin.transform as any
    const id = path.resolve(
      import.meta.dirname,
      './fixtures/oxc-tsconfigs/empty/bar.ts',
    )
    const result = await transform.call(
      { environment },
      `
        function decorate() {}
        export class Example {
          @decorate method() {}
          accessor value = 1
        }
      `,
      id,
      { rawId: id, attributes: {} },
    )

    expect(result.code).not.toContain('@decorate')
    expect(result.code).not.toContain('accessor value')
  })

  test('uses legacy decorators when tsconfig enables experimentalDecorators', async () => {
    const config = await resolveConfig({ configFile: false }, 'serve')
    const plugin = oxcPlugin(config)
    const environment = new PartialEnvironment('client', config)
    const transform = plugin.transform as any
    const id = path.resolve(
      import.meta.dirname,
      './fixtures/oxc-tsconfigs/decorator-metadata/bar.ts',
    )
    const result = await transform.call(
      { environment },
      `
        function decorate() {}
        export class Example {
          method(@decorate value: string) { return value }
        }
      `,
      id,
      { rawId: id, attributes: {} },
    )

    expect(result.code).toContain('_decorateParam(0, decorate)')
  })

  test('preserves the language of modules with extensions in queries', async () => {
    const config = await resolveConfig(
      {
        configFile: false,
        oxc: { jsxRefreshInclude: /\.tsx$/ },
      },
      'serve',
    )
    const plugin = oxcPlugin(config)
    const environment = new PartialEnvironment('client', config)
    const transform = plugin.transform as any
    const id = '/project/App.vue?vue&type=script&setup=true&lang.tsx'
    const result = await transform.call(
      { environment },
      'const value: string = "hello"',
      id,
      { rawId: id, attributes: {}, moduleType: 'tsx' },
    )

    expect(result.code).toMatchInlineSnapshot(`
      "const value = "hello";
      "
    `)
  })

  test('imports dev helpers for files without import or export', async () => {
    const config = await resolveConfig(
      { configFile: false, oxc: { target: 'es2021' } },
      'serve',
    )
    const plugin = oxcPlugin(config)
    const environment = {
      mode: 'dev',
      config: config.environments.client,
    }
    const transform = plugin.transform as any
    const id = '/project/counter.ts'
    const result = await transform.call(
      { environment },
      'class Counter { #value = 1 }',
      id,
      { rawId: id, attributes: {} },
    )

    expect(result.code).toMatch(
      /^import .* from "@oxc-project\/runtime\/helpers\//m,
    )
  })
})

describe('resolveNativeTransformPluginOptions', () => {
  for (const { command, sourcemap, expected } of [
    { command: 'build', sourcemap: false, expected: false },
    { command: 'build', sourcemap: true, expected: true },
    { command: 'build', sourcemap: 'hidden', expected: true },
    { command: 'serve', sourcemap: false, expected: true },
  ] as const) {
    test(`native plugin gets sourcemap ${expected} for ${command} with build.sourcemap ${sourcemap}`, async () => {
      const config = await resolveConfig(
        {
          configFile: false,
          build: { sourcemap },
          experimental: { bundledDev: true },
        },
        command,
      )
      const environment = new PartialEnvironment('client', config)
      const options = resolveNativeTransformPluginOptions(environment.config)
      expect(options.transformOptions?.sourcemap).toBe(expected)
    })
  }
})

describe('transformWithOxc', () => {
  test('correctly overrides TS configuration and applies automatic transform', async () => {
    const jsxImportSource = 'bar'
    const result = await transformWithOxc(
      'const foo = () => <></>',
      path.resolve(
        import.meta.dirname,
        './fixtures/oxc-tsconfigs/jsx-preserve/baz.jsx',
      ),
      {
        jsx: {
          runtime: 'automatic',
          importSource: jsxImportSource,
        },
      },
    )
    expect(result?.code).toContain(`${jsxImportSource}/jsx-runtime`)
    expect(result?.code).toContain('/* @__PURE__ */')
  })

  test('correctly overrides TS configuration and preserves code', async () => {
    const foo = 'const foo = () => <></>'
    const result = await transformWithOxc(
      foo,
      path.resolve(
        import.meta.dirname,
        './fixtures/oxc-tsconfigs/jsx-react-jsx/baz.jsx',
      ),
      {
        jsx: 'preserve',
      },
    )
    expect(result?.code).toContain(foo)
  })

  test('correctly overrides TS configuration and transforms code', async () => {
    const jsxFactory = 'h',
      jsxFragment = 'bar'
    const result = await transformWithOxc(
      'const foo = () => <></>',
      path.resolve(
        import.meta.dirname,
        './fixtures/oxc-tsconfigs/jsx-complex-options/baz.jsx',
      ),
      {
        jsx: {
          runtime: 'classic',
          pragma: jsxFactory,
          pragmaFrag: jsxFragment,
        },
      },
    )
    expect(result?.code).toContain(
      `/* @__PURE__ */ ${jsxFactory}(${jsxFragment}, null)`,
    )
  })

  describe('useDefineForClassFields', async () => {
    const transformClassCode = async (target: string, tsconfigDir: string) => {
      const result = await transformWithOxc(
        `
          class foo {
            bar = 'bar'
          }
        `,
        path.resolve(import.meta.dirname, tsconfigDir, './bar.ts'),
        { target },
      )
      return result?.code
    }

    const [
      defineForClassFieldsTrueTransformedCode,
      defineForClassFieldsTrueLowerTransformedCode,
      defineForClassFieldsFalseTransformedCode,
    ] = await Promise.all([
      transformClassCode('esnext', './fixtures/oxc-tsconfigs/use-define-true'),
      transformClassCode('es2021', './fixtures/oxc-tsconfigs/use-define-true'),
      transformClassCode('esnext', './fixtures/oxc-tsconfigs/use-define-false'),
    ])

    test('target: esnext and tsconfig.target: esnext => true', async () => {
      const actual = await transformClassCode(
        'esnext',
        './fixtures/oxc-tsconfigs/target-esnext',
      )
      expect(actual).toBe(defineForClassFieldsTrueTransformedCode)
    })

    test('target: es2021 and tsconfig.target: esnext => true', async () => {
      const actual = await transformClassCode(
        'es2021',
        './fixtures/oxc-tsconfigs/target-esnext',
      )
      expect(actual).toBe(defineForClassFieldsTrueLowerTransformedCode)
    })

    test('target: es2021 and tsconfig.target: es2021 => false', async () => {
      const actual = await transformClassCode(
        'es2021',
        './fixtures/oxc-tsconfigs/target-es2021',
      )
      expect(actual).toBe(defineForClassFieldsFalseTransformedCode)
    })

    test('target: esnext and tsconfig.target: es2021 => false', async () => {
      const actual = await transformClassCode(
        'esnext',
        './fixtures/oxc-tsconfigs/target-es2021',
      )
      expect(actual).toBe(defineForClassFieldsFalseTransformedCode)
    })

    test('target: es2022 and tsconfig.target: es2022 => true', async () => {
      const actual = await transformClassCode(
        'es2022',
        './fixtures/oxc-tsconfigs/target-es2022',
      )
      expect(actual).toBe(defineForClassFieldsTrueTransformedCode)
    })

    test('target: es2022 and tsconfig.target: undefined => false', async () => {
      const actual = await transformClassCode(
        'es2022',
        './fixtures/oxc-tsconfigs/empty',
      )
      expect(actual).toBe(defineForClassFieldsFalseTransformedCode)
    })
  })

  test('supports emitDecoratorMetadata: true', async () => {
    const result = await transformWithOxc(
      `
          function LogMethod(target: any, propertyKey: string | symbol, descriptor: PropertyDescriptor) {
            console.log(target, propertyKey, descriptor);
          }

          class Demo {
            @LogMethod
            public foo(bar: number) {}
          }

          const demo = new Demo();
        `,
      path.resolve(
        import.meta.dirname,
        './fixtures/oxc-tsconfigs/decorator-metadata/bar.ts',
      ),
    )
    expect(result?.code).toContain('_decorateMetadata("design:type"')
  })

  test('uses the configured tsconfig instead of automatic discovery', async () => {
    const code = `
      class Foo {
        bar = 'bar'
      }
    `
    const fixtures = path.resolve(
      import.meta.dirname,
      './fixtures/oxc-tsconfigs',
    )
    const explicitTsconfig = path.resolve(
      fixtures,
      'use-define-false/tsconfig.json',
    )
    const config = await resolveConfig(
      { root: fixtures, tsconfig: explicitTsconfig, configFile: false },
      'serve',
    )
    const expected = await transformWithOxc(
      code,
      path.resolve(fixtures, 'use-define-false/bar.ts'),
      { target: 'esnext' },
    )
    const actual = await transformWithOxc(
      code,
      path.resolve(fixtures, 'use-define-true/bar.ts'),
      { target: 'esnext' },
      undefined,
      config,
    )
    expect(actual.code).toBe(expected.code)
  })
})

describe('reloadOnTsconfigChange', () => {
  const fixtures = path.resolve(
    import.meta.dirname,
    './fixtures/oxc-tsconfigs/configured-name',
  )

  async function createServer() {
    const config = await resolveConfig(
      { root: fixtures, tsconfig: 'tsconfig.app.json', configFile: false },
      'serve',
    )
    const environment = {
      moduleGraph: { invalidateAll: vi.fn() },
      hot: { send: vi.fn() },
    }
    const server = {
      config,
      environments: { client: environment },
    } as unknown as ViteDevServer
    return { config, environment, server }
  }

  test('reloads when the configured tsconfig changes', async () => {
    const { config, environment, server } = await createServer()
    reloadOnTsconfigChange(server, normalizePath(config.tsconfig!))
    expect(environment.moduleGraph.invalidateAll).toHaveBeenCalledOnce()
    expect(environment.hot.send).toHaveBeenCalledWith({
      type: 'full-reload',
      path: '*',
    })
  })

  test('does not reload for other json files', async () => {
    const { environment, server } = await createServer()
    reloadOnTsconfigChange(
      server,
      normalizePath(path.resolve(fixtures, 'package.json')),
    )
    expect(environment.hot.send).not.toHaveBeenCalled()
  })
})
