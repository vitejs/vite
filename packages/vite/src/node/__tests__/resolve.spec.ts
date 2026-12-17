import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { OutputAsset, RolldownOutput } from 'rolldown'
import { describe, expect, onTestFinished, test, vi } from 'vitest'
import { build } from '../build'
import type { EnvironmentOptions, InlineConfig } from '../config'
import { createIdResolver } from '../idResolver'
import { getAliasPatternMatcher } from '../plugins/preAlias'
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

  test('$& in a string alias with a query is inserted literally', async () => {
    const resolved = await resolveWithAlias(
      { '@dollar-ampersand': join(fixtureDir, '$&/index.js') },
      '@dollar-ampersand?raw',
    )
    expect(resolved?.id).toBe(
      normalizePath(join(fixtureDir, '$&/index.js')) + '?raw',
    )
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

describe('string alias with a query', () => {
  const root = join(import.meta.dirname, 'fixtures/alias-query')
  const config: InlineConfig = {
    root,
    configFile: false,
    logLevel: 'error',
    resolve: {
      alias: {
        'pkg/css/sub': join(root, 'sub.css'),
        'pkg/css': join(root, 'all.css'),
        'asset.css': join(root, 'sub.css'),
      },
    },
  }

  test('dev and internal resolvers match the exact alias before its prefix', async () => {
    const server = await createServer({
      ...config,
      optimizeDeps: { noDiscovery: true, include: [] },
      server: { middlewareMode: true, ws: false },
    })
    onTestFinished(() => server.close())

    const environment = server.environments.client
    const resolve = createIdResolver(server.config)
    for (const query of ['', '?url', '?raw&other=true']) {
      const id = `pkg/css/sub${query}`
      const expected = normalizePath(join(root, 'sub.css')) + query
      expect((await environment.pluginContainer.resolveId(id))?.id).toBe(
        expected,
      )
      expect(await resolve(environment, id)).toBe(expected)
      expect(await resolve(environment, id, undefined, true)).toBe(expected)
    }

    const matchAlias = getAliasPatternMatcher(server.config.resolve.alias)
    expect(matchAlias('asset.css?url')).toBe(true)
    expect(matchAlias('asset-css?url')).toBe(false)
    expect(matchAlias('asset.cssx?url')).toBe(false)
    expect(await resolve(environment, 'asset.css?url', undefined, true)).toBe(
      normalizePath(join(root, 'sub.css')) + '?url',
    )
    expect(
      await resolve(environment, 'asset-css?url', undefined, true),
    ).toBeUndefined()
    expect(
      await resolve(environment, 'asset.cssx?url', undefined, true),
    ).toBeUndefined()
  })

  test('raw imports of aliased dependencies are not optimized', async () => {
    const dependency = fileURLToPath(import.meta.resolve('picocolors'))
    const server = await createServer({
      ...config,
      resolve: { alias: { 'color-source': dependency } },
      optimizeDeps: { entries: [] },
      server: { middlewareMode: true, ws: false },
    })
    onTestFinished(() => server.close())

    const environment = server.environments.client
    const resolved = await environment.pluginContainer.resolveId(
      'color-source?raw',
      join(root, 'entry.js'),
    )
    expect(resolved?.id).toMatch(/\/picocolors(?:\.browser)?\.js\?raw(?:&|$)/)
    expect(environment.depsOptimizer).toBeDefined()
    expect(
      environment.depsOptimizer?.metadata.discovered['color-source?raw'],
    ).toBeUndefined()
  })

  test('build resolves the asset through the exact alias', async () => {
    const result = (await build({
      ...config,
      build: {
        write: false,
        assetsInlineLimit: 0,
        rolldownOptions: { input: join(root, 'entry.js') },
      },
    })) as RolldownOutput

    const assets = result.output.filter(
      (o): o is OutputAsset => o.type === 'asset',
    )
    expect(assets).toHaveLength(1)
    expect(assets[0].names).toContain('sub.css')
  })
})
