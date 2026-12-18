import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, onTestFinished, test, vi } from 'vitest'
import { build } from '../build'
import type { EnvironmentOptions, InlineConfig } from '../config'
import { resolveSubpathImports } from '../plugins/resolve'
import { createServer } from '../server'
import { createServerModuleRunner } from '../ssr/runtime/serverModuleRunner'
import { normalizePath } from '../utils'

for (const id of ['#hash#blocked', '#hash?blocked']) {
  test(`does not fall back from explicitly blocked imports key ${id}`, () => {
    expect(() =>
      resolveSubpathImports(
        id,
        join(import.meta.dirname, 'fixtures/resolve-subpath-imports/index.js'),
        {
          conditions: [],
          externalConditions: [],
          isProduction: false,
          isRequire: false,
        },
      ),
    ).toThrow(`Missing "${id}" specifier`)
  })
}

describe('import and resolveId', () => {
  async function createTestServer() {
    const server = await createServer({
      configFile: false,
      root: import.meta.dirname,
      logLevel: 'error',
      // the scanner would otherwise crawl every HTML fixture under `__tests__`
      optimizeDeps: {
        noDiscovery: true,
        include: [],
      },
      server: {
        middlewareMode: true,
        ws: false,
      },
    })
    onTestFinished(() => server.close())
    const runner = createServerModuleRunner(server.environments.ssr, {
      hmr: {
        logger: false,
      },
      sourcemapInterceptor: false,
    })
    return { server, runner }
  }

  test('import first', async () => {
    const { server, runner } = await createTestServer()
    const mod = await runner.import(
      '/fixtures/test-dep-conditions-app/entry-with-module',
    )
    const resolved = await server.environments.ssr.pluginContainer.resolveId(
      '@vitejs/test-dep-conditions/with-module',
    )
    expect([mod.default, resolved?.id]).toStrictEqual([
      'dir/index.default.js',
      expect.stringContaining('dir/index.module.js'),
    ])
  })

  test('resolveId first', async () => {
    const { server, runner } = await createTestServer()
    const resolved = await server.environments.ssr.pluginContainer.resolveId(
      '@vitejs/test-dep-conditions/with-module',
    )
    const mod = await runner.import(
      '/fixtures/test-dep-conditions-app/entry-with-module',
    )
    expect([mod.default, resolved?.id]).toStrictEqual([
      'dir/index.default.js',
      expect.stringContaining('dir/index.module.js'),
    ])
  })
})

describe('file url', () => {
  const fileUrl = new URL('./fixtures/file-url/entry.js', import.meta.url)

  function getConfig(): InlineConfig {
    return {
      configFile: false,
      root: join(import.meta.dirname, 'fixtures/file-url'),
      logLevel: 'error',
      server: {
        middlewareMode: true,
      },
      plugins: [
        {
          name: 'virtual-file-url',
          resolveId(source) {
            if (source.startsWith('virtual:test-dep/')) {
              return '\0' + source
            }
          },
          load(id) {
            if (id === '\0virtual:test-dep/static') {
              return `
                import * as dep from ${JSON.stringify(fileUrl.href)};
                export default dep;
              `
            }
            if (id === '\0virtual:test-dep/static-postfix') {
              return `
                import * as dep from ${JSON.stringify(fileUrl.href + '?query=test')};
                export default dep;
              `
            }
            if (id === '\0virtual:test-dep/non-static') {
              return `
                const dep = await import(/* @vite-ignore */ String(${JSON.stringify(fileUrl.href)}));
                export default dep;
              `
            }
            if (id === '\0virtual:test-dep/non-static-postfix') {
              return `
                const dep = await import(/* @vite-ignore */ String(${JSON.stringify(fileUrl.href + '?query=test')}));
                export default dep;
              `
            }
          },
        },
      ],
    }
  }

  test('dev', async () => {
    const server = await createServer(getConfig())
    onTestFinished(() => server.close())

    const runner = createServerModuleRunner(server.environments.ssr, {
      hmr: {
        logger: false,
      },
      sourcemapInterceptor: false,
    })

    const mod = await runner.import('/entry.js')
    expect(mod.default).toBe('ok')

    const mod2 = await runner.import(fileUrl.href)
    expect(mod2).toBe(mod)

    const mod3 = await runner.import('virtual:test-dep/static')
    expect(mod3.default).toBe(mod)

    const mod4 = await runner.import('virtual:test-dep/non-static')
    expect(mod4.default).toBe(mod)

    const mod5 = await runner.import(fileUrl.href + '?query=test')
    expect(mod5).toStrictEqual(mod)
    expect(mod5).not.toBe(mod)

    const mod6 = await runner.import('virtual:test-dep/static-postfix')
    expect(mod6.default).toStrictEqual(mod)
    expect(mod6.default).not.toBe(mod)
    expect(mod6.default).toBe(mod5)

    const mod7 = await runner.import('virtual:test-dep/non-static-postfix')
    expect(mod7.default).toStrictEqual(mod)
    expect(mod7.default).not.toBe(mod)
    expect(mod7.default).toBe(mod5)
  })

  describe('environment builtins', () => {
    function getConfig(
      targetEnv: 'client' | 'ssr' | string,
      builtins: NonNullable<EnvironmentOptions['resolve']>['builtins'],
    ): InlineConfig {
      return {
        configFile: false,
        root: join(import.meta.dirname, 'fixtures/file-url'),
        logLevel: 'error',
        server: {
          middlewareMode: true,
        },
        environments: {
          [targetEnv]: {
            resolve: {
              builtins,
            },
          },
        },
      }
    }

    async function run({
      builtins,
      targetEnv = 'custom',
      testEnv = 'custom',
      idToResolve,
    }: {
      builtins?: NonNullable<EnvironmentOptions['resolve']>['builtins']
      targetEnv?: 'client' | 'ssr' | string
      testEnv?: 'client' | 'ssr' | string
      idToResolve: string
    }) {
      const server = await createServer(getConfig(targetEnv, builtins))
      vi.spyOn(server.config.logger, 'warn').mockImplementationOnce(
        (message) => {
          throw new Error(message)
        },
      )
      onTestFinished(() => server.close())

      return server.environments[testEnv]?.pluginContainer.resolveId(
        idToResolve,
      )
    }

    test('declared builtin string', async () => {
      const resolved = await run({
        builtins: ['my-env:custom-builtin'],
        idToResolve: 'my-env:custom-builtin',
      })
      expect(resolved?.external).toBe(true)
    })

    test('declared builtin regexp', async () => {
      const resolved = await run({
        builtins: [/^my-env:\w/],
        idToResolve: 'my-env:custom-builtin',
      })
      expect(resolved?.external).toBe(true)
    })

    test('non declared builtin', async () => {
      const resolved = await run({
        builtins: [/* empty */],
        idToResolve: 'my-env:custom-builtin',
      })
      expect(resolved).toBeNull()
    })

    test('non declared node builtin', async () => {
      await expect(
        run({
          builtins: [/* empty */],
          idToResolve: 'node:fs',
        }),
      ).rejects.toThrowError(
        /warning: Automatically externalized node built-in module "node:fs"/,
      )
    })

    test('default to node-like builtins', async () => {
      const resolved = await run({
        idToResolve: 'node:fs',
      })
      expect(resolved?.external).toBe(true)
    })

    test('default to node-like builtins for ssr environment', async () => {
      const resolved = await run({
        idToResolve: 'node:fs',
        testEnv: 'ssr',
      })
      expect(resolved?.external).toBe(true)
    })

    test('no default to node-like builtins for client environment', async () => {
      const resolved = await run({
        idToResolve: 'node:fs',
        testEnv: 'client',
      })
      expect(resolved?.id).toBe('__vite-browser-external:node:fs')
    })

    test('no builtins overriding for client environment', async () => {
      const resolved = await run({
        idToResolve: 'node:fs',
        testEnv: 'client',
        targetEnv: 'client',
      })
      expect(resolved?.id).toBe('__vite-browser-external:node:fs')
    })

    test('declared node builtin', async () => {
      const resolved = await run({
        builtins: [/^node:/],
        idToResolve: 'node:fs',
      })
      expect(resolved?.external).toBe(true)
    })

    test('declared builtin string in different environment', async () => {
      const resolved = await run({
        builtins: ['my-env:custom-builtin'],
        idToResolve: 'my-env:custom-builtin',
        targetEnv: 'custom',
        testEnv: 'ssr',
      })
      expect(resolved).toBeNull()
    })
  })

  test('build', async () => {
    await build({
      ...getConfig(),
      build: {
        ssr: true,
        outDir: 'dist/basic',
        rolldownOptions: {
          input: { index: fileUrl.href },
        },
      },
    })
    const mod1 = await import(
      join(import.meta.dirname, 'fixtures/file-url/dist/basic/index.js')
    )
    expect(mod1.default).toBe('ok')

    await build({
      ...getConfig(),
      build: {
        ssr: true,
        outDir: 'dist/virtual',
        rolldownOptions: {
          input: { index: 'virtual:test-dep/static' },
        },
      },
    })
    const mod2 = await import(
      join(import.meta.dirname, 'fixtures/file-url/dist/virtual/index.js')
    )
    expect(mod2.default.default).toBe('ok')
  })
})

describe('alias replacement with $ patterns', () => {
  const fixtureDir = join(import.meta.dirname, 'fixtures/alias-special-pattern')

  async function resolveWithAlias(
    alias: NonNullable<InlineConfig['resolve']>['alias'],
    id: string,
  ) {
    const server = await createServer({
      configFile: false,
      root: import.meta.dirname,
      logLevel: 'error',
      resolve: { alias },
      // the scanner would otherwise crawl every HTML fixture under `__tests__`
      optimizeDeps: {
        noDiscovery: true,
        include: [],
      },
      server: {
        middlewareMode: true,
        ws: false,
      },
    })
    onTestFinished(() => server.close())
    // The SSR dev plugin container exercises @rollup/plugin-alias, which we want to test here.
    // Builds use Rolldown's native alias plugin for aliases.
    return server.environments.ssr.pluginContainer.resolveId(id)
  }

  test('$$ in string replacement is inserted literally', async () => {
    const resolved = await resolveWithAlias(
      { '@dollar-double': join(fixtureDir, '$$') },
      '@dollar-double',
    )
    expect(resolved?.id).toBe(normalizePath(join(fixtureDir, '$$/index.js')))
  })

  test('$& in string replacement is inserted literally', async () => {
    const resolved = await resolveWithAlias(
      { '@dollar-ampersand': join(fixtureDir, '$&') },
      '@dollar-ampersand',
    )
    expect(resolved?.id).toBe(normalizePath(join(fixtureDir, '$&/index.js')))
  })

  test('capture groups in regex replacement still work', async () => {
    const resolved = await resolveWithAlias(
      [
        {
          find: /^@regex-capture\/(.*)$/,
          replacement: join(fixtureDir, 'regex-target') + '/$1',
        },
      ],
      '@regex-capture/file',
    )
    expect(resolved?.id).toBe(
      normalizePath(join(fixtureDir, 'regex-target/file.js')),
    )
  })
})

describe('resolve.tsconfigPaths precedence over package.json imports (#24426)', () => {
  function createFixture() {
    const dir = realpathSync(
      mkdtempSync(join(tmpdir(), 'vite-tsconfig-paths-imports-')),
    )
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }))

    mkdirSync(join(dir, 'src'), { recursive: true })
    mkdirSync(join(dir, 'override'), { recursive: true })
    mkdirSync(join(dir, 'shared'), { recursive: true })

    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({
        name: 'tsconfig-paths-imports-repro',
        type: 'module',
        imports: {
          '#x/*': './shared/*',
          '#virt': 'virtual:subpath-target',
          '#aliased': '@subpath-alias/target.js',
          '#cond': {
            browser: './shared/browser.js',
            node: './shared/node.js',
            default: './shared/default.js',
          },
        },
      }),
    )
    writeFileSync(
      join(dir, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          module: 'nodenext',
          allowImportingTsExtensions: true,
          noEmit: true,
          paths: {
            '#x/*': ['./override/*', './shared/*'],
          },
        },
        include: ['src/**/*.ts', 'src/**/*.css'],
      }),
    )

    writeFileSync(join(dir, 'override/a.ts'), 'export default "override-a"\n')
    writeFileSync(join(dir, 'override/c.ts'), 'export default "override-c"\n')
    writeFileSync(join(dir, 'shared/a.ts'), 'export default "shared-a"\n')
    writeFileSync(join(dir, 'shared/b.ts'), 'export default "shared-b"\n')
    writeFileSync(
      join(dir, 'shared/target.js'),
      'export default "aliased-target"\n',
    )
    writeFileSync(join(dir, 'shared/browser.js'), 'export default "browser"\n')
    writeFileSync(join(dir, 'shared/node.js'), 'export default "node"\n')
    writeFileSync(join(dir, 'shared/default.js'), 'export default "default"\n')
    writeFileSync(join(dir, 'override/a.svg'), '<svg id="override-a"/>')
    writeFileSync(join(dir, 'override/c.svg'), '<svg id="override-c"/>')
    writeFileSync(join(dir, 'shared/a.svg'), '<svg id="shared-a"/>')
    writeFileSync(join(dir, 'shared/b.svg'), '<svg id="shared-b"/>')

    writeFileSync(
      join(dir, 'src/main.ts'),
      `import a from '#x/a.ts'
import b from '#x/b.ts'
import c from '#x/c.ts'
import virt from '#virt'
import aliased from '#aliased'
import './style.css'
console.log(a, b, c, virt, aliased)
`,
    )
    writeFileSync(
      join(dir, 'src/style.css'),
      `.a { background: url(#x/a.svg); }
.b { background: url(#x/b.svg); }
.c { background: url(#x/c.svg); }
`,
    )

    return dir
  }

  test('resolves tsconfig paths before package.json imports in dev client and SSR', async () => {
    const dir = createFixture()
    const server = await createServer({
      root: dir,
      configFile: false,
      logLevel: 'error',
      resolve: {
        tsconfigPaths: true,
        alias: { '@subpath-alias': join(dir, 'shared') },
      },
      optimizeDeps: {
        noDiscovery: true,
        include: [],
      },
      plugins: [
        {
          name: 'test-virtual-subpath',
          resolveId(id) {
            if (id === 'virtual:subpath-target') {
              return '\0virtual:subpath-target'
            }
          },
          load(id) {
            if (id === '\0virtual:subpath-target') {
              return 'export default "virtual"'
            }
          },
        },
      ],
      server: {
        middlewareMode: true,
        ws: false,
      },
    })
    onTestFinished(() => server.close())

    const importer = join(dir, 'src/main.ts')
    const expectResolved = async (
      env: 'client' | 'ssr',
      specifier: string,
      expected: string,
    ) => {
      const resolved = await server.environments[env].pluginContainer.resolveId(
        specifier,
        importer,
      )
      expect(resolved?.id).toBe(expected)
    }

    for (const env of ['client', 'ssr'] as const) {
      await expectResolved(
        env,
        '#x/a.ts',
        normalizePath(join(dir, 'override/a.ts')),
      )
      await expectResolved(
        env,
        '#x/b.ts',
        normalizePath(join(dir, 'shared/b.ts')),
      )
      await expectResolved(
        env,
        '#x/c.ts',
        normalizePath(join(dir, 'override/c.ts')),
      )
      await expectResolved(env, '#virt', '\0virtual:subpath-target')
      await expectResolved(
        env,
        '#aliased',
        normalizePath(join(dir, 'shared/target.js')),
      )
    }
    await expectResolved(
      'client',
      '#cond',
      normalizePath(join(dir, 'shared/browser.js')),
    )
    await expectResolved(
      'ssr',
      '#cond',
      normalizePath(join(dir, 'shared/node.js')),
    )

    const cssResult = await server.transformRequest('/src/style.css')
    expect(cssResult?.code).toContain('override-a')
    expect(cssResult?.code).toContain('shared-b')
    expect(cssResult?.code).toContain('override-c')
    expect(cssResult?.code).not.toContain('shared-a')
    expect(cssResult?.code).not.toContain('url(#x/')
  })

  test('resolves tsconfig paths before package.json imports in JS and CSS builds', async () => {
    const dir = createFixture()
    const output = await build({
      root: dir,
      configFile: false,
      logLevel: 'silent',
      resolve: {
        tsconfigPaths: true,
        alias: { '@subpath-alias': join(dir, 'shared') },
      },
      plugins: [
        {
          name: 'test-virtual-subpath',
          resolveId(id) {
            if (id === 'virtual:subpath-target') {
              return '\0virtual:subpath-target'
            }
          },
          load(id) {
            if (id === '\0virtual:subpath-target') {
              return 'export default "virtual"'
            }
          },
        },
      ],
      build: {
        write: false,
        minify: false,
        assetsInlineLimit: 0,
        rolldownOptions: {
          input: join(dir, 'src/main.ts'),
        },
      },
    })

    const bundle = Array.isArray(output) ? output[0] : output
    if (!('output' in bundle)) {
      throw new Error('Expected RolldownOutput')
    }
    const jsChunk = bundle.output.find((item) => item.type === 'chunk')
    const cssAsset = bundle.output.find(
      (item) => item.type === 'asset' && item.fileName.endsWith('.css'),
    )
    const svgAssets = bundle.output.filter(
      (item) => item.type === 'asset' && item.fileName.endsWith('.svg'),
    )

    expect(jsChunk?.code).toContain('override-a')
    expect(jsChunk?.code).toContain('shared-b')
    expect(jsChunk?.code).toContain('override-c')
    expect(jsChunk?.code).toContain('virtual')
    expect(jsChunk?.code).toContain('aliased-target')
    expect(jsChunk?.code).not.toContain('shared-a')

    const cssSource =
      cssAsset && cssAsset.type === 'asset' ? String(cssAsset.source) : ''
    expect(cssSource).not.toContain('url(#x/')

    const svgContents = svgAssets.map((a) =>
      a.type === 'asset' ? String(a.source) : '',
    )
    expect(svgContents).toContain('<svg id="override-a"/>')
    expect(svgContents).toContain('<svg id="shared-b"/>')
    expect(svgContents).toContain('<svg id="override-c"/>')
    expect(svgContents).not.toContain('<svg id="shared-a"/>')
  })
})
