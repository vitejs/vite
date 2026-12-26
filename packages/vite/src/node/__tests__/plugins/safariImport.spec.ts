import type { OutputChunk, OutputOptions, RolldownOutput } from 'rolldown'
import { assert, describe, expect, test } from 'vitest'
import type { BuildOptions } from '../../build'
import { build } from '../../build'
import type { Plugin } from '../../plugin'

async function buildDiamond(
  options: BuildOptions = {},
  overrides: Record<string, string> = {},
  plugins: Plugin[] = [],
  chunkFileNames: OutputOptions['chunkFileNames'] = 'chunks/[name].js',
) {
  const modules: Record<string, string> = {
    'entry.js':
      "Promise.all([import('r1.js'), import('r2.js')]).then(console.log)",
    'r1.js':
      "import { b } from 'b.js'; import { a } from 'a.js'; export const r1 = [b(), a()]",
    'r2.js': "import { a } from 'a.js'; export const r2 = a()",
    'a.js': "import { b } from 'b.js'; export const a = () => b()",
    'b.js': "import 'c.js'; export const b = () => globalThis.leaf",
    'c.js': 'globalThis.leaf = true',
    ...overrides,
  }
  const result = (await build({
    configFile: false,
    logLevel: 'silent',
    build: {
      write: false,
      minify: false,
      rolldownOptions: {
        input: 'entry.js',
        preserveEntrySignatures: options.lib ? 'allow-extension' : undefined,
        output: {
          chunkFileNames,
          codeSplitting: {
            includeDependenciesRecursively: false,
            groups: ['a', 'b', 'c', 'd', 'style'].map((name) => ({
              name,
              test: (id: string) =>
                id === '/' + name + (name === 'style' ? '.css' : '.js'),
            })),
          },
        },
      },
      ...options,
    },
    plugins: [
      ...plugins,
      {
        name: 'diamond',
        resolveId(id) {
          if (Object.hasOwn(modules, id)) return '/' + id
        },
        load(id) {
          return modules[id.slice(1)]
        },
      },
    ],
  })) as RolldownOutput | RolldownOutput[]
  const { output } = Array.isArray(result) ? result[0] : result
  return Object.fromEntries(
    output
      .filter((chunk): chunk is OutputChunk => chunk.type === 'chunk')
      .map((chunk) => [chunk.name, chunk]),
  )
}

describe('concurrent dynamic imports on Safari 16 (#24527)', () => {
  test('waits for the side-effect-only leaf independently of the cached branch', async () => {
    const { r1, r2, a, b, c } = await buildDiamond()
    expect(r1.imports).toStrictEqual([b.fileName, a.fileName])
    expect(a.imports).toStrictEqual([b.fileName])
    expect(b.imports).toStrictEqual([c.fileName])
    expect(r2.imports).toStrictEqual([a.fileName, c.fileName])
    expect(r2.code).toMatch(/import\s*["']\.\/c\.js["']/)
  })

  for (const [target, affected] of [
    ['es2023', true],
    ['es2024', false],
    ['esnext', false],
    [false, false],
    ['firefox114', false],
  ] as const) {
    test('respects build.target ' + target, async () => {
      const { r2, c } = await buildDiamond({ target })
      expect(r2.imports.includes(c.fileName)).toBe(affected)
    })
  }

  test('checks the whole browser list and leaves the helper unchanged', async () => {
    const modern = await buildDiamond({ target: ['safari17', 'ios17'] })
    const mixed = await buildDiamond({ target: ['chrome120', 'ios16.7'] })
    expect(modern.r2.imports).toStrictEqual([modern.a.fileName])
    expect(modern.r2.code).not.toContain('c.js')
    expect(mixed.r2.imports).toContain(mixed.c.fileName)
    expect(mixed.entry.code).toBe(modern.entry.code)
  })

  test('keeps the original graph when there is no second path to b', async () => {
    const { r1, r2, a } = await buildDiamond(
      {},
      {
        'r1.js': "import { a } from 'a.js'; export const r1 = a()",
      },
    )
    expect(r1.imports).toStrictEqual([a.fileName])
    expect(r2.imports).toStrictEqual([a.fileName])
  })

  test('keeps unrelated dynamic imports independent', async () => {
    const { r1, r2 } = await buildDiamond(
      {},
      {
        'r2.js': "export const r2 = 'independent'",
      },
    )
    expect(r1.imports).toStrictEqual(['chunks/b.js', 'chunks/a.js'])
    expect(r2.imports).toStrictEqual([])
  })

  test('protects deeper dependencies with JS preloading disabled', async () => {
    const { r2, a, c, d } = await buildDiamond(
      { modulePreload: false, target: 'safari16.4' },
      {
        'b.js': "import { c } from 'c.js'; export const b = () => c",
        'c.js': "import 'd.js'; export const c = globalThis.leaf",
        'd.js': 'globalThis.leaf = true',
      },
    )
    expect(r2.imports).toStrictEqual([a.fileName, c.fileName, d.fileName])
    expect(r2.code.indexOf('a.js')).toBeLessThan(r2.code.indexOf('d.js'))
  })

  test('does not duplicate a direct import or change its order', async () => {
    const { r2, c, a } = await buildDiamond(
      {},
      {
        'r2.js':
          "import 'c.js'; import { a } from 'a.js'; export const r2 = a()",
      },
    )
    expect(r2.imports).toStrictEqual([c.fileName, a.fileName])
    expect(r2.code.match(/c\.js/g)).toHaveLength(1)
  })

  test('covers a manual chunk used as both a static and dynamic import', async () => {
    const { a, b, c } = await buildDiamond(
      {},
      {
        'entry.js':
          "Promise.all([import('r1.js'), import('a.js')]).then(console.log)",
      },
    )
    expect(a.imports).toStrictEqual([b.fileName, c.fileName])
    expect(a.code).toContain('./c.js')
  })

  const threeRoutes = {
    'entry.js':
      "Promise.all([import('r1.js'), import('r2.js'), import('r3.js')]).then(console.log)",
    'r3.js': "import { a } from 'a.js'; export const r3 = a()",
  }

  test('shares the extra import across routes whose only dependency is a', async () => {
    const { r2, r3, a, b, c } = await buildDiamond({}, threeRoutes)
    expect(a.imports).toStrictEqual([b.fileName, c.fileName])
    expect(a.code).toContain('./c.js')
    for (const route of [r2, r3]) {
      expect(route.imports).toStrictEqual([a.fileName])
      expect(route.code).not.toContain('c.js')
    }
  })

  test('keeps the extra imports on the routes when a belongs to a cycle', async () => {
    const { r2, r3, a, b, c } = await buildDiamond(
      {},
      {
        ...threeRoutes,
        'b.js':
          "import { a } from 'a.js'; import 'c.js'; export const b = () => a && globalThis.leaf",
      },
    )
    expect(a.imports).toStrictEqual([b.fileName])
    expect(r2.imports).toStrictEqual([a.fileName, c.fileName])
    expect(r3.imports).toStrictEqual([a.fileName, c.fileName])
  })

  test('does not import a CSS-only chunk that will be removed', async () => {
    const { r2, a, c } = await buildDiamond(
      {},
      {
        'b.js':
          "import 'style.css'; import 'c.js'; export const b = () => globalThis.leaf",
        'style.css': 'html { color: green }',
      },
    )
    expect(r2.imports).toStrictEqual([a.fileName, c.fileName])
    expect(r2.code).not.toContain('style.js')
  })

  test('does not change server output', async () => {
    const { r2, a } = await buildDiamond({ ssr: true, target: 'safari16.4' })
    expect(r2.imports).toStrictEqual([a.fileName])
    expect(r2.code).not.toContain('c.js')
  })

  test('keeps the order of side effects in a cycle through the entry', async () => {
    const { a, b, r2 } = await buildDiamond(
      {},
      {
        'entry.js':
          "Promise.all([import('r1.js'), import('a.js'), import('r2.js')]).then(console.log)",
        'b.js':
          "import { a } from 'a.js'; import 'c.js'; export const b = () => a && globalThis.leaf",
      },
    )
    expect(a.imports).toStrictEqual([b.fileName])
    expect(a.code).not.toContain('c.js')
    expect(r2.code).toContain('c.js')
  })

  test('uses one rewritten URL across different chunk directories', async () => {
    let calls = 0
    const { r2, b } = await buildDiamond(
      {},
      {},
      [
        {
          name: 'versioned-leaf',
          renderBuiltUrl(url, { type }) {
            if (
              type === 'static-import' &&
              url.type === 'url' &&
              'pathname' in url.value &&
              url.value.pathname === './c.js'
            ) {
              assert(url.value.searchParams)
              url.value.searchParams.set('v', String(++calls))
            }
            return url
          },
        },
      ],
      ({ name }) =>
        name === 'r2' ? 'routes/nested/[name].js' : 'chunks/[name].js',
    )
    expect(calls).toBe(1)
    expect(b.code).toContain('./c.js?v=1')
    expect(r2.code).toContain('../../chunks/c.js?v=1')
  })

  test('leaves a library build unchanged', async () => {
    const { r2, a } = await buildDiamond({
      target: 'safari16.4',
      lib: { entry: 'entry.js', formats: ['es'], fileName: 'entry' },
    })
    expect(r2.imports).toStrictEqual([a.fileName])
    expect(r2.code).not.toContain('c.js')
  })

  test('reuses the final URL when a hook depends on the original importer', async () => {
    const { r2, b, c } = await buildDiamond(
      { minify: true, sourcemap: true },
      {},
      [
        {
          name: 'versioned-chunks',
          renderBuiltUrl(url, { type, hostId }) {
            if (
              type === 'static-import' &&
              url.type === 'url' &&
              'pathname' in url.value &&
              url.value.pathname?.includes('c-')
            ) {
              assert(url.value.searchParams)
              url.value.searchParams.set('from', hostId.split('/').pop()!)
            }
            return url
          },
        },
      ],
      'chunks/[name]-[hash].js',
    )
    const url =
      c.fileName.split('/').pop() + '?from=' + b.fileName.split('/').pop()
    expect(b.code).toContain(url)
    expect(r2.code).toContain(url)
    expect(r2.imports).toContain(c.fileName)
    expect(r2.map?.sources.some((source) => source?.includes('r2.js'))).toBe(
      true,
    )
  })
})
