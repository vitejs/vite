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
import { resolveConfig } from '../config'
import { createIdResolver } from '../idResolver'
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

describe('alias with query and hash postfixes', () => {
  const fixtureDir = join(import.meta.dirname, 'fixtures/alias-special-pattern')

  function createPostfixFixture() {
    const dir = realpathSync.native(
      mkdtempSync(join(tmpdir(), 'vite-alias-postfix-')),
    )
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
    mkdirSync(join(dir, 'css'), { recursive: true })
    writeFileSync(join(dir, 'css/sub.css'), 'body{color:red}\n')
    writeFileSync(join(dir, 'css/all.css'), 'body{color:blue}\n')
    writeFileSync(
      join(dir, 'index.html'),
      '<script type="module" src="/entry.js"></script>\n',
    )
    writeFileSync(
      join(dir, 'entry.js'),
      'import u from "pkg/css/sub?url"; console.log(u);\n',
    )
    return dir
  }

  test('build resolves exact subpath alias with ?url before shorter parent prefix', async () => {
    const dir = createPostfixFixture()
    const output = await build({
      root: dir,
      logLevel: 'silent',
      build: {
        write: false,
      },
      resolve: {
        alias: {
          'pkg/css/sub': join(dir, 'css/sub.css'),
          'pkg/css': join(dir, 'css/all.css'),
        },
      },
    })
    const outputs = Array.isArray(output) ? output : [output]
    const jsChunk = outputs
      .flatMap((item) => ('output' in item ? item.output : []))
      .find((chunk) => chunk.type === 'chunk')
    expect(jsChunk?.type).toBe('chunk')
  })

  test('dev, ssr, and idResolver match exact alias with ?query and #hash', async () => {
    const dir = createPostfixFixture()
    const alias = {
      'pkg/css/sub': join(dir, 'css/sub.css'),
      'pkg/css': join(dir, 'css/all.css'),
      'pkg/dollar': join(fixtureDir, '$$'),
    }
    const server = await createServer({
      configFile: false,
      root: dir,
      logLevel: 'silent',
      resolve: { alias },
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

    const expectedSubUrl = normalizePath(join(dir, 'css/sub.css?url'))
    const clientResolved =
      await server.environments.client.pluginContainer.resolveId(
        'pkg/css/sub?url',
        join(dir, 'entry.js'),
      )
    const ssrResolved = await server.environments.ssr.pluginContainer.resolveId(
      'pkg/css/sub?url',
      join(dir, 'entry.js'),
    )
    const hashResolved =
      await server.environments.client.pluginContainer.resolveId(
        'pkg/css/sub#frag',
        join(dir, 'entry.js'),
      )
    const dollarResolved =
      await server.environments.client.pluginContainer.resolveId(
        'pkg/dollar?raw',
        join(dir, 'entry.js'),
      )
    const nonExactSibling =
      await server.environments.client.pluginContainer.resolveId(
        'pkg/css/sub-other?url',
        join(dir, 'entry.js'),
      )

    expect(clientResolved?.id).toBe(expectedSubUrl)
    expect(ssrResolved?.id).toBe(expectedSubUrl)
    expect(hashResolved?.id).toBe(normalizePath(join(dir, 'css/sub.css#frag')))
    expect(dollarResolved?.id).toBe(
      normalizePath(join(fixtureDir, '$$/index.js?raw')),
    )
    expect(nonExactSibling?.id).toBe(
      normalizePath(join(dir, 'css/all.css/sub-other?url')),
    )

    const resolvedConfig = await resolveConfig(
      {
        configFile: false,
        root: dir,
        logLevel: 'silent',
        resolve: { alias },
      },
      'serve',
    )
    const idResolver = createIdResolver(resolvedConfig)
    expect(
      await idResolver(
        server.environments.client,
        'pkg/css/sub?inline',
        join(dir, 'entry.js'),
        true,
      ),
    ).toBe(normalizePath(join(dir, 'css/sub.css?inline')))
  })

  test('preserves declared entry order for parent prefix and RegExp aliases', async () => {
    const dir = createPostfixFixture()
    const server = await createServer({
      configFile: false,
      root: dir,
      logLevel: 'silent',
      resolve: {
        alias: [
          { find: /\?special$/, replacement: '?hit' },
          { find: 'pkg/parent', replacement: join(dir, 'css/all.css') },
          { find: 'pkg/parent/sub', replacement: join(dir, 'css/sub.css') },
        ],
      },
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

    const parentWins =
      await server.environments.client.pluginContainer.resolveId(
        'pkg/parent/sub?url',
        join(dir, 'entry.js'),
      )
    const regexWins =
      await server.environments.client.pluginContainer.resolveId(
        'pkg/parent/sub?special',
        join(dir, 'entry.js'),
      )

    expect(parentWins?.id).toBe(normalizePath(join(dir, 'css/all.css/sub?url')))
    expect(regexWins?.id).toBe('pkg/parent/sub?hit')
  })
})
