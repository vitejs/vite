import path from 'node:path'
import { describe, expect, test, vi } from 'vitest'
import { PartialEnvironment } from '../../baseEnvironment'
import { resolveConfig } from '../../config'
import {
  oxcPlugin,
  resolveNativeTransformPluginOptions,
  transformWithOxc,
} from '../../plugins/oxc'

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

  test('transforms non-js/ts extensions when moduleType is jsx', async () => {
    const config = await resolveConfig(
      {
        configFile: false,
        oxc: {
          jsx: { runtime: 'classic', pragma: 'h' },
          jsxInject: 'import { h } from "my-jsx"',
        },
      },
      'serve',
    )
    const plugin = oxcPlugin(config)
    const environment = new PartialEnvironment('client', config)
    const transform = plugin.transform as any
    const id = '/project/doc.md'
    const result = await transform.call(
      { environment, warn: vi.fn() },
      'export default () => <div>hello</div>',
      id,
      { rawId: id, attributes: {}, moduleType: 'jsx' },
    )

    expect(result.code).toContain('import { h } from "my-jsx";')
    expect(result.code).toMatch(/h\("div",[\s\S]*?"hello"\)/)
    expect(result.moduleType).toBe('js')
  })

  test('preserves moduleType jsx when jsx is set to preserve', async () => {
    const config = await resolveConfig(
      {
        configFile: false,
        oxc: { jsx: 'preserve' },
      },
      'serve',
    )
    const plugin = oxcPlugin(config)
    const environment = new PartialEnvironment('client', config)
    const transform = plugin.transform as any
    const id = '/project/doc.md'
    const result = await transform.call(
      { environment, warn: vi.fn() },
      'export default () => <div>hello</div>',
      id,
      { rawId: id, attributes: {}, moduleType: 'jsx' },
    )

    expect(result.code).toContain('<div>hello</div>')
    expect(result.moduleType).toBe('jsx')
  })

  test('transforms virtual and .js modules when moduleType is ts/tsx/jsx', async () => {
    const config = await resolveConfig({ configFile: false }, 'serve')
    const plugin = oxcPlugin(config)
    const environment = new PartialEnvironment('client', config)
    const transform = plugin.transform as any

    const virtualResult = await transform.call(
      { environment, warn: vi.fn() },
      'export const x: number = 1',
      '\0virtual:comp',
      { rawId: '\0virtual:comp', attributes: {}, moduleType: 'ts' },
    )
    expect(virtualResult.code).toContain('export const x = 1;')
    expect(virtualResult.moduleType).toBe('js')

    const jsAsJsx = await transform.call(
      { environment, warn: vi.fn() },
      'export default () => <span>ok</span>',
      '/project/component.js',
      { rawId: '/project/component.js', attributes: {}, moduleType: 'jsx' },
    )
    expect(jsAsJsx.code).toContain('jsx-dev-runtime')
    expect(jsAsJsx.moduleType).toBe('js')
  })

  test('respects explicit oxc.exclude even when moduleType is jsx', async () => {
    const config = await resolveConfig(
      { configFile: false, oxc: { exclude: /\.md$/ } },
      'serve',
    )
    const plugin = oxcPlugin(config)
    const environment = new PartialEnvironment('client', config)
    const transform = plugin.transform as any
    const result = await transform.call(
      { environment, warn: vi.fn() },
      'export default () => <div>hello</div>',
      '/project/doc.md',
      { rawId: '/project/doc.md', attributes: {}, moduleType: 'jsx' },
    )

    expect(result).toBeUndefined()
  })

  test('respects explicit oxc.include for untouched .ts while transforming .md with moduleType jsx', async () => {
    const config = await resolveConfig(
      { configFile: false, oxc: { include: /only\.ts$/ } },
      'serve',
    )
    const plugin = oxcPlugin(config)
    const environment = new PartialEnvironment('client', config)
    const transform = plugin.transform as any

    const skippedTs = await transform.call(
      { environment, warn: vi.fn() },
      'export const x: number = 1',
      '/project/other.ts',
      { rawId: '/project/other.ts', attributes: {}, moduleType: 'ts' },
    )
    expect(skippedTs).toBeUndefined()

    const transformedMd = await transform.call(
      { environment, warn: vi.fn() },
      'export default () => <div>hello</div>',
      '/project/doc.md',
      { rawId: '/project/doc.md', attributes: {}, moduleType: 'jsx' },
    )
    expect(transformedMd.code).toContain('jsx-dev-runtime')
    expect(transformedMd.moduleType).toBe('js')
  })

  test('skips .ts/.tsx when moduleType is overridden to js or non-js', async () => {
    const config = await resolveConfig({ configFile: false }, 'serve')
    const plugin = oxcPlugin(config)
    const environment = new PartialEnvironment('client', config)
    const transform = plugin.transform as any

    for (const moduleType of ['js', 'json', 'css', 'text', 'empty']) {
      const result = await transform.call(
        { environment, warn: vi.fn() },
        'export const x = 1',
        '/project/foo.ts',
        { rawId: '/project/foo.ts', attributes: {}, moduleType },
      )
      expect(result).toBeUndefined()
    }
  })

  test('transforms .ts overridden to js when jsxRefreshInclude matches', async () => {
    const config = await resolveConfig(
      {
        configFile: false,
        oxc: {
          jsx: { refresh: true },
          jsxRefreshInclude: /\.ts$/,
        },
      },
      'serve',
    )
    const plugin = oxcPlugin(config)
    const environment = new PartialEnvironment('client', config)
    const transform = plugin.transform as any

    const result = await transform.call(
      { environment, warn: vi.fn() },
      'import { jsx } from "react/jsx-runtime"; export function App() { return jsx("div", {}); }',
      '/project/App.ts',
      { rawId: '/project/App.ts', attributes: {}, moduleType: 'js' },
    )
    expect(result.code).toContain('App')
    expect(result.moduleType).toBe('js')
  })

  test('enables jsx refresh on non-.jsx files with moduleType jsx', async () => {
    const config = await resolveConfig(
      {
        configFile: false,
        oxc: {
          jsx: { runtime: 'automatic', refresh: true },
        },
      },
      'serve',
    )
    const plugin = oxcPlugin(config)
    const environment = new PartialEnvironment('client', config)
    const transform = plugin.transform as any
    const result = await transform.call(
      { environment, warn: vi.fn() },
      'export function Doc() { return <div>hello</div> }',
      '/project/doc.md',
      { rawId: '/project/doc.md', attributes: {}, moduleType: 'jsx' },
    )

    expect(result.code).toContain('$RefreshReg$')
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
