import path from 'node:path'
import { describe, expect, test } from 'vitest'
import { PartialEnvironment } from '../../baseEnvironment'
import { resolveConfig } from '../../config'
import {
  oxcPlugin,
  resolveNativeTransformPluginOptions,
  transformWithOxc,
} from '../../plugins/oxc'

describe('oxcPlugin', () => {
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
    const result = await transform.call(
      { environment },
      'const value: string = "hello"',
      '/project/App.vue?vue&type=script&setup=true&lang.tsx',
    )

    expect(result.code).toMatchInlineSnapshot(`
      "const value = "hello";
      "
    `)
  })

  test('matches ids with queries for jsxRefreshInclude and jsxRefreshExclude', async () => {
    const code = 'export function App() { return <div /> }'

    const runTransform = async (
      oxc: {
        jsxRefreshInclude?: string | RegExp
        jsxRefreshExclude?: string | RegExp
      },
      id: string,
    ) => {
      const config = await resolveConfig(
        {
          configFile: false,
          oxc: {
            jsx: {
              runtime: 'automatic',
              development: true,
              refresh: true,
            },
            ...oxc,
          },
        },
        'serve',
      )
      const plugin = oxcPlugin(config)
      const environment = new PartialEnvironment('client', config)
      const transform = plugin.transform as any
      return transform.call({ environment }, code, id)
    }

    // jsxRefreshInclude without query matches both plain and queried ids
    const includePlain = await runTransform(
      { jsxRefreshInclude: /App\.tsx$/ },
      '/project/App.tsx',
    )
    const includeWithQuery = await runTransform(
      { jsxRefreshInclude: /App\.tsx$/ },
      '/project/App.tsx?view',
    )
    const includeOther = await runTransform(
      { jsxRefreshInclude: /App\.tsx$/ },
      '/project/Other.tsx',
    )
    expect(includePlain.code).toContain('$RefreshReg$')
    expect(includeWithQuery.code).toContain('$RefreshReg$')
    expect(includeOther.code).not.toContain('$RefreshReg$')

    // jsxRefreshExclude without query excludes both plain and queried ids
    const excludePlain = await runTransform(
      { jsxRefreshExclude: '**/App.tsx' },
      '/project/App.tsx',
    )
    const excludeWithQuery = await runTransform(
      { jsxRefreshExclude: '**/App.tsx' },
      '/project/App.tsx?view',
    )
    const excludeOther = await runTransform(
      { jsxRefreshExclude: '**/App.tsx' },
      '/project/Other.tsx?view',
    )
    expect(excludePlain.code).not.toContain('$RefreshReg$')
    expect(excludeWithQuery.code).not.toContain('$RefreshReg$')
    expect(excludeOther.code).toContain('$RefreshReg$')

    // jsxRefreshInclude with an explicit query matches only that queried id
    const queryIncludePlain = await runTransform(
      { jsxRefreshInclude: /App\.tsx\?view$/ },
      '/project/App.tsx',
    )
    const queryIncludeMatch = await runTransform(
      { jsxRefreshInclude: /App\.tsx\?view$/ },
      '/project/App.tsx?view',
    )
    const queryIncludeOther = await runTransform(
      { jsxRefreshInclude: /App\.tsx\?view$/ },
      '/project/App.tsx?other',
    )
    expect(queryIncludePlain.code).not.toContain('$RefreshReg$')
    expect(queryIncludeMatch.code).toContain('$RefreshReg$')
    expect(queryIncludeOther.code).not.toContain('$RefreshReg$')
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

  test('transforms jsxRefreshInclude and jsxRefreshExclude to match ids with queries', async () => {
    const config = await resolveConfig(
      {
        configFile: false,
        oxc: {
          jsxRefreshInclude: /App\.tsx$/,
          jsxRefreshExclude: '**/App.tsx',
        },
        experimental: { bundledDev: true },
      },
      'serve',
    )
    const environment = new PartialEnvironment('client', config)
    const options = resolveNativeTransformPluginOptions(environment.config)
    expect(options.jsxRefreshInclude).toStrictEqual(/App\.tsx(?:\?.*)?$/)
    expect(options.jsxRefreshExclude).toBe('**/App.tsx{?*,}')

    const defaultConfig = await resolveConfig(
      {
        configFile: false,
        experimental: { bundledDev: true },
      },
      'serve',
    )
    const defaultEnv = new PartialEnvironment('client', defaultConfig)
    const defaultOptions = resolveNativeTransformPluginOptions(
      defaultEnv.config,
    )
    expect(defaultOptions.jsxRefreshInclude).toBeUndefined()
    expect(defaultOptions.jsxRefreshExclude).toBeUndefined()
  })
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
