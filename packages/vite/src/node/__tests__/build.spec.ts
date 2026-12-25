import fsp from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { stripVTControlCharacters } from 'node:util'
import colors from 'picocolors'
import type {
  LogLevel,
  OutputAsset,
  OutputChunk,
  OutputOptions,
  RolldownOptions,
  RolldownOutput,
  RollupLog,
} from 'rolldown'
import {
  afterEach,
  describe,
  expect,
  assert,
  onTestFinished,
  test,
  vi,
} from 'vitest'
import { BuildEnvironment, normalizePath, resolveConfig } from '..'
import type {
  LibraryFormats,
  LibraryOptions,
  ResolveModulePreloadDependenciesFn,
} from '../build'
import {
  ChunkMetadataMap,
  build,
  createBuilder,
  injectEnvironmentToHooks,
  onRollupLog,
  resolveBuildOutputs,
  resolveLibFilename,
  resolveRolldownOptions,
} from '../build'
import { getRenderBuiltUrlPlugins, runRenderBuiltUrlHooks } from '../builtUrl'
import { initEsModuleLexer, parseWithEsModuleLexer } from '../es-module-lexer'
import type { Logger } from '../logger'
import { createLogger } from '../logger'
import { injectQuery } from '../utils'

const dirname = import.meta.dirname

type FormatsToFileNames = [LibraryFormats, string][]

function getPreloadTable(chunk: OutputChunk): string | undefined {
  return chunk.code.match(/^const __vite__mapDeps\s*=[^[]*\[([^\]]*)\]/m)?.[1]
}

describe('build', () => {
  test('renderBundle receives the environment and metadata for rendered chunks', async () => {
    const result = (await build({
      configFile: false,
      logLevel: 'silent',
      build: {
        write: false,
        minify: false,
        rolldownOptions: { input: 'entry.js' },
      },
      plugins: [
        {
          name: 'virtual-modules',
          resolveId(id) {
            if (id === 'entry.js' || id === 'dep.js' || id === 'style.css') {
              return '\0' + id
            }
          },
          load(id) {
            if (id === '\0entry.js') return `import('dep.js')`
            if (id === '\0dep.js') {
              return `import 'style.css'; console.log('dependency')`
            }
            if (id === '\0style.css') return 'body { color: red }'
          },
        },
        {
          name: 'render-bundle',
          renderBundle: {
            handler(_, bundle) {
              expect(this.environment.name).toBe('client')
              const entry = Object.values(bundle).find(
                (chunk) => chunk.isEntry,
              )!
              const dependency = bundle[entry.dynamicImports[0]]
              expect(dependency.viteMetadata?.importedCss.size).toBe(1)

              return new Map([
                [
                  entry.fileName,
                  { code: `${entry.code}\nconsole.log('edited')` },
                ],
              ])
            },
          },
        },
      ],
    })) as RolldownOutput

    const entry = result.output.find(
      (output) => output.type === 'chunk' && output.isEntry,
    ) as OutputChunk
    expect(entry.code).toMatch(/console\.log\(["']edited["']\)/)
  })

  test('renderBuiltUrl hooks compose in order for the current environment', async () => {
    const calls: string[] = []
    await build({
      root: resolve(dirname, 'packages/build-project'),
      logLevel: 'silent',
      build: { write: false, rolldownOptions: { input: 'entry.js' } },
      plugins: [
        {
          name: 'last',
          renderBuiltUrl(url) {
            expect(url).toStrictEqual({ type: 'raw', value: 'first' })
            calls.push('last')
            return { type: 'raw', value: 'last' }
          },
        },
        {
          name: 'first',
          applyToEnvironment: (environment) => environment.name === 'client',
          renderBuiltUrl: {
            order: 'pre',
            filter: { type: ['asset'] },
            handler(url) {
              expect(this.environment.name).toBe('client')
              expect(url).toStrictEqual({ type: 'raw', value: 'input' })
              calls.push('first')
              return { type: 'raw', value: 'first' }
            },
          },
        },
        {
          name: 'filtered',
          renderBuiltUrl: {
            filter: { type: ['public'] },
            handler(url) {
              calls.push('filtered')
              return url
            },
          },
        },
        {
          name: 'probe',
          resolveId(id) {
            if (id === 'entry.js') return '\0entry.js'
          },
          load(id) {
            if (id === '\0entry.js') return 'console.log("entry")'
          },
          generateBundle() {
            expect(
              runRenderBuiltUrlHooks(
                this,
                getRenderBuiltUrlPlugins(this.environment, 'asset'),
                { type: 'raw', value: 'input' },
                { type: 'asset', hostId: 'entry.js', hostType: 'js' },
              ),
            ).toStrictEqual({ type: 'raw', value: 'last' })
          },
        },
      ],
    })
    expect(calls).toStrictEqual(['first', 'last'])
  })

  test('file hash should change when css changes for dynamic entries', async () => {
    const buildProject = async (cssColor: string) => {
      return (await build({
        root: resolve(dirname, 'packages/build-project'),
        logLevel: 'silent',
        build: {
          write: false,
        },
        plugins: [
          {
            name: 'test',
            resolveId(id) {
              if (
                id === 'entry.js' ||
                id === 'subentry.js' ||
                id === 'foo.css'
              ) {
                return '\0' + id
              }
            },
            load(id) {
              if (id === '\0entry.js') {
                return `window.addEventListener('click', () => { import('subentry.js') });`
              }
              if (id === '\0subentry.js') {
                return `import 'foo.css'`
              }
              if (id === '\0foo.css') {
                return `.foo { color: ${cssColor} }`
              }
            },
          },
        ],
      })) as RolldownOutput
    }
    const result = await Promise.all([
      buildProject('red'),
      buildProject('blue'),
    ])
    expect(getOutputHashChanges(result[0], result[1])).toMatchInlineSnapshot(`
      {
        "changed": [
          "index",
          "_subentry.css",
        ],
        "unchanged": [
          "undefined",
        ],
      }
    `)
    assertOutputHashContentChange(result[0], result[1])
  })

  test('transform hook meta keeps rolldown magicString and ast', async () => {
    const metaTypes: Array<
      [string | undefined, string | undefined, boolean | undefined]
    > = []
    const result = (await build({
      root: resolve(dirname, 'packages/build-project'),
      logLevel: 'silent',
      build: {
        write: false,
        minify: false,
      },
      plugins: [
        {
          name: 'test',
          resolveId(id) {
            if (id === 'entry.js') {
              return '\0' + id
            }
          },
          load(id) {
            if (id === '\0entry.js') {
              return `console.log('foo')`
            }
          },
          transform(_code, id, options) {
            if (id === '\0entry.js') {
              metaTypes.push([
                typeof options.magicString,
                typeof options.ast,
                options.ssr,
              ])
              const magicString = options.magicString!
              magicString.replaceAll(`'foo'`, `'bar'`)
              return { code: magicString }
            }
          },
        },
      ],
    })) as RolldownOutput
    expect(metaTypes).toStrictEqual([['object', 'object', false]])
    const [chunk] = result.output.filter(
      (chunk): chunk is OutputChunk => chunk.type === 'chunk',
    )
    expect(chunk?.code).toContain(`console.log("bar")`)
  })

  test('file hash should change when renderBuiltUrl changes', async () => {
    const createRenderBuiltUrl = (base: string) => (filename: string) =>
      `${base}/${filename}`
    const renderBuiltUrlA = createRenderBuiltUrl('/cdn-a')
    const renderBuiltUrlB = createRenderBuiltUrl('/cdn-b')

    expect(renderBuiltUrlA.toString()).toBe(renderBuiltUrlB.toString())

    const result = await Promise.all([
      buildProjectWithRenderBuiltUrl(renderBuiltUrlA),
      buildProjectWithRenderBuiltUrl(renderBuiltUrlB),
    ])

    expect(getOutputHashChanges(result[0], result[1])).toMatchInlineSnapshot(`
      {
        "changed": [
          "index",
        ],
        "unchanged": [
          "_subentry",
          "asset.txt",
          "undefined",
        ],
      }
    `)
    assertOutputHashContentChange(result[0], result[1])
  })

  for (const chunkImportMap of [false, true]) {
    test(`file hash should change when resolveDependencies changes preloads (chunkImportMap: ${chunkImportMap})`, async () => {
      const modules: Record<string, string> = {
        'entry.js': `
          window.loadPage = () => import('page.js')
          window.loadChart = () => import('chart.js')
        `,
        'page.js': `
          import { chart } from 'chart.js'
          import 'page.css'
          export const page = () => 'page ' + chart()
        `,
        'chart.js': `export const chart = () => 'chart'`,
        'page.css': '.page { color: red }',
      }
      const buildEntry = async (filterChart: boolean) => {
        const result = (await build({
          root: resolve(dirname, 'packages/build-project'),
          input: 'entry.js',
          logLevel: 'silent',
          build: {
            write: false,
            minify: false,
            chunkImportMap,
            modulePreload: filterChart
              ? {
                  resolveDependencies: (_file, deps) =>
                    deps.filter((dep) => !basename(dep).includes('chart-')),
                }
              : true,
          },
          plugins: [
            {
              name: 'preload-hash-fixture',
              resolveId(id) {
                if (id in modules) return '\0' + id
              },
              load(id) {
                return modules[id.slice(1)]
              },
            },
          ],
        })) as RolldownOutput
        const entry = result.output.find(
          (output): output is OutputChunk =>
            output.type === 'chunk' && output.isEntry,
        )
        assert(entry)
        return entry
      }

      const before = await buildEntry(false)
      const after = await buildEntry(true)
      expect(getPreloadTable(before)).toContain('chart-')
      expect(getPreloadTable(after)).toContain('page-')
      expect(getPreloadTable(after)).not.toContain('chart-')
      expect(getPreloadTable(after)).toMatch(/page-[-\w]+\.css/)
      expect(after.fileName).not.toBe(before.fileName)
    })
  }

  test('file hash should change when chunk import map preload dependencies change', async () => {
    const buildProject = async (
      includeDepB: boolean,
      modulePreload: boolean = true,
    ) => {
      const modules: Record<string, string> = {
        'entry.js': `
          window.addEventListener('click', async () => {
            const { runLazy } = await import('lazy.js')
            const { runOther } = await import('other.js')
            return runLazy() + runOther()
          })`,
        'lazy.js': `
          export async function runLazy() {
            const { runDeep } = await import('deep.js')
            return runDeep()
          }`,
        'deep.js': includeDepB
          ? `
              import { A } from 'dep-a.js'
              import { B } from 'dep-b.js'
              export function runDeep() { return A + B }`
          : `
              import { A } from 'dep-a.js'
              export function runDeep() { return A }`,
        'other.js': `
          import { A } from 'dep-a.js'
          import { B } from 'dep-b.js'
          export function runOther() { return A + B }`,
        'dep-a.js': `export const A = 'a'.repeat(64)`,
        'dep-b.js': `export const B = 'b'.repeat(64)`,
      }
      return (await build({
        root: resolve(dirname, 'packages/build-project'),
        logLevel: 'silent',
        input: 'entry.js',
        build: {
          chunkImportMap: true,
          modulePreload,
          minify: false,
          write: false,
        },
        plugins: [
          {
            name: 'preload-dependency-membership',
            resolveId(id) {
              if (id in modules) return `\0${id}`
            },
            load(id) {
              return modules[id.slice(1)]
            },
          },
        ],
      })) as RolldownOutput
    }

    const getImportMapKeys = (result: RolldownOutput) => {
      const importMap = result.output.find(
        (output): output is OutputAsset =>
          output.type === 'asset' && output.fileName === 'importmap.json',
      )
      assert(importMap)
      const source =
        typeof importMap.source === 'string'
          ? importMap.source
          : new TextDecoder().decode(importMap.source)
      return Object.keys(JSON.parse(source).imports).sort()
    }

    const getImportMapKeyChanges = (
      before: RolldownOutput,
      after: RolldownOutput,
    ) => {
      const toKeyMap = (result: RolldownOutput) =>
        Object.fromEntries(
          getImportMapKeys(result).map((key) => {
            const name = key.match(/\/([^/]+)-[-\w]{8}\.[^.]+$/)?.[1]
            assert(name)
            return [name, key]
          }),
        )
      const beforeKeys = toKeyMap(before)
      const afterKeys = toKeyMap(after)
      const names = Object.keys(beforeKeys)
      return {
        changed: names.filter((name) => beforeKeys[name] !== afterKeys[name]),
        unchanged: names.filter((name) => beforeKeys[name] === afterKeys[name]),
      }
    }

    const result = await Promise.all([buildProject(false), buildProject(true)])
    const importMapKeyChanges = getImportMapKeyChanges(result[0], result[1])
    expect(importMapKeyChanges).toMatchInlineSnapshot(`
      {
        "changed": [
          "_dep-a",
        ],
        "unchanged": [
          "_deep",
          "_entry",
          "_lazy",
          "_other",
        ],
      }
    `)
    expect(getOutputHashChanges(result[0], result[1])).toMatchInlineSnapshot(`
      {
        "changed": [
          "_entry",
          "_deep",
          "_dep-a",
          "_lazy",
          "_other",
        ],
        "unchanged": [
          "undefined",
        ],
      }
    `)
    assertOutputHashContentChange(result[0], result[1])

    const withoutPreload = await Promise.all([
      buildProject(false, false),
      buildProject(true, false),
    ])
    expect(
      getImportMapKeyChanges(withoutPreload[0], withoutPreload[1]),
    ).toStrictEqual(importMapKeyChanges)
    expect(
      getOutputHashChanges(withoutPreload[0], withoutPreload[1]).unchanged,
    ).toStrictEqual(expect.arrayContaining(['_entry', '_lazy']))
    assertOutputHashContentChange(withoutPreload[0], withoutPreload[1])
  })

  test('file hash should change when a shared chunk becomes pure css', async () => {
    const buildProject = async (includeJs: boolean) => {
      const modules: Record<string, string> = {
        'entry.js': `
          window.loadLazy = () => import('lazy.js')
          window.loadOther = () => import('other.js')
          window.loadThird = () => import('third.js')`,
        'lazy.js': `
          import { A } from 'dep-a.js'
          import 'shared-style.js'
          export const lazy = A`,
        'other.js': `
          import { A } from 'dep-a.js'
          import { B } from 'dep-b.js'
          export const other = A + B`,
        'third.js': `
          import { B } from 'dep-b.js'
          import 'shared-style.js'
          export const third = B`,
        'dep-a.js': `export const A = 'a'.repeat(64)`,
        'dep-b.js': `export const B = 'b'.repeat(64)`,
        'shared-style.js': `
          import 'shared.css'
          ${includeJs ? `console.log('shared style')` : ''}`,
        'shared.css': `.shared { color: red }`,
      }
      return (await build({
        root: resolve(dirname, 'packages/build-project'),
        logLevel: 'silent',
        input: 'entry.js',
        build: {
          chunkImportMap: true,
          minify: false,
          write: false,
        },
        plugins: [
          {
            name: 'pure-css-transition',
            resolveId(id) {
              if (id in modules) return `\0${id}`
            },
            load(id) {
              return modules[id.slice(1)]
            },
          },
        ],
      })) as RolldownOutput
    }

    const result = await Promise.all([buildProject(true), buildProject(false)])
    expect(getOutputHashChanges(result[0], result[1])).toMatchInlineSnapshot(`
      {
        "changed": [
          "_entry",
          "_lazy",
          "_shared-style",
          "_third",
        ],
        "unchanged": [
          "_dep-a",
          "_dep-b",
          "_other",
          "_shared-style.css",
          "undefined",
        ],
      }
    `)
    assertOutputHashContentChange(result[0], result[1])

    const importMap = result[1].output.find(
      (output): output is OutputAsset =>
        output.type === 'asset' && output.fileName === 'importmap.json',
    )
    assert(importMap)
    const imports = JSON.parse(importMap.source.toString()).imports as Record<
      string,
      string
    >
    const outputFiles = new Set(
      result[1].output.map((output) => `/${output.fileName}`),
    )
    expect(Object.values(imports).every((file) => outputFiles.has(file))).toBe(
      true,
    )
    for (const output of result[1].output) {
      if (output.type === 'chunk') {
        expect(output.code).not.toMatch(
          /import\s*["'][^"']*shared-style-.*\.js/,
        )
      }
    }
  })

  for (const modulePreload of [true, false]) {
    test(`file hash should change when a chunk behind a mapped chunk changes (modulePreload: ${modulePreload})`, async () => {
      const buildProject = async (lazy: string, color: string) => {
        const modules: Record<string, string> = {
          'entry.js': `window.loadLazy = () => import('lazy.js')`,
          'lazy.js': `
            import { dep } from 'dep.js'
            export const lazy = dep + '${lazy}'`,
          'dep.js': `
            import 'dep.css'
            export const dep = 'dep'.repeat(64)`,
          'dep.css': `.dep { color: ${color} }`,
        }
        return (await build({
          root: resolve(dirname, 'packages/build-project'),
          logLevel: 'silent',
          input: 'entry.js',
          build: {
            chunkImportMap: true,
            modulePreload,
            minify: false,
            write: false,
            rolldownOptions: {
              experimental: { chunkImportMap: { include: '_lazy' } },
              output: {
                codeSplitting: { groups: [{ name: 'dep', test: /dep\./ }] },
              },
            },
          },
          plugins: [
            {
              name: 'partial-chunk-import-map',
              resolveId(id) {
                if (id in modules) return `\0${id}`
              },
              load(id) {
                return modules[id.slice(1)]
              },
            },
          ],
        })) as RolldownOutput
      }

      const [base, lazyChanged, depChanged] = await Promise.all([
        buildProject('a', 'red'),
        buildProject('b', 'red'),
        buildProject('a', 'blue'),
      ])
      expect(getOutputHashChanges(base, lazyChanged).changed).toStrictEqual([
        '_lazy',
      ])
      assertOutputHashContentChange(base, lazyChanged)
      expect(getOutputHashChanges(base, depChanged).changed).toStrictEqual([
        '_entry',
        '_lazy',
        'dep',
        'dep.css',
      ])
    })
  }

  for (const entryFirst of [false, true]) {
    test(`a small ?url entry emits the asset in either load order (entry first: ${entryFirst})`, async () => {
      const root = resolve(dirname, 'packages/build-project')
      const assetId = normalizePath(resolve(root, 'asset.txt'))
      const input = `${assetId}?url`
      let importedCode: string | null | undefined

      const result = (await build({
        root,
        logLevel: 'silent',
        input,
        build: { write: false },
        plugins: [
          {
            name: 'asset-entry-load-order',
            enforce: 'pre',
            async load(id) {
              if (id === input && !entryFirst) {
                importedCode = (await this.load({ id: assetId })).code
              }
            },
            async transform(_, id) {
              if (id === input && entryFirst) {
                importedCode = (await this.load({ id: assetId })).code
              }
            },
          },
        ],
      })) as RolldownOutput

      expect(importedCode).toContain('data:text/plain;base64,')
      expect(result.output).toContainEqual(
        expect.objectContaining({
          type: 'asset',
          originalFileNames: ['asset.txt'],
        }),
      )
    })
  }

  test('renderBuiltUrl receives asset postfixes in JS and CSS', async () => {
    const result = await buildProjectWithRenderBuiltUrl(
      (filename) => injectQuery(filename, 'dpl=id'),
      true,
    )
    const entry = result.output.find(
      (output): output is OutputChunk =>
        output.type === 'chunk' && output.isEntry,
    )
    const css = result.output.find(
      (output): output is OutputAsset =>
        output.type === 'asset' && output.fileName.endsWith('.css'),
    )

    expect(entry?.code).toContain('?dpl=id&marker=value')
    expect(entry?.code).toContain('?dpl=id&marker=other')
    expect(css?.source.toString()).toContain('?dpl=id&marker=value')
    expect(css?.source.toString()).toContain('?dpl=id&marker=other')
  })

  test('renderBuiltUrl preserves unrelated percent escapes in emitted asset URLs', async () => {
    const query = '?tag=!~%7bexample%7d~'
    const result = await buildProjectWithRenderBuiltUrl(
      (filename) => `/${filename}${query}`,
    )
    const asset = result.output.find((output) => output.type === 'asset')
    const entry = result.output.find(
      (output): output is OutputChunk =>
        output.type === 'chunk' && output.isEntry,
    )

    assert(asset && entry)
    expect(entry.code).toContain(`/${asset.fileName}${query}`)
  })

  test('experimental.renderBuiltUrl takes precedence over the plugin hook', async () => {
    const hook = vi.fn()
    const result = (await build({
      root: resolve(dirname, 'packages/build-project'),
      logLevel: 'silent',
      build: { write: false },
      experimental: { renderBuiltUrl: (filename) => '/original/' + filename },
      plugins: [
        {
          name: 'precedence',
          renderBuiltUrl: hook,
          resolveId(id) {
            if (id === 'entry.js') return '\0entry.js'
          },
          load(id) {
            if (id === '\0entry.js') return 'console.log("entry")'
          },
        },
      ],
    })) as RolldownOutput

    expect(hook).not.toHaveBeenCalled()
    const html = result.output.find((file) => file.fileName === 'index.html')
    assert(html?.type === 'asset')
    expect(html.source).toContain('/original/assets/')
  })

  test('renderBuiltUrl renders built and public asset URLs in HTML, CSS, and JS', async () => {
    const root = resolve(dirname, 'fixtures/render-built-assets')

    const result = (await build({
      root,
      base: './',
      logLevel: 'silent',
      build: {
        write: false,
        minify: false,
        assetsInlineLimit: 0,
        rolldownOptions: {
          output: { assetFileNames: 'assets/[name] # %[extname]' },
        },
      },
      plugins: [
        {
          name: 'rewrite-assets',
          renderBuiltUrl(specifier, { hostType }) {
            if (specifier.type === 'url' && specifier.value.hash === '#icon') {
              const { value } = specifier
              assert('searchParams' in value && value.searchParams)
              expect(value.searchParams.get('original')).toBe('1')
              value.searchParams.set('host', hostType)
            }
            return specifier
          },
        },
      ],
    })) as RolldownOutput
    const js = result.output.find((file) => file.type === 'chunk')?.code
    const outputs = result.output.filter((file) => file.type === 'asset')
    const css = outputs.find((file) => file.fileName.endsWith('.css'))?.source
    const html = outputs.find((file) => file.fileName === 'index.html')?.source
    expect(js).toContain('./asset%20%23%20%25.svg?original=1&host=js#icon')
    expect(js).toContain('../public.svg?original=1&host=js#icon')
    expect(js).toContain('import.meta.url')
    expect(css).toContain('./asset%20%23%20%25.svg?original=1&host=css#icon')
    expect(css).toContain('../public.svg?original=1&host=css#icon')
    expect(html).toContain(
      './assets/asset%20%23%20%25.svg?original=1&host=html#icon',
    )
    expect(html).toContain('./public.svg?original=1&amp;host=html#icon')
  })

  for (const mode of ['no', 'full', 'partial', 'bare', 'relative'] as const) {
    test(`renderBuiltUrl rewrites imports and preloads in ${mode} mode`, async () => {
      const base = mode === 'relative' ? './' : '/app/'
      const root = resolve(dirname, 'fixtures/render-built-imports')

      const result = (await build({
        root,
        base,
        logLevel: 'silent',
        build: {
          write: false,
          minify: false,
          chunkImportMap: mode !== 'no',
          rolldownOptions: {
            experimental:
              mode === 'partial'
                ? { chunkImportMap: { include: 'lazy' } }
                : undefined,
            output: {
              codeSplitting: {
                groups: [
                  { name: 'shared', test: /shared\.js$/ },
                  { name: 'eager', test: /eager\.css$/ },
                ],
              },
            },
          },
        },
        plugins: [
          {
            name: 'rewrite-imports',
            renderBuiltUrl(specifier, { type, hostType }) {
              if (type === 'dynamic-import' && mode === 'bare') {
                return { type: 'raw', value: '#lazy-</script>' }
              }
              if (specifier.type === 'url') {
                const { value } = specifier
                if (type === 'static-import' || type === 'dynamic-import') {
                  assert('searchParams' in value && value.searchParams)
                  value.searchParams.set('kind', type)
                } else if (
                  hostType === 'js' &&
                  'pathname' in value &&
                  value.pathname?.endsWith('.css')
                ) {
                  assert('searchParams' in value && value.searchParams)
                  value.searchParams.set('css-version', 'one')
                }
              }
              return specifier
            },
          },
        ],
      })) as RolldownOutput

      const entry = result.output.find(
        (file) => file.type === 'chunk' && file.isEntry,
      )
      const lazy = result.output.find(
        (file) => file.type === 'chunk' && file.isDynamicEntry,
      )
      assert(entry?.type === 'chunk' && lazy?.type === 'chunk')
      const map = result.output.find(
        (file) => file.fileName === 'importmap.json',
      )
      const aliases: Record<string, string> =
        map?.type === 'asset' ? JSON.parse(String(map.source)).imports : {}
      const html = result.output.find((file) => file.fileName === 'index.html')
      assert(html?.type === 'asset')

      await initEsModuleLexer()
      const dynamicEntry = parseWithEsModuleLexer(entry.code)[0].find(
        (entry) => entry.type === 'dynamic',
      )
      const dynamicImport = dynamicEntry?.specifier
      const staticImport = /\bfrom ["']([^"']+)["']/.exec(entry.code)?.[1]
      assert(dynamicImport && staticImport, entry.code)
      const asOutputUrl = (url: string) => {
        const parsed = new URL(
          url,
          new URL(base + entry.fileName, 'https://example.com'),
        )
        return (
          (mode === 'relative' ? '.' : '') + parsed.pathname + parsed.search
        )
      }
      const dynamicUrl =
        mode === 'bare' ? dynamicImport : asOutputUrl(dynamicImport)
      const staticUrl = asOutputUrl(staticImport)
      const dynamicTarget = `${base}${lazy.fileName}${mode === 'bare' ? '' : '?kind=dynamic-import'}`
      const staticTarget = `${base}${entry.imports[0]}?kind=static-import`

      if (mode === 'no') {
        expect(dynamicUrl).toBe(dynamicTarget)
      } else {
        expect(aliases[dynamicUrl]).toBe(dynamicTarget)
        const inlineImportMap =
          /<script type="importmap">([\s\S]*?)<\/script>/.exec(
            String(html.source),
          )?.[1]
        assert(inlineImportMap)
        expect(JSON.parse(inlineImportMap).imports).toStrictEqual(aliases)
      }
      if (mode === 'full' || mode === 'bare' || mode === 'relative') {
        expect(aliases[staticUrl]).toBe(staticTarget)
      } else {
        expect(staticUrl).toBe(staticTarget)
      }
      expect(String(html.source)).toContain(`href="${staticTarget}"`)
      expect(String(html.source)).toContain(`href="${base}assets/eager-`)
      expect(entry.code).not.toMatch(/import\s*["'][^"']*eager-/)
      expect(JSON.parse(`[${getPreloadTable(entry)}]`)).toContain(
        mode === 'relative' ? dynamicImport : dynamicUrl,
      )
      expect(entry.code).toMatch(/\.css\?css-version=one/)
    })
  }

  test('renderBuiltUrl preserves chunk import map hashes across filename and query rewrites', async () => {
    const result = (await build({
      root: resolve(dirname, 'fixtures/render-built-imports'),
      logLevel: 'silent',
      build: {
        write: false,
        minify: false,
        chunkImportMap: true,
        rolldownOptions: {
          output: {
            codeSplitting: {
              groups: [{ name: 'shared', test: /shared\.js$/ }],
            },
          },
        },
      },
      plugins: [
        {
          name: 'rewrite-filenames',
          renderBuiltUrl(specifier, { type }) {
            if (specifier.type !== 'url') return specifier
            const { value } = specifier
            if (!('pathname' in value) || !value.pathname) return specifier
            if (
              type === 'static-import' &&
              value.pathname.startsWith('./shared-')
            ) {
              value.pathname = value.pathname
                .replace('./shared-', '/cdn/vendor-')
                .replace(/\.js$/, '.mjs')
            } else if (type === 'dynamic-import') {
              const hash = value.pathname.slice('./lazy-'.length, -'.js'.length)
              value.pathname = '/cdn/load'
              value.searchParams = new URLSearchParams({ v: hash })
            }
            return specifier
          },
        },
      ],
    })) as RolldownOutput

    const entry = result.output.find(
      (file) => file.type === 'chunk' && file.isEntry,
    )
    const html = result.output.find((file) => file.fileName === 'index.html')
    const map = result.output.find((file) => file.fileName === 'importmap.json')
    assert(
      entry?.type === 'chunk' &&
        html?.type === 'asset' &&
        map?.type === 'asset',
    )
    const { imports }: { imports: Record<string, string> } = JSON.parse(
      String(map.source),
    )
    for (const name of ['shared', 'lazy']) {
      const prefix = `/assets/${name}-`
      const key = Object.keys(imports).find(
        (key) => key.startsWith(prefix) && key.endsWith('.js'),
      )
      assert(key)
      const rewrite = (url: string) => {
        const hash = url.slice(prefix.length, -'.js'.length)
        return name === 'shared'
          ? `/cdn/vendor-${hash}.mjs`
          : `/cdn/load?v=${hash}`
      }
      const alias = rewrite(key)
      const destination = rewrite(imports[key])
      expect(imports[alias]).toBe(destination)
      if (name === 'shared') {
        expect(entry.code).toContain(`from "${alias}"`)
        expect(String(html.source)).toContain(`href="${destination}"`)
      } else {
        expect(entry.code).toContain(`import("${alias}")`)
        expect(JSON.parse(`[${getPreloadTable(entry)}]`)).toContain(alias)
      }
    }
  })

  test('uses base-prefixed preload URLs when a declared renderBuiltUrl hook is inactive', async () => {
    const result = (await build({
      root: resolve(dirname, 'fixtures/render-built-imports'),
      base: '/app/',
      logLevel: 'silent',
      build: { write: false, minify: false },
      plugins: [
        {
          name: 'inactive-render-built-url',
          applyToEnvironment: () => false,
          renderBuiltUrl() {
            throw new Error('Inactive renderBuiltUrl hook was called')
          },
        },
      ],
    })) as RolldownOutput

    const entry = result.output.find(
      (file) => file.type === 'chunk' && file.isEntry,
    )
    const lazy = result.output.find(
      (file) => file.type === 'chunk' && file.isDynamicEntry,
    )
    assert(entry?.type === 'chunk' && lazy?.type === 'chunk')
    expect(entry.code).toContain(JSON.stringify(`/app/${lazy.fileName}`))
    expect(entry.code).toMatch(
      /__vite__mapDeps\(\[[\d, ]+\]\), import\.meta\.url\)/,
    )
  })

  test('top-level input is used as the default build entry', async () => {
    const result = (await build({
      root: resolve(dirname, 'packages/build-project'),
      logLevel: 'silent',
      input: 'top-level-entry.js',
      build: {
        write: false,
      },
      plugins: [
        {
          name: 'test',
          resolveId(id) {
            if (id.replace(/\\/g, '/').endsWith('top-level-entry.js')) {
              return '\0top-level-entry.js'
            }
          },
          load(id) {
            if (id === '\0top-level-entry.js') {
              return `console.log('from-top-level-input')`
            }
          },
        },
      ],
    })) as RolldownOutput
    const chunk = result.output.find((o) => o.type === 'chunk')
    expect(chunk?.fileName).toContain('top-level-entry')
    expect(chunk?.code).toContain('from-top-level-input')
  })

  test('top-level input can be a virtual module for build', async () => {
    const input = 'virtual:entry'
    const resolvedInput = `\0${input}`
    const result = (await build({
      root: resolve(dirname, 'packages/build-project'),
      logLevel: 'silent',
      input,
      build: {
        write: false,
      },
      plugins: [
        {
          name: 'virtual-entry',
          resolveId(id) {
            if (id === input) {
              return resolvedInput
            }
          },
          load(id) {
            if (id === resolvedInput) {
              return `console.log('from-virtual-top-level-input')`
            }
          },
        },
      ],
    })) as RolldownOutput
    const chunk = result.output.find((o) => o.type === 'chunk')
    expect(chunk?.code).toContain('from-virtual-top-level-input')
  })

  test('throws early for a CSS input when cssCodeSplit is false', async () => {
    await expect(
      build({
        root: resolve(dirname, 'packages/build-project'),
        logLevel: 'silent',
        build: {
          write: false,
          cssCodeSplit: false,
          rolldownOptions: { input: 'entry.scss' },
        },
      }),
    ).rejects.toThrow('should not include CSS files')
  })

  test('throws for an input resolved to CSS when cssCodeSplit is false', async () => {
    const input = 'virtual:entry'
    const resolvedInput = '\0virtual-entry.css'
    await expect(
      build({
        root: resolve(dirname, 'packages/build-project'),
        logLevel: 'silent',
        build: {
          write: false,
          cssCodeSplit: false,
          rolldownOptions: { input },
        },
        plugins: [
          {
            name: 'virtual-css-entry',
            resolveId(id) {
              if (id === input) {
                return resolvedInput
              }
            },
            load(id) {
              if (id === resolvedInput) {
                return `.entry { color: red }`
              }
            },
          },
        ],
      }),
    ).rejects.toThrow('CSS files cannot be used as entry points')
  })

  describe('empty CSS assets', () => {
    async function buildProject(
      css: string,
      cssCodeSplit: boolean,
      input = 'entry.js',
    ) {
      return (await build({
        root: resolve(dirname, 'packages/build-project'),
        configFile: false,
        input,
        logLevel: 'silent',
        build: {
          write: false,
          cssCodeSplit,
        },
        plugins: [
          {
            name: 'test-empty-css',
            resolveId(id) {
              if (id === 'entry.js' || id === 'empty.css') {
                return '\0' + id
              }
            },
            load(id) {
              if (id === '\0entry.js') {
                return `import 'empty.css'; console.log('entry')`
              }
              if (id === '\0empty.css') return css
            },
          },
        ],
      })) as RolldownOutput
    }

    for (const css of ['', '.empty {}']) {
      for (const cssCodeSplit of [true, false]) {
        test(`skips empty CSS ${JSON.stringify(css)} (cssCodeSplit: ${cssCodeSplit})`, async () => {
          const { output } = await buildProject(css, cssCodeSplit)
          expect(output.filter((file) => file.type === 'chunk')).toHaveLength(1)
          expect(
            output.filter((file) => file.fileName.endsWith('.css')),
          ).toHaveLength(0)
        })
      }

      test(`preserves an empty CSS entrypoint (${JSON.stringify(css)})`, async () => {
        const { output } = await buildProject(css, true, 'empty.css')
        expect(output).toHaveLength(1)
        expect(output[0]).toMatchObject({
          type: 'asset',
          fileName: expect.stringMatching(/\.css$/),
          source: '',
        })
      })
    }
  })

  describe('shared CSS and inline common chunks', () => {
    async function buildProject(emitAssets: boolean) {
      const root = await fsp.realpath(
        await fsp.mkdtemp(join(tmpdir(), 'vite-css-chunk-size-')),
      )
      onTestFinished(() => fsp.rm(root, { recursive: true, force: true }))

      const files = {
        'a.js': "import './shared.css'; import './a.css'; console.log('a')",
        'b.js': "import './shared.css'; import './b.css'; console.log('b')",
        'a.css': '.local-a { color: red; }\n',
        'b.css': '.local-b { color: blue; }\n',
        // 133 UTF-16 code units and 333 UTF-8 bytes straddle the limit.
        'shared.css': `.shared::before { content: "${'界'.repeat(100)}"; }\n`,
      }
      await Promise.all(
        Object.entries(files).map(([name, source]) =>
          fsp.writeFile(join(root, name), source),
        ),
      )

      return (await build({
        root,
        configFile: false,
        logLevel: 'silent',
        build: {
          cssCodeSplit: true,
          emitAssets,
          minify: false,
          write: false,
          rolldownOptions: {
            input: { a: join(root, 'a.js'), b: join(root, 'b.js') },
            output: {
              codeSplitting: {
                inlineChunks: { maxSize: 256 },
              },
            },
          },
        },
      })) as RolldownOutput
    }

    test('keeps a large shared stylesheet in a single asset', async () => {
      const { output } = await buildProject(true)
      const sharedAssets = output.filter(
        (item): item is OutputAsset =>
          item.type === 'asset' &&
          item.fileName.endsWith('.css') &&
          String(item.source).includes('.shared::before'),
      )
      expect(sharedAssets).toHaveLength(1)
      expect(sharedAssets[0].source).not.toContain('.local-')
    })

    test('keeps the shared stylesheet module out of entry chunks when emitAssets is false', async () => {
      const { output } = await buildProject(false)
      expect(
        output.filter(
          (item) =>
            item.type === 'chunk' &&
            item.isEntry &&
            item.moduleIds.some((id) => basename(id) === 'shared.css'),
        ),
      ).toHaveLength(0)
    })

    test('preserves CSS order for lazy routes sharing an inlined CSS module', async () => {
      const root = await fsp.realpath(
        await fsp.mkdtemp(join(tmpdir(), 'vite-css-inline-order-')),
      )
      onTestFinished(() => fsp.rm(root, { recursive: true, force: true }))

      const files = {
        'main.js':
          "globalThis.loadHome = () => import('./home.js')\nglobalThis.loadAbout = () => import('./about.js')\n",
        'home.js':
          "import { button } from './button.js'\nimport './home.css'\nexport default () => button('special')\n",
        'about.js':
          "import { button } from './button.js'\nexport default () => button('')\n",
        'button.js': "import './button.css'\nexport const button = (c) => c\n",
        'button.css': '.button { color: red; }\n',
        'home.css': '.special { color: green; }\n',
      }
      await Promise.all(
        Object.entries(files).map(([name, source]) =>
          fsp.writeFile(join(root, name), source),
        ),
      )

      const { output } = (await build({
        root,
        configFile: false,
        logLevel: 'silent',
        build: {
          cssCodeSplit: true,
          cssMinify: false,
          write: false,
          rolldownOptions: {
            input: join(root, 'main.js'),
            preserveEntrySignatures: false,
            output: {
              codeSplitting: {
                inlineChunks: { maxSize: 16 * 1024 },
              },
            },
          },
        },
      })) as RolldownOutput

      const cssAssets = output.filter(
        (item): item is OutputAsset =>
          item.type === 'asset' && item.fileName.endsWith('.css'),
      )
      // The shared .button rule must only be emitted once across all CSS assets
      const buttonAssets = cssAssets.filter((asset) =>
        String(asset.source).includes('.button'),
      )
      expect(buttonAssets).toHaveLength(1)

      const homeChunk = output.find(
        (item): item is OutputChunk =>
          item.type === 'chunk' && item.name === 'home',
      )!
      const aboutChunk = output.find(
        (item): item is OutputChunk =>
          item.type === 'chunk' && item.name === 'about',
      )!

      const buttonCssFile = buttonAssets[0].fileName
      const homeImportedCss = [...homeChunk.viteMetadata!.importedCss]
      const aboutImportedCss = [...aboutChunk.viteMetadata!.importedCss]

      expect(aboutImportedCss).toContain(buttonCssFile)
      expect(homeImportedCss).toContain(buttonCssFile)

      const homeOwnCssFile = homeImportedCss.find(
        (file) => file !== buttonCssFile,
      )!
      expect(homeOwnCssFile).toBeDefined()
      expect(homeImportedCss.indexOf(buttonCssFile)).toBeLessThan(
        homeImportedCss.indexOf(homeOwnCssFile),
      )
    })

    test('handles multiple CSS assets per chunk with chunkImportMap enabled', async () => {
      const root = await fsp.realpath(
        await fsp.mkdtemp(join(tmpdir(), 'vite-css-inline-importmap-')),
      )
      onTestFinished(() => fsp.rm(root, { recursive: true, force: true }))

      const files = {
        'main.js':
          "globalThis.loadHome = () => import('./home.js')\nglobalThis.loadAbout = () => import('./about.js')\n",
        'home.js':
          "import { button } from './button.js'\nimport './home.css'\nexport default () => button('special')\n",
        'about.js':
          "import { button } from './button.js'\nexport default () => button('')\n",
        'button.js': "import './button.css'\nexport const button = (c) => c\n",
        'button.css': '.button { color: red; }\n',
        'home.css': '.special { color: green; }\n',
      }
      await Promise.all(
        Object.entries(files).map(([name, source]) =>
          fsp.writeFile(join(root, name), source),
        ),
      )

      const { output } = (await build({
        root,
        configFile: false,
        logLevel: 'silent',
        build: {
          cssCodeSplit: true,
          cssMinify: false,
          chunkImportMap: true,
          minify: false,
          write: false,
          rolldownOptions: {
            input: join(root, 'main.js'),
            preserveEntrySignatures: false,
            output: {
              codeSplitting: {
                inlineChunks: { maxSize: 16 * 1024 },
              },
            },
          },
        },
      })) as RolldownOutput

      const cssAssets = output.filter(
        (item): item is OutputAsset =>
          item.type === 'asset' && item.fileName.endsWith('.css'),
      )
      expect(
        cssAssets.filter((a) => String(a.source).includes('.button')),
      ).toHaveLength(1)

      const buttonAsset = cssAssets.find((a) =>
        String(a.source).includes('.button'),
      )!
      const homeAsset = cssAssets.find((a) =>
        String(a.source).includes('.special'),
      )!

      const homeChunk = output.find(
        (item): item is OutputChunk =>
          item.type === 'chunk' && item.name === 'home',
      )!
      expect([...homeChunk.viteMetadata!.importedCss]).toStrictEqual([
        buttonAsset.fileName,
        homeAsset.fileName,
      ])

      const importMapAsset = output.find(
        (item): item is OutputAsset =>
          item.type === 'asset' && item.fileName === 'importmap.json',
      )!
      const importMap = JSON.parse(String(importMapAsset.source))
      expect(Object.values(importMap.imports)).toContain(
        '/' + homeAsset.fileName,
      )

      const entryChunk = output.find(
        (item): item is OutputChunk => item.type === 'chunk' && item.isEntry,
      )!
      // Preload deps in main.js must reference the importmap key for homeAsset
      // as well as the shared buttonAsset.
      const importMapHomeKey = Object.entries(importMap.imports)
        .find(([, v]) => v === '/' + homeAsset.fileName)![0]
        .slice(1)
      expect(entryChunk.code).toContain(importMapHomeKey)
      expect(entryChunk.code).toContain(buttonAsset.fileName)
    })

    test('preserves CSS-only entry chunks sharing an inlined CSS module', async () => {
      const root = await fsp.realpath(
        await fsp.mkdtemp(join(tmpdir(), 'vite-css-inline-entries-')),
      )
      onTestFinished(() => fsp.rm(root, { recursive: true, force: true }))

      const files = {
        'entryA.js': "import './localA.css'\nimport './shared.css'\n",
        'entryB.js': "import './shared.css'\n",
        'localA.css': '.local-a { color: green; }\n',
        'shared.css': '.shared { color: red; }\n',
      }
      await Promise.all(
        Object.entries(files).map(([name, source]) =>
          fsp.writeFile(join(root, name), source),
        ),
      )

      const { output } = (await build({
        root,
        configFile: false,
        logLevel: 'silent',
        build: {
          cssCodeSplit: true,
          cssMinify: false,
          manifest: true,
          write: false,
          rolldownOptions: {
            input: {
              entryA: join(root, 'entryA.js'),
              entryB: join(root, 'entryB.js'),
            },
            output: {
              codeSplitting: {
                inlineChunks: { maxSize: 16 * 1024 },
              },
            },
          },
        },
      })) as RolldownOutput

      const cssAssets = output.filter(
        (item): item is OutputAsset =>
          item.type === 'asset' && item.fileName.endsWith('.css'),
      )
      const sharedAssets = cssAssets.filter((a) =>
        String(a.source).includes('.shared'),
      )
      expect(sharedAssets).toHaveLength(1)

      const manifestAsset = output.find(
        (item): item is OutputAsset =>
          item.type === 'asset' && item.fileName === '.vite/manifest.json',
      )!
      const manifest = JSON.parse(String(manifestAsset.source))
      const entryAAsset = cssAssets.find((a) => a.fileName.includes('entryA'))!
      expect(String(entryAAsset.source)).toContain('.local-a')
      expect(String(entryAAsset.source)).not.toContain('.shared')
      expect(manifest['entryA.js'].css).toStrictEqual([
        entryAAsset.fileName,
        sharedAssets[0].fileName,
      ])
      expect(manifest['entryB.js'].css).toStrictEqual([
        sharedAssets[0].fileName,
      ])
    })

    test('resolves url() assets in a shared inlined CSS module with nested assetsDir', async () => {
      const root = await fsp.realpath(
        await fsp.mkdtemp(join(tmpdir(), 'vite-css-inline-url-')),
      )
      onTestFinished(() => fsp.rm(root, { recursive: true, force: true }))

      const files: Record<string, string | Uint8Array> = {
        'main.js':
          "globalThis.loadHome = () => import('./home.js')\nglobalThis.loadAbout = () => import('./about.js')\n",
        'home.js':
          "import { shared } from './shared.js'\nimport './home.css'\nexport default () => shared()\n",
        'about.js':
          "import { shared } from './shared.js'\nexport default () => shared()\n",
        'shared.js':
          "import './shared.css'\nexport const shared = () => 'ok'\n",
        'shared.css': ".shared { background: url('./icon.png'); }\n",
        'home.css': '.home { color: green; }\n',
        'icon.png': new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
      }
      await Promise.all(
        Object.entries(files).map(([name, source]) =>
          fsp.writeFile(join(root, name), source),
        ),
      )

      const { output } = (await build({
        root,
        base: './',
        configFile: false,
        logLevel: 'silent',
        build: {
          assetsDir: 'static/assets',
          assetsInlineLimit: 0,
          cssCodeSplit: true,
          cssMinify: false,
          write: false,
          rolldownOptions: {
            input: join(root, 'main.js'),
            preserveEntrySignatures: false,
            output: {
              codeSplitting: {
                inlineChunks: { maxSize: 16 * 1024 },
              },
            },
          },
        },
      })) as RolldownOutput

      const cssAssets = output.filter(
        (item): item is OutputAsset =>
          item.type === 'asset' && item.fileName.endsWith('.css'),
      )
      const sharedAssets = cssAssets.filter((a) =>
        String(a.source).includes('.shared'),
      )
      expect(sharedAssets).toHaveLength(1)

      const iconAsset = output.find(
        (item): item is OutputAsset =>
          item.type === 'asset' && item.fileName.endsWith('.png'),
      )!
      expect(iconAsset).toBeDefined()
      expect(iconAsset.fileName).toMatch(/^static\/assets\/icon-.*\.png$/)

      const iconBasename = basename(iconAsset.fileName)
      expect(String(sharedAssets[0].source)).toContain(`./${iconBasename}`)

      const homeChunk = output.find(
        (item): item is OutputChunk =>
          item.type === 'chunk' && item.name === 'home',
      )!
      const aboutChunk = output.find(
        (item): item is OutputChunk =>
          item.type === 'chunk' && item.name === 'about',
      )!
      expect(homeChunk.viteMetadata!.importedAssets).toContain(
        iconAsset.fileName,
      )
      expect(aboutChunk.viteMetadata!.importedAssets).toContain(
        iconAsset.fileName,
      )
    })

    test('preserves multiple local CSS segments around a shared inlined CSS module without [hash] in assetFileNames', async () => {
      const root = await fsp.realpath(
        await fsp.mkdtemp(join(tmpdir(), 'vite-css-inline-segments-')),
      )
      onTestFinished(() => fsp.rm(root, { recursive: true, force: true }))

      const files = {
        'entryA.js':
          "import './local-a.css'\nimport './shared.css'\nimport './local-b.css'\nconsole.log('entryA')\n",
        'entryB.js': "import './shared.css'\nconsole.log('entryB')\n",
        'local-a.css': '.local-a { color: blue; }\n',
        'shared.css': '.shared { color: red; }\n',
        'local-b.css': '.local-b { color: green; }\n',
      }
      await Promise.all(
        Object.entries(files).map(([name, source]) =>
          fsp.writeFile(join(root, name), source),
        ),
      )

      const { output } = (await build({
        root,
        configFile: false,
        logLevel: 'silent',
        build: {
          cssCodeSplit: true,
          cssMinify: false,
          write: false,
          rolldownOptions: {
            input: {
              entryA: join(root, 'entryA.js'),
              entryB: join(root, 'entryB.js'),
            },
            output: {
              assetFileNames: 'assets/[name][extname]',
              codeSplitting: {
                inlineChunks: { maxSize: 16 * 1024 },
              },
            },
          },
        },
      })) as RolldownOutput

      const cssAssets = output.filter(
        (item): item is OutputAsset =>
          item.type === 'asset' && item.fileName.endsWith('.css'),
      )
      expect(
        cssAssets.filter((a) => String(a.source).includes('.shared')),
      ).toHaveLength(1)

      const entryAChunk = output.find(
        (item): item is OutputChunk =>
          item.type === 'chunk' && item.name === 'entryA',
      )!
      const entryAImportedCss = [...entryAChunk.viteMetadata!.importedCss]
      expect(entryAImportedCss).toHaveLength(3)
      expect(new Set(entryAImportedCss).size).toBe(3)

      const [firstCss, secondCss, thirdCss] = entryAImportedCss.map(
        (fileName) =>
          String(cssAssets.find((a) => a.fileName === fileName)!.source),
      )
      expect(firstCss).toContain('.local-a')
      expect(secondCss).toContain('.shared')
      expect(thirdCss).toContain('.local-b')
    })

    test('builds cleanly with sourcemap: true when sharing an inlined CSS module', async () => {
      const root = await fsp.realpath(
        await fsp.mkdtemp(join(tmpdir(), 'vite-css-inline-sourcemap-')),
      )
      onTestFinished(() => fsp.rm(root, { recursive: true, force: true }))

      const files = {
        'main.js':
          "globalThis.loadHome = () => import('./home.js')\nglobalThis.loadAbout = () => import('./about.js')\n",
        'home.js':
          "import { button } from './button.js'\nimport './home.css'\nexport default () => button('special')\n",
        'about.js':
          "import { button } from './button.js'\nexport default () => button('')\n",
        'button.js': "import './button.css'\nexport const button = (c) => c\n",
        'button.css': '.button { color: red; }\n',
        'home.css': '.special { color: green; }\n',
      }
      await Promise.all(
        Object.entries(files).map(([name, source]) =>
          fsp.writeFile(join(root, name), source),
        ),
      )

      const { output } = (await build({
        root,
        configFile: false,
        logLevel: 'silent',
        build: {
          cssCodeSplit: true,
          cssMinify: false,
          sourcemap: true,
          write: false,
          rolldownOptions: {
            input: join(root, 'main.js'),
            preserveEntrySignatures: false,
            output: {
              codeSplitting: {
                inlineChunks: { maxSize: 16 * 1024 },
              },
            },
          },
        },
      })) as RolldownOutput

      const cssAssets = output.filter(
        (item): item is OutputAsset =>
          item.type === 'asset' && item.fileName.endsWith('.css'),
      )
      expect(
        cssAssets.filter((a) => String(a.source).includes('.button')),
      ).toHaveLength(1)
      expect(
        output.some(
          (item) => item.type === 'asset' && item.fileName.endsWith('.js.map'),
        ),
      ).toBe(true)
    })
  })

  test('a pure CSS change updates the preload host hash and preserves its static importer hashes', async () => {
    const buildProject = async (cssColor: string) => {
      return (await build({
        root: resolve(dirname, 'packages/build-project'),
        logLevel: 'silent',
        build: {
          write: false,
        },
        plugins: [
          {
            name: 'test',
            resolveId(id) {
              if (
                id === 'entry.js' ||
                id === 'foo.js' ||
                id === 'bar.js' ||
                id === 'baz.js' ||
                id === 'foo.css' ||
                id === 'bar.css' ||
                id === 'baz.css'
              ) {
                return '\0' + id
              }
            },
            load(id) {
              if (id === '\0entry.js') {
                return `
                  window.addEventListener('click', () => { import('foo.js') });
                  window.addEventListener('click', () => { import('bar.js') });`
              }
              if (id === '\0foo.js') return `import 'foo.css'; import 'baz.js'`
              if (id === '\0bar.js') return `import 'bar.css'; import 'baz.js'`
              if (id === '\0baz.js') return `import 'baz.css'`
              if (id === '\0foo.css') return `.foo { color: red }`
              if (id === '\0bar.css') return `.foo { color: green }`
              if (id === '\0baz.css') return `.foo { color: ${cssColor} }`
            },
          },
        ],
      })) as RolldownOutput
    }
    const result = await Promise.all([
      buildProject('yellow'),
      buildProject('blue'),
    ])
    expect(getOutputHashChanges(result[0], result[1])).toMatchInlineSnapshot(`
      {
        "changed": [
          "index",
          "_baz.css",
        ],
        "unchanged": [
          "_bar",
          "_foo",
          "_bar.css",
          "_foo.css",
          "undefined",
        ],
      }
    `)
    assertOutputHashContentChange(result[0], result[1])
  })

  test('cssCodeSplit: false emits the CSS of an inlined common chunk once', async () => {
    const root = resolve(
      dirname,
      'fixtures/css-single-bundle-inline-common-chunks',
    )
    const result = (await build({
      root,
      logLevel: 'silent',
      build: {
        write: false,
        cssCodeSplit: false,
        cssMinify: false,
        rolldownOptions: {
          input: [resolve(root, 'a.js'), resolve(root, 'b.js')],
          output: {
            codeSplitting: {
              inlineChunks: { maxSize: 10_000 },
            },
          },
        },
      },
    })) as RolldownOutput

    const sharedCarriers = result.output.filter(
      (o) =>
        o.type === 'chunk' &&
        o.moduleIds.some((id) => id.endsWith('shared.css')),
    )
    expect(sharedCarriers).toHaveLength(2)
    const css = result.output.find(
      (output): output is OutputAsset =>
        output.type === 'asset' && output.fileName.endsWith('.css'),
    )!
    // shared.css comes once, before the a.css rule that overrides it
    expect(css.source.toString().match(/color: \w+/g)).toStrictEqual([
      'color: red',
      'color: blue',
    ])
  })

  test('css entries with the same basename should not cross-link manifest assets', async () => {
    const root = resolve(dirname, 'fixtures/css-entry-same-basename')
    const result = (await build({
      root,
      logLevel: 'silent',
      build: {
        write: false,
        manifest: true,
        assetsInlineLimit: 0,
        rolldownOptions: {
          input: [resolve(root, 'a/index.css'), resolve(root, 'b/index.css')],
        },
      },
    })) as RolldownOutput

    const manifest = JSON.parse(
      (result.output.find((o) => o.fileName === '.vite/manifest.json') as any)
        .source,
    )
    expect(manifest['a/index.css']).toMatchObject({
      isEntry: true,
    })
    expect(manifest['b/index.css']).toMatchObject({
      isEntry: true,
    })
  })

  test('keys a virtual entry in the manifest by its id when the root is not the cwd', async () => {
    const root = resolve(dirname, 'fixtures/css-entry-same-basename')
    const result = (await build({
      root,
      logLevel: 'silent',
      build: {
        write: false,
        manifest: true,
        rolldownOptions: { input: 'virtual:entry' },
      },
      plugins: [
        {
          name: 'virtual-entry',
          resolveId(id) {
            if (id === 'virtual:entry') return '\0virtual:entry'
          },
          load(id) {
            if (id === '\0virtual:entry') return 'import "./a/index.css"'
          },
        },
      ],
    })) as RolldownOutput

    const manifest = JSON.parse(
      (result.output.find((o) => o.fileName === '.vite/manifest.json') as any)
        .source,
    )
    expect(Object.keys(manifest)).toStrictEqual(['virtual:entry'])
    expect(manifest['virtual:entry']).toMatchObject({
      isEntry: true,
      css: [expect.stringMatching(/\.css$/)],
    })
  })

  for (const suffix of ['?dpl=test', '#fragment']) {
    describe(`dynamic imports with ${suffix}`, () => {
      async function buildProject(library = false) {
        const root = resolve(dirname, 'fixtures/dynamic-import-query-fragment')
        const entry = resolve(root, library ? 'css-entry.js' : 'entry.js')
        const result = await build({
          root,
          configFile: false,
          logLevel: 'silent',
          input: entry,
          build: {
            write: false,
            minify: false,
            cssCodeSplit: true,
            lib: library ? { entry, formats: ['es'] } : false,
          },
          plugins: [
            {
              name: 'append-query-or-fragment',
              // Append a query string or fragment before Vite looks up output chunks.
              // experimental.renderBuiltUrl rewrites preload URLs after that lookup
              // and leaves the import specifiers unchanged.
              renderChunk(code) {
                return code.replace(
                  /(import\(["'`])([^"'`]+\.m?js)(["'`]\))/g,
                  `$1$2${suffix}$3`,
                )
              },
            },
          ],
        })
        if ('on' in result) throw new Error('Unexpected watcher result')
        return Array.isArray(result) ? result[0] : result
      }

      test('preserves CSS dependencies of lazy JavaScript chunks', async () => {
        const { output } = await buildProject()
        const entry = output.find(
          (chunk): chunk is OutputChunk =>
            chunk.type === 'chunk' && chunk.isEntry,
        )
        assert(entry)
        const css = output.find(
          (asset) => asset.type === 'asset' && asset.fileName.endsWith('.css'),
        )
        assert(css)
        expect(entry.code).toContain(suffix)
        expect(entry.code).toContain(css.fileName)
      })

      test('removes imports of deleted CSS-only chunks in library builds', async () => {
        const { output } = await buildProject(true)
        const entry = output.find(
          (chunk): chunk is OutputChunk =>
            chunk.type === 'chunk' && chunk.isEntry,
        )
        assert(entry)
        expect(
          output.some(
            (asset) =>
              asset.type === 'asset' && asset.fileName.endsWith('.css'),
          ),
        ).toBe(true)
        expect(entry.code).not.toMatch(/\bimport\s*\(/)
      })
    })
  }

  test('preload lists skip already-loaded JS with a custom resolver', async () => {
    const modules: Record<string, string> = {
      'entry.js': `window.load = () => import('route.js')`,
      'other-entry.js': `window.load = () => import('lazy.js')`,
      'route.js': `
        import { shared } from 'shared.js'
        export const route = shared
        export const load = () => import('lazy.js')`,
      'lazy.js': `
        import { shared } from 'shared.js'
        import 'lazy.css'
        export const lazy = shared`,
      'shared.js': `
        import 'shared.css'
        export const shared = 'shared'`,
      'lazy.css': `.lazy { color: red }`,
      'shared.css': `.shared { color: blue }`,
    }
    const preloadLists: Record<string, string[]> = {}
    const resolveDependencies = vi.fn<ResolveModulePreloadDependenciesFn>(
      (_, deps) => deps,
    )
    await build({
      root: resolve(dirname, 'packages/build-project'),
      logLevel: 'silent',
      experimental: {
        renderBuiltUrl(fileName, { hostId, hostType }) {
          if (hostType === 'js') {
            const list = (preloadLists[hostId] ??= [])
            list.push(fileName)
          }
        },
      },
      build: {
        write: false,
        minify: false,
        modulePreload: { resolveDependencies },
        rolldownOptions: {
          input: ['entry.js', 'other-entry.js'],
          output: {
            entryFileNames: '[name].js',
            chunkFileNames: '[name].js',
            assetFileNames: '[name][extname]',
          },
        },
      },
      plugins: [
        {
          name: 'preload-loaded-deps',
          resolveId(id) {
            if (id in modules) return `\0${id}`
          },
          load(id) {
            return modules[id.slice(1)]
          },
        },
      ],
    })

    expect(resolveDependencies).toHaveBeenCalledWith('_lazy.js', ['_lazy.js'], {
      hostId: '_route.js',
      hostType: 'js',
    })
    // route.js already loads shared.js, so only its list drops it (CSS stays).
    expect(preloadLists).toMatchInlineSnapshot(`
      {
        "_entry.js": [
          "_route.js",
          "_shared.js",
          "_shared.css",
        ],
        "_other-entry.js": [
          "_lazy.js",
          "_shared.js",
          "_shared.css",
          "_lazy.css",
        ],
        "_route.js": [
          "_lazy.js",
          "_shared.css",
          "_lazy.css",
        ],
      }
    `)
  })

  for (const rewriteCssUrl of [false, true]) {
    test(`preload lists keep a lone stylesheet when the dynamic target is loaded statically (rewriteCssUrl: ${rewriteCssUrl})`, async () => {
      const modules: Record<string, string> = {
        'entry.js': `
        import { route } from 'route.js'
        console.log(route)
        window.load = () => import('route.js')`,
        'route.js': `import 'route.css'; export const route = 'route'`,
        'route.css': `.route { color: red }`,
      }
      const preloadFiles: string[] = []
      const result = (await build({
        root: resolve(dirname, 'packages/build-project'),
        logLevel: 'silent',
        experimental: {
          renderBuiltUrl(fileName, { hostId, hostType }) {
            if (hostType === 'js' && hostId === '_entry.js') {
              preloadFiles.push(fileName)
              if (rewriteCssUrl && fileName.endsWith('.bin')) {
                return '/cdn/route.css'
              }
            }
          },
        },
        build: {
          write: false,
          minify: false,
          rolldownOptions: {
            input: ['entry.js', 'route.js'],
            output: {
              entryFileNames: '[name].js',
              assetFileNames: rewriteCssUrl ? '[name].bin' : '[name][extname]',
            },
          },
        },
        plugins: [
          {
            name: 'preload-statically-loaded-target',
            resolveId(id) {
              if (id in modules) return `\0${id}`
            },
            load(id) {
              return modules[id.slice(1)]
            },
          },
        ],
      })) as RolldownOutput

      const entry = result.output.find((file) => file.fileName === '_entry.js')
      assert(entry?.type === 'chunk')
      expect(entry.imports).toContain('_route.js')
      expect(entry.dynamicImports).toContain('_route.js')
      expect(preloadFiles).toStrictEqual([
        rewriteCssUrl ? '_route.bin' : '_route.css',
      ])
      expect(entry.code).toContain(
        rewriteCssUrl ? '/cdn/route.css' : '_route.css',
      )
    })
  }

  for (const [stringify, namedExports] of [
    [true, true],
    [true, false],
    [false, true],
    [false, false],
    ['auto', true],
    ['auto', false],
  ] as const) {
    test(`large json object files should have tree-shaking (json.stringify: ${stringify}, json.namedExports: ${namedExports})`, async () => {
      const esBundle = (await build({
        mode: 'development',
        root: resolve(dirname, 'packages/build-project'),
        logLevel: 'silent',
        json: { stringify, namedExports },
        build: {
          minify: false,
          modulePreload: { polyfill: false },
          write: false,
        },
        plugins: [
          {
            name: 'test',
            resolveId(id) {
              if (
                id === 'entry.js' ||
                id === 'object.json' ||
                id === 'array.json'
              ) {
                return '\0' + id
              }
            },
            load(id) {
              if (id === '\0entry.js') {
                return `
                  import object from 'object.json';
                  import array from 'array.json';
                  console.log();
                `
              }
              if (id === '\0object.json') {
                return `
                  {"value": {"${stringify}_${namedExports}":"JSON_OBJ${'_'.repeat(10_000)}"}}
                `
              }
              if (id === '\0array.json') {
                return `
                  ["${stringify}_${namedExports}","JSON_ARR${'_'.repeat(10_000)}"]
                `
              }
            },
          },
        ],
      })) as RolldownOutput

      const foo = esBundle.output.find(
        (chunk) => chunk.type === 'chunk' && chunk.isEntry,
      ) as OutputChunk
      expect(foo.code).not.toContain('JSON_ARR')
      expect(foo.code).not.toContain('JSON_OBJ')
    })
  }

  test('external modules should not be hoisted in library build', async () => {
    const [esBundle] = (await build({
      logLevel: 'silent',
      build: {
        lib: {
          entry: ['foo.js', 'bar.js'],
          formats: ['es'],
        },
        rolldownOptions: {
          external: 'external',
        },
        write: false,
      },
      plugins: [
        {
          name: 'test',
          resolveId(id) {
            const name = basename(id)
            if (name === 'foo.js' || name === 'bar.js') {
              return name
            }
          },
          load(id) {
            if (id === 'foo.js') {
              return `
                  import bar from 'bar.js'
                  export default bar()
                `
            }
            if (id === 'bar.js') {
              return `
                  import ext from 'external';
                  export default ext();`
            }
          },
        },
      ],
    })) as RolldownOutput[]

    const foo = esBundle.output.find(
      (chunk) => chunk.fileName === 'foo.js',
    ) as OutputChunk
    expect(foo.code).not.contains('import "external"')
  })
})

const baseLibOptions: LibraryOptions = {
  fileName: 'my-lib',
  entry: 'mylib.js',
}

describe('resolveBuildOutputs', () => {
  test('resolves outputs correctly', () => {
    const logger = createLogger()
    const libOptions: LibraryOptions = { ...baseLibOptions }
    const outputs: OutputOptions[] = [{ format: 'es' }]
    const resolvedOutputs = resolveBuildOutputs(outputs, libOptions, logger)

    expect(resolvedOutputs).toStrictEqual([
      {
        format: 'es',
      },
    ])
  })

  test('resolves outputs from lib options', () => {
    const logger = createLogger()
    const libOptions: LibraryOptions = { ...baseLibOptions, name: 'lib' }
    const resolvedOutputs = resolveBuildOutputs(void 0, libOptions, logger)

    expect(resolvedOutputs).toStrictEqual([
      {
        format: 'es',
      },
      {
        format: 'umd',
      },
    ])
  })

  test('does not change outputs when lib options are missing', () => {
    const logger = createLogger()
    const outputs: OutputOptions[] = [{ format: 'es' }]
    const resolvedOutputs = resolveBuildOutputs(outputs, false, logger)

    expect(resolvedOutputs).toStrictEqual(outputs)
  })

  test('logs a warning when outputs is an array and formats are specified', () => {
    const logger = createLogger()
    const loggerSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    const libOptions: LibraryOptions = {
      ...baseLibOptions,
      formats: ['iife'],
    }
    const outputs: OutputOptions[] = [{ format: 'es' }]

    resolveBuildOutputs(outputs, libOptions, logger)

    expect(loggerSpy).toHaveBeenCalledWith(
      expect.stringContaining('"build.lib.formats" will be ignored because'),
    )
  })

  test('throws an error when lib.name is missing on iife format', () => {
    const logger = createLogger()
    const libOptions: LibraryOptions = {
      ...baseLibOptions,
      formats: ['iife'],
    }
    const resolveBuild = () => resolveBuildOutputs(void 0, libOptions, logger)

    expect(resolveBuild).toThrowError(/Option "build\.lib\.name" is required/)
  })

  test('throws an error when lib.name is missing on umd format', () => {
    const logger = createLogger()
    const libOptions: LibraryOptions = { ...baseLibOptions, formats: ['umd'] }
    const resolveBuild = () => resolveBuildOutputs(void 0, libOptions, logger)

    expect(resolveBuild).toThrowError(/Option "build\.lib\.name" is required/)
  })

  test('throws an error when output.name is missing on iife format', () => {
    const logger = createLogger()
    const libOptions: LibraryOptions = { ...baseLibOptions }
    const outputs: OutputOptions[] = [{ format: 'iife' }]
    const resolveBuild = () => resolveBuildOutputs(outputs, libOptions, logger)

    expect(resolveBuild).toThrowError(
      /Entries in "build\.rolldownOptions\.output" must specify "name"/,
    )
  })

  test('throws an error when output.name is missing on umd format', () => {
    const logger = createLogger()
    const libOptions: LibraryOptions = { ...baseLibOptions }
    const outputs: OutputOptions[] = [{ format: 'umd' }]
    const resolveBuild = () => resolveBuildOutputs(outputs, libOptions, logger)

    expect(resolveBuild).toThrowError(
      /Entries in "build\.rolldownOptions\.output" must specify "name"/,
    )
  })

  describe('input resolution in resolveRolldownOptions', () => {
    const buildProjectRoot = resolve(dirname, 'packages/build-project')

    test('build.rolldownOptions.input takes precedence over top-level input', async () => {
      const builder = await createBuilder({
        root: buildProjectRoot,
        logLevel: 'silent',
        input: 'top-level-entry.js',
        build: {
          rolldownOptions: { input: 'explicit-entry.js' },
        },
      })
      const options = resolveRolldownOptions(
        builder.environments.client,
        new ChunkMetadataMap(),
      )
      expect(options.input).toBe('explicit-entry.js')
    })

    test('top-level tsconfig applies to Rolldown options', async () => {
      const builder = await createBuilder({
        root: buildProjectRoot,
        logLevel: 'silent',
        tsconfig: './custom.tsconfig.json',
        build: {
          rolldownOptions: {
            tsconfig: './other.tsconfig.json',
            resolve: { tsconfigFilename: './legacy.tsconfig.json' },
          },
        },
      })
      const options = resolveRolldownOptions(
        builder.environments.client,
        new ChunkMetadataMap(),
      )
      expect(options.tsconfig).toBe(
        normalizePath(resolve(buildProjectRoot, 'custom.tsconfig.json')),
      )
      expect(options.resolve?.tsconfigFilename).toBeUndefined()
    })

    test('falls back to index.html when no input is set', async () => {
      const builder = await createBuilder({
        root: buildProjectRoot,
        logLevel: 'silent',
      })
      const options = resolveRolldownOptions(
        builder.environments.client,
        new ChunkMetadataMap(),
      )
      expect(options.input).toBe(resolve(buildProjectRoot, 'index.html'))
    })

    test('build.ssr string entry takes precedence over input', async () => {
      const builder = await createBuilder({
        root: buildProjectRoot,
        logLevel: 'silent',
        environments: {
          ssr: {
            input: 'env-input.js',
            build: { ssr: 'ssr-entry.js' },
          },
        },
      })
      const options = resolveRolldownOptions(
        builder.environments.ssr,
        new ChunkMetadataMap(),
      )
      expect(options.input).toBe(resolve(buildProjectRoot, 'ssr-entry.js'))
    })

    test('throws when build.lib is set without entry or top-level input', async () => {
      const builder = await createBuilder({
        root: buildProjectRoot,
        logLevel: 'silent',
        build: {
          lib: { name: 'MyLib', formats: ['es'] },
        },
      })
      expect(() =>
        resolveRolldownOptions(
          builder.environments.client,
          new ChunkMetadataMap(),
        ),
      ).toThrow(
        /Either "build\.lib\.entry" or the top-level "input" option is required/,
      )
    })
  })

  describe('output minify and comments resolution in resolveRolldownOptions', () => {
    const buildProjectRoot = resolve(dirname, 'packages/build-project')

    test('merges a partial output.minify object with the lib defaults', async () => {
      const builder = await createBuilder({
        root: buildProjectRoot,
        logLevel: 'silent',
        build: {
          minify: 'oxc',
          lib: { ...baseLibOptions, formats: ['es'] },
          rolldownOptions: {
            output: {
              minify: { mangle: { keepNames: true } },
            },
          },
        },
      })
      const options = resolveRolldownOptions(
        builder.environments.client,
        new ChunkMetadataMap(),
      )
      const outputs = options.output!
      const output = Array.isArray(outputs) ? outputs[0] : outputs
      expect(output.minify).toStrictEqual({
        compress: true,
        mangle: { keepNames: true },
        codegen: false,
      })
    })

    test('keeps an explicit boolean output.minify untouched', async () => {
      const builder = await createBuilder({
        root: buildProjectRoot,
        logLevel: 'silent',
        build: {
          minify: 'oxc',
          lib: { ...baseLibOptions, formats: ['es'] },
          rolldownOptions: {
            output: {
              minify: false,
            },
          },
        },
      })
      const options = resolveRolldownOptions(
        builder.environments.client,
        new ChunkMetadataMap(),
      )
      const outputs = options.output!
      const output = Array.isArray(outputs) ? outputs[0] : outputs
      expect(output.minify).toBe(false)
    })
  })
})

describe('resolveLibFilename', () => {
  test('custom filename function', () => {
    const filename = resolveLibFilename(
      {
        fileName: (format) => `custom-filename-function.${format}.js`,
        entry: 'mylib.js',
      },
      'es',
      'myLib',
      resolve(dirname, 'packages/name'),
    )

    expect(filename).toBe('custom-filename-function.es.js')
  })

  test('custom filename string', () => {
    const filename = resolveLibFilename(
      {
        fileName: 'custom-filename',
        entry: 'mylib.js',
      },
      'es',
      'myLib',
      resolve(dirname, 'packages/name'),
    )

    expect(filename).toBe('custom-filename.mjs')
  })

  test('package name as filename', () => {
    const filename = resolveLibFilename(
      {
        entry: 'mylib.js',
      },
      'es',
      'myLib',
      resolve(dirname, 'packages/name'),
    )

    expect(filename).toBe('mylib.mjs')
  })

  test('custom filename and no package name', () => {
    const filename = resolveLibFilename(
      {
        fileName: 'custom-filename',
        entry: 'mylib.js',
      },
      'es',
      'myLib',
      resolve(dirname, 'packages/noname'),
    )

    expect(filename).toBe('custom-filename.mjs')
  })

  test('missing filename', () => {
    const filename = resolveLibFilename(
      {
        entry: 'mylib.js',
      },
      'es',
      'myLib',
      resolve(dirname, 'packages/noname'),
    )
    expect(filename).toBe('named-testing-package.mjs')
  })

  test('commonjs package extensions', () => {
    const formatsToFilenames: FormatsToFileNames = [
      ['es', 'my-lib.mjs'],
      ['umd', 'my-lib.umd.js'],
      ['cjs', 'my-lib.js'],
      ['iife', 'my-lib.iife.js'],
    ]

    for (const [format, expectedFilename] of formatsToFilenames) {
      const filename = resolveLibFilename(
        baseLibOptions,
        format,
        'myLib',
        resolve(dirname, 'packages/noname'),
      )

      expect(filename).toBe(expectedFilename)
    }
  })

  test('module package extensions', () => {
    const formatsToFilenames: FormatsToFileNames = [
      ['es', 'my-lib.js'],
      ['umd', 'my-lib.umd.cjs'],
      ['cjs', 'my-lib.cjs'],
      ['iife', 'my-lib.iife.js'],
    ]

    for (const [format, expectedFilename] of formatsToFilenames) {
      const filename = resolveLibFilename(
        baseLibOptions,
        format,
        'myLib',
        resolve(dirname, 'packages/module'),
      )

      expect(expectedFilename).toBe(filename)
    }
  })

  test('multiple entries with aliases', () => {
    const libOptions: LibraryOptions = {
      entry: {
        entryA: 'entryA.js',
        entryB: 'entryB.js',
      },
    }

    const [fileName1, fileName2] = ['entryA', 'entryB'].map((entryAlias) =>
      resolveLibFilename(
        libOptions,
        'es',
        entryAlias,
        resolve(dirname, 'packages/name'),
      ),
    )

    expect(fileName1).toBe('entryA.mjs')
    expect(fileName2).toBe('entryB.mjs')
  })

  test('multiple entries with aliases: custom filename function', () => {
    const libOptions: LibraryOptions = {
      entry: {
        entryA: 'entryA.js',
        entryB: 'entryB.js',
      },
      fileName: (format, entryAlias) =>
        `custom-filename-function.${entryAlias}.${format}.js`,
    }

    const [fileName1, fileName2] = ['entryA', 'entryB'].map((entryAlias) =>
      resolveLibFilename(
        libOptions,
        'es',
        entryAlias,
        resolve(dirname, 'packages/name'),
      ),
    )

    expect(fileName1).toBe('custom-filename-function.entryA.es.js')
    expect(fileName2).toBe('custom-filename-function.entryB.es.js')
  })

  test('multiple entries with aliases: custom filename string', () => {
    const libOptions: LibraryOptions = {
      entry: {
        entryA: 'entryA.js',
        entryB: 'entryB.js',
      },
      fileName: 'custom-filename',
    }

    const [fileName1, fileName2] = ['entryA', 'entryB'].map((entryAlias) =>
      resolveLibFilename(
        libOptions,
        'es',
        entryAlias,
        resolve(dirname, 'packages/name'),
      ),
    )

    expect(fileName1).toBe('custom-filename.mjs')
    expect(fileName2).toBe('custom-filename.mjs')
  })

  test('multiple entries as array', () => {
    const libOptions: LibraryOptions = {
      entry: ['entryA.js', 'entryB.js'],
    }

    const [fileName1, fileName2] = ['entryA', 'entryB'].map((entryAlias) =>
      resolveLibFilename(
        libOptions,
        'es',
        entryAlias,
        resolve(dirname, 'packages/name'),
      ),
    )

    expect(fileName1).toBe('entryA.mjs')
    expect(fileName2).toBe('entryB.mjs')
  })

  test('multiple entries as array: custom filename function', () => {
    const libOptions: LibraryOptions = {
      entry: ['entryA.js', 'entryB.js'],
      fileName: (format, entryAlias) =>
        `custom-filename-function.${entryAlias}.${format}.js`,
    }

    const [fileName1, fileName2] = ['entryA', 'entryB'].map((entryAlias) =>
      resolveLibFilename(
        libOptions,
        'es',
        entryAlias,
        resolve(dirname, 'packages/name'),
      ),
    )

    expect(fileName1).toBe('custom-filename-function.entryA.es.js')
    expect(fileName2).toBe('custom-filename-function.entryB.es.js')
  })

  test('multiple entries as array: custom filename string', () => {
    const libOptions: LibraryOptions = {
      entry: ['entryA.js', 'entryB.js'],
      fileName: 'custom-filename',
    }

    const [fileName1, fileName2] = ['entryA', 'entryB'].map((entryAlias) =>
      resolveLibFilename(
        libOptions,
        'es',
        entryAlias,
        resolve(dirname, 'packages/name'),
      ),
    )

    expect(fileName1).toBe('custom-filename.mjs')
    expect(fileName2).toBe('custom-filename.mjs')
  })
})

describe('resolveBuildOutputs', () => {
  test('default format: one entry', () => {
    const libOptions: LibraryOptions = {
      entry: 'entryA.js',
      name: 'entryA',
    }

    expect(
      resolveBuildOutputs(undefined, libOptions, {} as Logger),
    ).toStrictEqual([{ format: 'es' }, { format: 'umd' }])
    expect(
      resolveBuildOutputs({ name: 'A' }, libOptions, {} as Logger),
    ).toStrictEqual([
      { format: 'es', name: 'A' },
      { format: 'umd', name: 'A' },
    ])
    expect(
      resolveBuildOutputs([{ name: 'A' }], libOptions, {} as Logger),
    ).toStrictEqual([{ name: 'A' }])
  })

  test('default format: multiple entries', () => {
    const libOptions: LibraryOptions = {
      entry: ['entryA.js', 'entryB.js'],
    }

    expect(
      resolveBuildOutputs(undefined, libOptions, {} as Logger),
    ).toStrictEqual([{ format: 'es' }, { format: 'cjs' }])
    expect(
      resolveBuildOutputs({ name: 'A' }, libOptions, {} as Logger),
    ).toStrictEqual([
      { format: 'es', name: 'A' },
      { format: 'cjs', name: 'A' },
    ])
    expect(
      resolveBuildOutputs([{ name: 'A' }], libOptions, {} as Logger),
    ).toStrictEqual([{ name: 'A' }])
  })

  test('umd or iife: should not support multiple entries', () => {
    ;['umd', 'iife'].forEach((format) => {
      expect(() =>
        resolveBuildOutputs(
          undefined,
          {
            entry: ['entryA.js', 'entryB.js'],
            formats: [format as LibraryFormats],
          },
          {} as Logger,
        ),
      ).toThrow(
        `Multiple entry points are not supported when output formats include "umd" or "iife".`,
      )
    })
  })

  test('umd or iife: should define build.lib.name', () => {
    ;['umd', 'iife'].forEach((format) => {
      expect(() =>
        resolveBuildOutputs(
          undefined,
          {
            entry: 'entryA.js',
            formats: [format as LibraryFormats],
          },
          {} as Logger,
        ),
      ).toThrow(
        `Option "build.lib.name" is required when output formats include "umd" or "iife".`,
      )
    })
  })

  test('array outputs: should ignore build.lib.formats', () => {
    const log = { warn: vi.fn() } as unknown as Logger
    expect(
      resolveBuildOutputs(
        [{ name: 'A' }],
        {
          entry: 'entryA.js',
          formats: ['es'],
        },
        log,
      ),
    ).toStrictEqual([{ name: 'A' }])
    expect(log.warn).toHaveBeenLastCalledWith(
      colors.yellow(
        `"build.lib.formats" will be ignored because "build.rolldownOptions.output" is already an array format.`,
      ),
    )
  })

  test('ssrEmitAssets', async () => {
    const result = await build({
      root: resolve(dirname, 'fixtures/emit-assets'),
      logLevel: 'silent',
      build: {
        ssr: true,
        ssrEmitAssets: true,
        rolldownOptions: {
          input: {
            index: '/entry',
          },
        },
      },
    })
    expect(result).toMatchObject({
      output: [
        {
          fileName: 'index.mjs',
        },
        {
          fileName: expect.stringMatching(/assets\/index-[-\w]{8}\.css/),
        },
      ],
    })
  })

  test('emitAssets', async () => {
    const builder = await createBuilder({
      root: resolve(dirname, 'fixtures/emit-assets'),
      logLevel: 'warn',
      environments: {
        ssr: {
          build: {
            ssr: true,
            emitAssets: true,
            rolldownOptions: {
              input: {
                index: '/entry',
              },
            },
          },
        },
      },
    })
    const result = await builder.build(builder.environments.ssr)
    expect(result).toMatchObject({
      output: [
        {
          fileName: 'index.mjs',
        },
        {
          fileName: expect.stringMatching(/assets\/index-[-\w]{8}\.css/),
        },
      ],
    })
  })

  test('ssr builtin', async () => {
    const builder = await createBuilder({
      root: resolve(dirname, 'fixtures/dynamic-import'),
      logLevel: 'warn',
      environments: {
        ssr: {
          build: {
            ssr: true,
            rolldownOptions: {
              input: {
                index: '/entry',
              },
            },
          },
        },
      },
    })
    const result = await builder.build(builder.environments.ssr)
    expect((result as RolldownOutput).output[0].code).not.toContain('preload')
  })

  test('ssr custom', async () => {
    const builder = await createBuilder({
      root: resolve(dirname, 'fixtures/dynamic-import'),
      logLevel: 'warn',
      environments: {
        custom: {
          build: {
            ssr: true,
            rolldownOptions: {
              input: {
                index: '/entry',
              },
            },
          },
        },
      },
    })
    const result = await builder.build(builder.environments.custom)
    expect((result as RolldownOutput).output[0].code).not.toContain('preload')
  })
})

test('default sharedConfigBuild true on build api', async () => {
  let counter = 0
  await build({
    root: resolve(dirname, 'fixtures/emit-assets'),
    logLevel: 'warn',
    build: {
      ssr: true,
      rolldownOptions: {
        input: {
          index: '/entry',
        },
      },
    },
    plugins: [
      {
        name: 'test-plugin',
        config() {
          counter++
        },
      },
    ],
  })
  expect(counter).toBe(1)
})

for (const sharedPlugins of [true, false]) {
  test(`minify per environment (builder.sharedPlugins: ${sharedPlugins})`, async () => {
    const root = resolve(dirname, 'fixtures/shared-plugins/minify')
    const builder = await createBuilder({
      root,
      logLevel: 'warn',
      environments: {
        client: {
          build: {
            outDir: './dist/client',
            rolldownOptions: {
              input: '/entry.js',
            },
          },
        },
        ssr: {
          build: {
            outDir: './dist/server',
            rolldownOptions: {
              input: '/entry.js',
            },
          },
        },
        custom1: {
          build: {
            minify: true,
            outDir: './dist/custom1',
            rolldownOptions: {
              input: '/entry.js',
            },
          },
        },
        custom2: {
          build: {
            minify: false,
            outDir: './dist/custom2',
            rolldownOptions: {
              input: '/entry.js',
            },
          },
        },
      },
      builder: {
        sharedPlugins,
      },
    })
    const client = await builder.build(builder.environments.client)
    const ssr = await builder.build(builder.environments.ssr)
    const custom1 = await builder.build(builder.environments.custom1)
    const custom2 = await builder.build(builder.environments.custom2)
    expect(
      ([client, ssr, custom1, custom2] as RolldownOutput[]).map(
        (o) => o.output[0].code.split('\n').length,
      ),
    ).toStrictEqual([1, 7, 1, 7])
  })
}

test('chunkImportMap per environment with shared plugins', async () => {
  const root = resolve(dirname, 'fixtures/shared-plugins/chunk-import-map')
  let client: RolldownOutput | undefined
  let ssr: RolldownOutput | undefined
  const builder = await createBuilder({
    root,
    logLevel: 'warn',
    environments: {
      client: {
        build: {
          chunkImportMap: true,
          write: false,
          rolldownOptions: {
            input: '/entry.js',
          },
        },
      },
      ssr: {
        build: {
          chunkImportMap: false,
          ssr: true,
          write: false,
          rolldownOptions: {
            input: '/entry.js',
          },
        },
      },
    },
    builder: {
      sharedPlugins: true,
      async buildApp(builder) {
        client = (await builder.build(
          builder.environments.client,
        )) as RolldownOutput
        ssr = (await builder.build(builder.environments.ssr)) as RolldownOutput
      },
    },
  })

  await builder.buildApp()

  const entry = client!.output.find(
    (output): output is OutputChunk =>
      output.type === 'chunk' && output.isEntry,
  )!
  const css = client!.output.find(
    (output) => output.type === 'asset' && output.fileName.endsWith('.css'),
  )!
  const importMapAsset = client!.output.find(
    (output): output is OutputAsset =>
      output.type === 'asset' && output.fileName === 'importmap.json',
  )!
  expect(
    ssr!.output.some(
      (output) =>
        output.type === 'asset' && output.fileName === 'importmap.json',
    ),
  ).toBe(false)
  const importMap = JSON.parse(importMapAsset.source.toString())
    .imports as Record<string, string>
  const cssSpecifier = Object.entries(importMap).find(
    ([, fileName]) => fileName === `/${css.fileName}`,
  )![0]
  expect(entry.code).toContain(cssSpecifier.slice(1))
})

test('resolves lowercase percent-encoded placeholders in preload URLs', async () => {
  const result = (await build({
    root: resolve(dirname, 'fixtures/shared-plugins/chunk-import-map'),
    input: '/entry.js',
    logLevel: 'silent',
    build: { chunkImportMap: false, write: false },
    experimental: {
      renderBuiltUrl(filename, { hostType }) {
        if (hostType === 'js') {
          const url =
            '/' + filename.split('/').map(encodeURIComponent).join('/')
          return {
            runtime: JSON.stringify(
              url.replace(/%7[BD]/g, (escape) => escape.toLowerCase()),
            ),
          }
        }
      },
    },
  })) as RolldownOutput

  const entry = result.output.find(
    (output): output is OutputChunk =>
      output.type === 'chunk' && output.isEntry,
  )!
  const lazy = result.output.find(
    (output): output is OutputChunk =>
      output.type === 'chunk' && output.isDynamicEntry,
  )!
  expect(entry.code).toContain(`/${lazy.fileName}`)
})

test('chunkImportMap with a non-root base', async () => {
  const root = resolve(dirname, 'fixtures/shared-plugins/chunk-import-map')
  const base = '/sub/'
  const result = (await build({
    root,
    base,
    logLevel: 'warn',
    build: {
      chunkImportMap: true,
      write: false,
      modulePreload: {
        resolveDependencies: (_file, deps) =>
          deps.map((dep) => `${dep}?preload=1#js`),
      },
      rolldownOptions: {
        input: '/entry.js',
      },
    },
  })) as RolldownOutput

  const entry = result.output.find(
    (output): output is OutputChunk =>
      output.type === 'chunk' && output.isEntry,
  )!
  const css = result.output.find(
    (output) => output.type === 'asset' && output.fileName.endsWith('.css'),
  )!
  const importMapAsset = result.output.find(
    (output): output is OutputAsset =>
      output.type === 'asset' && output.fileName === 'importmap.json',
  )!
  const importMap = JSON.parse(importMapAsset.source.toString())
    .imports as Record<string, string>
  const cssSpecifier = Object.entries(importMap).find(
    ([, fileName]) => fileName === `${base}${css.fileName}`,
  )![0]
  // The import map maps the specifier without the base to the actual URL.
  expect(entry.code).toContain(cssSpecifier.slice(base.length))
  const lazy = result.output.find(
    (output): output is OutputChunk =>
      output.type === 'chunk' && output.isDynamicEntry,
  )!
  const lazyUrl = base + lazy.fileName
  const lazySpecifier = Object.keys(importMap).find(
    (specifier) => importMap[specifier] === lazyUrl,
  )!
  const suffix = '?preload=1#js'
  expect(importMap[lazySpecifier + suffix]).toBe(lazyUrl + suffix)
  expect(entry.code).toContain(lazySpecifier.slice(base.length) + suffix)
})

test('chunkImportMap file names do not depend on the build folder', async () => {
  const fixture = resolve(dirname, 'fixtures/shared-plugins/chunk-import-map')
  const parent = await fsp.realpath(
    await fsp.mkdtemp(join(tmpdir(), 'vite-chunk-import-map-')),
  )
  onTestFinished(() => fsp.rm(parent, { recursive: true, force: true }))

  const buildFrom = async (folder: string) => {
    const root = join(parent, folder)
    await fsp.cp(fixture, root, { recursive: true })
    const result = (await build({
      root,
      logLevel: 'silent',
      build: {
        chunkImportMap: true,
        write: false,
        // Rolldown's import map keys are relative to `cwd`, so build each
        // copy as if it was started from its own folder.
        rolldownOptions: { input: '/entry.js', cwd: root },
      },
    })) as RolldownOutput
    return result.output.map((output) => output.fileName).sort()
  }

  const first = await buildFrom('project')
  const second = await buildFrom('project-in-a-longer-folder')
  expect(second).toStrictEqual(first)
})

test('chunkImportMap is emitted when emitAssets is false', async () => {
  const root = resolve(dirname, 'fixtures/shared-plugins/chunk-import-map')
  const builder = await createBuilder({
    root,
    logLevel: 'warn',
    environments: {
      ssr: {
        build: {
          ssr: true,
          emitAssets: false,
          write: false,
          chunkImportMap: true,
          rolldownOptions: {
            input: '/entry.js',
            experimental: {
              chunkImportMap: {
                fileName: 'custom-importmap.json',
              },
            },
          },
        },
      },
    },
  })

  const result = (await builder.build(
    builder.environments.ssr,
  )) as RolldownOutput

  expect(result.output).toContainEqual(
    expect.objectContaining({
      type: 'asset',
      fileName: 'custom-importmap.json',
    }),
  )
})

test('chunkImportMap is emitted for SSR when enabled', async () => {
  const root = resolve(dirname, 'fixtures/shared-plugins/chunk-import-map')
  const builder = await createBuilder({
    root,
    logLevel: 'warn',
    environments: {
      ssr: {
        build: {
          ssr: true,
          chunkImportMap: true,
          write: false,
          rolldownOptions: {
            input: '/entry.js',
          },
        },
      },
    },
  })

  const result = (await builder.build(
    builder.environments.ssr,
  )) as RolldownOutput

  expect(result.output).toContainEqual(
    expect.objectContaining({
      type: 'asset',
      fileName: 'importmap.json',
    }),
  )
})

test('chunkImportMap handles unhashed output', async () => {
  const result = (await build({
    root: resolve(dirname, 'fixtures/shared-plugins/chunk-import-map'),
    logLevel: 'warn',
    build: {
      chunkImportMap: true,
      write: false,
      rolldownOptions: {
        input: '/entry.js',
        output: {
          entryFileNames: '[name].js',
          chunkFileNames: '[name].js',
        },
      },
    },
  })) as RolldownOutput

  expect(
    result.output.some(
      (output) =>
        output.type === 'asset' && output.fileName === 'importmap.json',
    ),
  ).toBe(false)
  const css = result.output.find((output) => output.fileName.endsWith('.css'))
  assert(css)
  expect(result.output[0].code).toContain(css.fileName)
})

test('chunkImportMap handles pure CSS with unhashed output', async () => {
  const modules: Record<string, string> = {
    'entry.js': `import('style.css')`,
    'style.css': `.style { color: red }`,
  }
  const result = (await build({
    root: resolve(dirname, 'packages/build-project'),
    logLevel: 'silent',
    build: {
      chunkImportMap: true,
      write: false,
      rolldownOptions: {
        input: 'entry.js',
        output: {
          entryFileNames: '[name].js',
          chunkFileNames: '[name].js',
        },
      },
    },
    plugins: [
      {
        name: 'pure-css',
        resolveId(id) {
          if (id in modules) return `\0${id}`
        },
        load(id) {
          return modules[id.slice(1)]
        },
      },
    ],
  })) as RolldownOutput

  expect(
    result.output.some(
      (output) =>
        output.type === 'asset' && output.fileName === 'importmap.json',
    ),
  ).toBe(false)

  const entry = result.output.find(
    (output): output is OutputChunk =>
      output.type === 'chunk' && output.isEntry,
  )
  assert(entry)
  expect(entry.code).not.toContain('import(')
  expect(entry.code).toContain('Promise.resolve')
  const css = result.output.find((output) => output.fileName.endsWith('.css'))
  assert(css)
  expect(entry.code).toContain(css.fileName)
})

test('chunkImportMap removes pure CSS dynamic chunks for SSR', async () => {
  const modules: Record<string, string> = {
    'entry.js': `export const loadStyle = () => import('style.css')`,
    'style.css': `.style { color: red }`,
  }
  const result = (await build({
    root: resolve(dirname, 'packages/build-project'),
    logLevel: 'silent',
    build: {
      ssr: true,
      emitAssets: true,
      chunkImportMap: true,
      write: false,
      rolldownOptions: {
        input: 'entry.js',
      },
    },
    plugins: [
      {
        name: 'pure-css-ssr',
        resolveId(id) {
          if (id in modules) return `\0${id}`
        },
        load(id) {
          return modules[id.slice(1)]
        },
      },
    ],
  })) as RolldownOutput

  const outputFiles = new Set(
    result.output.map((output) => `/${output.fileName}`),
  )
  const importMap = result.output.find(
    (output): output is OutputAsset =>
      output.type === 'asset' && output.fileName === 'importmap.json',
  )
  assert(importMap)
  const imports = JSON.parse(importMap.source.toString()).imports as Record<
    string,
    string
  >
  expect(Object.values(imports).every((file) => outputFiles.has(file))).toBe(
    true,
  )

  const entry = result.output.find(
    (output): output is OutputChunk =>
      output.type === 'chunk' && output.isEntry,
  )
  assert(entry)
  expect(entry.code).not.toContain('import(')
  expect(entry.code).toContain('Promise.resolve')
})

test('importmap named asset is not emitted when chunkImportMap is false', async () => {
  const root = resolve(dirname, 'fixtures/shared-plugins/chunk-import-map')
  const builder = await createBuilder({
    root,
    logLevel: 'warn',
    plugins: [
      {
        name: 'emit-importmap-named-asset',
        buildStart() {
          this.emitFile({
            type: 'asset',
            fileName: 'importmap.json',
            source: '{}',
          })
        },
      },
    ],
    environments: {
      ssr: {
        build: {
          ssr: true,
          emitAssets: false,
          write: false,
          rolldownOptions: {
            input: '/entry.js',
          },
        },
      },
    },
  })

  const result = (await builder.build(
    builder.environments.ssr,
  )) as RolldownOutput

  expect(result.output).not.toContainEqual(
    expect.objectContaining({
      type: 'asset',
      fileName: 'importmap.json',
    }),
  )
})

test('sharedConfigBuild and emitAssets', async () => {
  const root = resolve(dirname, 'fixtures/shared-config-build/emitAssets')
  const builder = await createBuilder({
    root,
    logLevel: 'warn',
    configFile: false,
    environments: {
      client: {
        build: {
          outDir: './dist/client',
          emitAssets: true,
          rolldownOptions: {
            input: '/entry.js',
          },
        },
      },
      ssr: {
        build: {
          outDir: './dist/ssr',
          emitAssets: true,
          rolldownOptions: {
            input: '/entry.js',
          },
        },
      },
      custom: {
        build: {
          outDir: './dist/custom',
          emitAssets: true,
          rolldownOptions: {
            input: '/entry.js',
          },
        },
      },
    },
    builder: {
      sharedConfigBuild: true,
    },
  })

  expect(
    ['client', 'ssr', 'custom'].map(
      (name) => builder.environments[name].config.build.emitAssets,
    ),
  ).toStrictEqual([true, true, true])

  await builder.buildApp()

  expect(
    await Promise.all(
      ['client', 'ssr', 'custom'].map((name) =>
        fsp.readdir(
          resolve(
            root,
            builder.environments[name].config.build.outDir,
            'assets',
          ),
        ),
      ),
    ),
  ).toStrictEqual([
    expect.arrayContaining([expect.stringMatching(/\.css$/)]),
    expect.arrayContaining([expect.stringMatching(/\.css$/)]),
    expect.arrayContaining([expect.stringMatching(/\.css$/)]),
  ])
})

test('resolving lib entry from the top-level input does not mutate the user config', async () => {
  const userLib: LibraryOptions = { formats: ['es'] }
  const config = await resolveConfig(
    {
      configFile: false,
      input: 'src/main.ts',
      build: { lib: userLib },
    },
    'build',
  )
  const resolvedLib = config.environments.client.build.lib
  assert(resolvedLib !== false)
  expect(resolvedLib.entry).toBe('src/main.ts')
  expect(userLib.entry).toBeUndefined()
})

describe('onRollupLog', () => {
  const pluginName = 'rollup-plugin-test'
  const msgInfo = 'This is the INFO message.'
  const msgWarn = 'This is the WARN message.'
  const buildProject = async (
    level: LogLevel | 'error',
    message: string | RollupLog,
    logger: Logger,
    options?: Pick<RolldownOptions, 'onLog' | 'onwarn'>,
  ) => {
    await build({
      root: resolve(dirname, 'packages/build-project'),
      logLevel: 'info',
      build: {
        write: false,
        rolldownOptions: {
          ...options,
          logLevel: 'debug',
        },
      },
      customLogger: logger,
      plugins: [
        {
          name: pluginName,
          resolveId(id) {
            this[level](message)
            if (id === 'entry.js') {
              return '\0' + id
            }
          },
          load(id) {
            if (id === '\0entry.js') {
              return `export default "This is test module";`
            }
          },
        },
      ],
    })
  }

  const callOnRollupLog = async (
    logger: Logger,
    level: LogLevel,
    log: RollupLog,
  ) => {
    const config = await resolveConfig(
      { customLogger: logger },
      'build',
      'production',
      'production',
    )
    const buildEnvironment = new BuildEnvironment('client', config)
    onRollupLog(level, log, buildEnvironment)
  }

  afterEach(() => {
    vi.restoreAllMocks()
  })

  test('Rollup logs of info should be handled by vite', async () => {
    const logger = createLogger()
    const loggerSpy = vi.spyOn(logger, 'info').mockImplementation(() => {})

    await buildProject('info', msgInfo, logger)
    const logs = loggerSpy.mock.calls.map((args) =>
      stripVTControlCharacters(args[0]),
    )
    expect(logs).toContain(`[plugin ${pluginName}] ${msgInfo}`)
  })

  test('Rollup logs of warn should be handled by vite', async () => {
    const logger = createLogger('silent')
    const loggerSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})

    await buildProject('warn', msgWarn, logger)
    const logs = loggerSpy.mock.calls.map((args) =>
      stripVTControlCharacters(args[0]),
    )
    expect(logs).toContain(`[plugin ${pluginName}] ${msgWarn}`)
  })

  test('onLog passed by user is called', async () => {
    const logger = createLogger('silent')

    const onLogInfo = vi.fn((_log: RollupLog) => {})
    await buildProject('info', msgInfo, logger, {
      onLog(level, log) {
        if (level === 'info') {
          onLogInfo(log)
        }
      },
    })
    expect(onLogInfo).toBeCalledWith(
      expect.objectContaining({ message: msgInfo, plugin: pluginName }),
    )
  })

  test('onwarn passed by user is called', async () => {
    const logger = createLogger('silent')

    const onWarn = vi.fn((_log: RollupLog) => {})
    await buildProject('warn', msgWarn, logger, {
      onwarn(warning) {
        onWarn(warning)
      },
    })
    expect(onWarn).toBeCalledWith(
      expect.objectContaining({ message: msgWarn, plugin: pluginName }),
    )
  })

  test('should throw error when warning contains UNRESOLVED_IMPORT', async () => {
    const logger = createLogger()
    await expect(() =>
      callOnRollupLog(logger, 'warn', {
        code: 'UNRESOLVED_IMPORT',
        message: 'test',
      }),
    ).rejects.toThrowError(/Rolldown failed to resolve import/)
  })

  for (const message of ['Unsupported expression', 'statically analyzed']) {
    test(`should ignore dynamic import warnings (${message})`, async () => {
      const logger = createLogger()
      const loggerSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})

      await callOnRollupLog(logger, 'warn', {
        code: 'PLUGIN_WARNING',
        message: message,
        plugin: 'rollup-plugin-dynamic-import-variables',
      })
      expect(loggerSpy).toBeCalledTimes(0)
    })
  }

  for (const code of ['CIRCULAR_DEPENDENCY', 'THIS_IS_UNDEFINED']) {
    test(`should ignore some warnings (${code})`, async () => {
      const logger = createLogger()
      const loggerSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})

      await callOnRollupLog(logger, 'warn', {
        code: code,
        message: 'test message',
        plugin: pluginName,
      })
      expect(loggerSpy).toBeCalledTimes(0)
    })
  }
})

test('watch rebuild manifest', async (ctx) => {
  // this doesn't actually test watch rebuild
  // but it simulates something similar by running two builds for the same environment
  const root = resolve(dirname, 'fixtures/watch-rebuild-manifest')
  const builder = await createBuilder({
    root,
    logLevel: 'error',
    environments: {
      client: {
        build: {
          rolldownOptions: {
            input: '/entry.js',
          },
        },
      },
    },
    build: {
      manifest: true,
    },
  })

  function getManifestKeys(output: RolldownOutput) {
    return Object.keys(
      JSON.parse(
        (output.output.find((o) => o.fileName === '.vite/manifest.json') as any)
          .source,
      ),
    )
  }

  const result = await builder.build(builder.environments.client)
  expect(getManifestKeys(result as RolldownOutput)).toMatchInlineSnapshot(`
    [
      "dep.js",
      "entry.js",
    ]
  `)

  const entry = resolve(root, 'entry.js')
  const content = await fsp.readFile(entry, 'utf-8')
  await fsp.writeFile(
    entry,
    content.replace(`import('./dep.js')`, `'dep.js removed'`),
  )
  ctx.onTestFinished(async () => {
    await fsp.writeFile(entry, content)
  })

  const result2 = await builder.build(builder.environments.client)
  expect(getManifestKeys(result2 as RolldownOutput)).toMatchInlineSnapshot(`
    [
      "entry.js",
    ]
  `)
})

test('watch mode runs closeBundle when an output hook fails', async (ctx) => {
  const root = resolve(dirname, 'fixtures/watch-close-bundle-error')
  const entry = resolve(root, 'entry.js')
  const original = await fsp.readFile(entry, 'utf-8')
  const failing = original + '\n// fail\n'
  const passing = original + '\n// pass\n'

  // A single write can trigger multiple rebuilds because truncating the file
  // and writing to it are separate changes. Identify builds by the entry
  // content they used instead of by how many builds have run.
  let content: string
  let failed: boolean
  const closedBuilds: { content: string; failed: boolean }[] = []
  const waitForClosedBuild = (build: { content: string; failed: boolean }) =>
    vi.waitFor(() => {
      expect(closedBuilds).toContainEqual(build)
    }, 10_000)

  const watcher = await build({
    root,
    configFile: false,
    logLevel: 'silent',
    input: '/entry.js',
    build: {
      write: false,
      watch: {},
    },
    plugins: [
      {
        name: 'test-closeBundle-on-watch-error',
        buildStart() {
          failed = false
        },
        transform(code, id) {
          if (id === normalizePath(entry)) content = code
        },
        generateBundle() {
          if (content === failing) {
            failed = true
            throw new Error('generateBundle failed')
          }
        },
        closeBundle() {
          closedBuilds.push({ content, failed })
        },
      },
    ],
  })
  assert('on' in watcher)
  ctx.onTestFinished(async () => {
    await watcher.close()
    await fsp.writeFile(entry, original)
  })

  // the initial build passes
  await waitForClosedBuild({ content: original, failed: false })

  // the rebuild fails in `generateBundle` — `closeBundle` must still run
  await fsp.writeFile(entry, failing)
  await waitForClosedBuild({ content: failing, failed: true })

  // a later rebuild passes
  await fsp.writeFile(entry, passing)
  await waitForClosedBuild({ content: passing, failed: false })
})

for (const expectedEvent of ['BUNDLE_END', 'ERROR'] as const) {
  test(`watch mode awaits closeBundle on ${expectedEvent} to avoid unhandled rejections`, async () => {
    const root = resolve(dirname, 'fixtures/watch-close-bundle-error')
    const events: string[] = []
    const watcher = await build({
      root,
      configFile: false,
      logLevel: 'silent',
      input: '/entry.js',
      build: { watch: {} },
      plugins: [
        {
          name: 'test-await-closeBundle',
          generateBundle() {
            if (expectedEvent === 'ERROR') {
              throw new Error('generateBundle failed')
            }
          },
          async closeBundle() {
            await setImmediate()
            events.push('closeBundle')
          },
        },
      ],
    })
    assert('on' in watcher)
    onTestFinished(() => watcher.close())

    watcher.on('event', (event) => {
      if (event.code === 'BUNDLE_END' || event.code === 'ERROR') {
        events.push(event.code)
      }
    })

    await vi.waitFor(
      () => expect(events.length).toBeGreaterThanOrEqual(2),
      10_000,
    )
    expect(events.slice(0, 2)).toStrictEqual(['closeBundle', expectedEvent])
  })
}

test('environment.manifest is populated when build.manifest is disabled without emitting a file', async () => {
  const root = resolve(dirname, 'fixtures/watch-rebuild-manifest')
  const builder = await createBuilder({
    root,
    logLevel: 'error',
    environments: {
      client: {
        build: {
          rolldownOptions: {
            input: '/entry.js',
          },
        },
      },
    },
    build: {
      write: false,
      manifest: false,
    },
  })

  const environment = builder.environments.client
  const result = (await builder.build(environment)) as RolldownOutput

  // the manifest file should not be emitted
  expect(
    result.output.find((o) => o.fileName === '.vite/manifest.json'),
  ).toBeUndefined()

  // but the manifest should be available on the environment
  expect(environment.manifest).toBeDefined()
  expect(Object.keys(environment.manifest!)).toMatchInlineSnapshot(`
    [
      "dep.js",
      "entry.js",
    ]
  `)
})

test('environment.manifest matches the emitted manifest file when build.manifest is enabled', async () => {
  const root = resolve(dirname, 'fixtures/watch-rebuild-manifest')
  const builder = await createBuilder({
    root,
    logLevel: 'error',
    environments: {
      client: {
        build: {
          rolldownOptions: {
            input: '/entry.js',
          },
        },
      },
    },
    build: {
      write: false,
      manifest: true,
    },
  })

  const environment = builder.environments.client
  const result = (await builder.build(environment)) as RolldownOutput

  const manifestFile = result.output.find(
    (o) => o.fileName === '.vite/manifest.json',
  )
  expect(manifestFile).toBeDefined()
  assert(manifestFile?.type === 'asset')
  expect(environment.manifest).toStrictEqual(
    JSON.parse(manifestFile.source.toString()),
  )
})

test('environment.manifest is populated for the ssr environment', async () => {
  const root = resolve(dirname, 'fixtures/watch-rebuild-manifest')
  const builder = await createBuilder({
    root,
    logLevel: 'error',
    environments: {
      ssr: {
        build: {
          ssr: true,
          rolldownOptions: {
            input: '/entry.js',
          },
        },
      },
    },
    build: {
      write: false,
      manifest: false,
    },
  })

  const environment = builder.environments.ssr
  await builder.build(environment)

  expect(environment.manifest).toBeDefined()
  expect(Object.keys(environment.manifest!)).toContain('entry.js')
})

test('copies public directory after building same environment with write false first', async (ctx) => {
  const root = resolve(dirname, 'fixtures/public-dir-write-false')
  ctx.onTestFinished(() =>
    fsp.rm(resolve(root, 'dist'), { recursive: true, force: true }),
  )

  const builder = await createBuilder({
    root,
    configFile: false,
    logLevel: 'silent',
  })

  builder.environments.client.config.build.write = false
  await builder.build(builder.environments.client)

  builder.environments.client.config.build.write = true
  await builder.build(builder.environments.client)

  await expect(
    fsp.readFile(resolve(root, 'dist/favicon.svg'), 'utf-8'),
  ).resolves.toBe('<svg></svg>')
})

describe('injectEnvironmentToHooks', () => {
  test('injects ssr in place for eligible options and clones otherwise', async () => {
    const config = await resolveConfig(
      {
        root: resolve(dirname, 'packages/build-project'),
        configFile: false,
        environments: { ssr: {} },
      },
      'build',
    )
    const clientEnv = new BuildEnvironment('client', config)
    const ssrEnv = new BuildEnvironment('ssr', config)
    const chunkMetadataMap = new ChunkMetadataMap()

    const received: Record<string, any>[] = []
    const plugin = {
      name: 'ssr-test',
      resolveId(_id: string, _importer: string | undefined, options: any) {
        received.push(options)
        return null
      },
      load(_id: string, options: any) {
        received.push(options)
        return null
      },
      transform(_code: string, _id: string, options: any) {
        received.push(options)
        return null
      },
    }

    const clientWrapped = injectEnvironmentToHooks(
      clientEnv,
      chunkMetadataMap,
      plugin,
    )
    const ssrWrapped = injectEnvironmentToHooks(
      ssrEnv,
      chunkMetadataMap,
      plugin,
    )
    const ctx = { meta: {} } as any

    ;(clientWrapped.load as any).call(ctx, 'a.js', undefined)
    expect(received.at(-1)).toStrictEqual({ ssr: false })

    const resolveOpts = { isEntry: true, custom: { foo: 1 } }
    ;(clientWrapped.resolveId as any).call(ctx, 'a.js', undefined, resolveOpts)
    expect(received.at(-1)).toBe(resolveOpts)
    expect({ ...received.at(-1), skipSelf: true }).toStrictEqual({
      isEntry: true,
      custom: { foo: 1 },
      ssr: false,
      skipSelf: true,
    })

    let lazyGetterCalls = 0
    const meta: Record<string, any> = { moduleType: 'js' }
    Object.defineProperty(meta, 'magicString', {
      get() {
        lazyGetterCalls++
        return 'lazy-ms'
      },
    })
    ;(ssrWrapped.transform as any).call(ctx, '', 'a.js', meta)
    expect(received.at(-1)).toBe(meta)
    expect(lazyGetterCalls).toBe(0)
    expect({ ...received.at(-1) }).toStrictEqual({
      moduleType: 'js',
      ssr: true,
    })
    expect(received.at(-1)!.magicString).toBe('lazy-ms')
    expect(lazyGetterCalls).toBe(1)

    const frozen = Object.freeze({ isEntry: false })
    ;(ssrWrapped.resolveId as any).call(ctx, 'a.js', undefined, frozen)
    expect(received.at(-1)).not.toBe(frozen)
    expect(received.at(-1)).toStrictEqual({ isEntry: false, ssr: true })
    expect('ssr' in frozen).toBe(false)

    let callerSsrGetterCalls = 0
    const forwarded: Record<string, any> = { isEntry: true }
    Object.defineProperty(forwarded, 'ssr', {
      enumerable: true,
      configurable: true,
      get() {
        callerSsrGetterCalls++
        return false
      },
    })
    ;(ssrWrapped.resolveId as any).call(ctx, 'a.js', undefined, forwarded)
    expect(callerSsrGetterCalls).toBe(0)
    expect(Object.is(received.at(-1), forwarded)).toBe(false)
    expect(received.at(-1)!.ssr).toBe(true)
    expect(forwarded.ssr).toBe(false)
    expect(callerSsrGetterCalls).toBe(1)
  })

  test('warns on options.ssr access when future.removePluginHookSsrArgument is enabled', async () => {
    const warnings: string[] = []
    const customLogger = createLogger('warn')
    customLogger.warnOnce = (msg) => {
      warnings.push(stripVTControlCharacters(msg))
    }
    const config = await resolveConfig(
      {
        root: resolve(dirname, 'packages/build-project'),
        configFile: false,
        customLogger,
        future: { removePluginHookSsrArgument: 'warn' },
      },
      'build',
    )
    const clientEnv = new BuildEnvironment('client', config)
    const received: Record<string, any>[] = []
    const wrapped = injectEnvironmentToHooks(
      clientEnv,
      new ChunkMetadataMap(),
      {
        name: 'warn-ssr-plugin',
        load(_id, options) {
          received.push(options)
          return null
        },
      },
    )
    const ctx = { meta: {} } as any

    const opts = { rawId: 'a.js' }
    ;(wrapped.load as any).call(ctx, 'a.js', opts)
    const inPlace = received.at(-1)!
    expect(Object.is(inPlace, opts)).toBe(true)
    const descriptor = Object.getOwnPropertyDescriptor(inPlace, 'ssr')
    expect(descriptor?.enumerable).toBe(true)
    expect(descriptor?.configurable).toBe(true)
    expect(warnings).toHaveLength(0)
    expect(Object.keys({ ...inPlace })).toContain('ssr')
    expect(warnings.some((w) => w.includes('warn-ssr-plugin'))).toBe(true)
    inPlace.ssr = true
    expect(inPlace.ssr).toBe(true)

    warnings.length = 0
    ;(wrapped.load as any).call(ctx, 'b.js', undefined)
    const undefOpts = received.at(-1)!
    expect(Object.getOwnPropertyDescriptor(undefOpts, 'ssr')?.enumerable).toBe(
      true,
    )
    expect(warnings).toHaveLength(0)
    expect(undefOpts.ssr).toBe(false)
    expect(warnings.some((w) => w.includes('warn-ssr-plugin'))).toBe(true)

    warnings.length = 0
    const frozen = Object.freeze({ rawId: 'c.js' })
    ;(wrapped.load as any).call(ctx, 'c.js', frozen)
    const frozenClone = received.at(-1)!
    expect(Object.is(frozenClone, frozen)).toBe(false)
    expect(frozenClone.rawId).toBe('c.js')
    expect(
      Object.getOwnPropertyDescriptor(frozenClone, 'ssr')?.enumerable,
    ).toBe(true)
    expect(warnings).toHaveLength(0)
    expect(frozenClone.ssr).toBe(false)
    expect(warnings.some((w) => w.includes('warn-ssr-plugin'))).toBe(true)
  })
})

async function buildProjectWithRenderBuiltUrl(
  renderBuiltUrl: (filename: string) => string,
  includePostfixes = false,
) {
  return (await build({
    root: resolve(dirname, 'packages/build-project'),
    logLevel: 'silent',
    build: {
      write: false,
      assetsInlineLimit: 0,
    },
    experimental: {
      renderBuiltUrl,
    },
    plugins: [
      {
        name: 'test',
        resolveId(id) {
          if (id === 'entry.js' || id === 'subentry.js' || id === 'style.css') {
            return '\0' + id
          }
        },
        load(id) {
          if (id === '\0entry.js') {
            return `
              import assetUrl from '/asset.txt?url${includePostfixes ? '&marker=value' : ''}'
              ${includePostfixes ? `import otherAssetUrl from '/asset.txt?url&marker=other'` : ''}
              ${includePostfixes ? `import 'style.css'` : ''}
              console.log(assetUrl${includePostfixes ? `, otherAssetUrl` : ''})
              window.addEventListener('click', () => { import('subentry.js') })
            `
          }
          if (id === '\0subentry.js') {
            return `export default 'subentry'`
          }
          if (id === '\0style.css') {
            return `
              .asset-a { background: url('/asset.txt?marker=value') }
              .asset-b { background: url('/asset.txt?marker=other') }
            `
          }
        },
      },
    ],
  })) as RolldownOutput
}

/**
 * for each chunks in output1, if there's a chunk in output2 with the same fileName,
 * ensure that the chunk code is the same. if not, the chunk hash should have changed.
 */
function assertOutputHashContentChange(
  output1: RolldownOutput,
  output2: RolldownOutput,
) {
  for (const chunk of output1.output) {
    if (chunk.type === 'chunk') {
      const chunk2 = output2.output.find(
        (c) => c.type === 'chunk' && c.fileName === chunk.fileName,
      ) as OutputChunk | undefined
      if (chunk2) {
        expect(
          chunk.code,
          `the ${chunk.fileName} chunk has the same hash but different contents between builds`,
        ).toStrictEqual(chunk2.code)
      }
    }
  }
}

function getOutputHashChanges(
  output1: RolldownOutput,
  output2: RolldownOutput,
) {
  const map1 = Object.fromEntries(
    output1.output.map((o) => [o.name, o.fileName]),
  )
  const map2 = Object.fromEntries(
    output2.output.map((o) => [o.name, o.fileName]),
  )
  const names = Object.keys(map1).filter(Boolean)
  return {
    changed: names.filter((name) => map1[name] !== map2[name]),
    unchanged: names.filter((name) => map1[name] === map2[name]),
  }
}
