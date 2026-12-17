import { parse } from 'parse5'
import type { OutputBundle, OutputChunk } from 'rolldown'
import { describe, expect, test, vi } from 'vitest'
import { PartialEnvironment } from '../baseEnvironment'
import { resolveConfig } from '../config'
import { initEsModuleLexer, parseWithEsModuleLexer } from '../es-module-lexer'
import type { MinimalPluginContextWithoutEnvironment } from '../plugin'
import {
  applyHtmlTransforms,
  buildHtmlPlugin,
  getCssFilesForChunk,
  postImportMapHook,
} from '../plugins/html'
import { normalizePath } from '../utils'

test('buildHtmlPlugin escapes HTML proxy imports', async () => {
  await initEsModuleLexer()

  const config = await resolveConfig(
    { configFile: false, build: { modulePreload: false } },
    'build',
  )
  const plugin = buildHtmlPlugin(config)
  const environment = new PartialEnvironment('client', config)
  const id = normalizePath(`${config.root}/index'"\n.html`)

  const html = `
    <script type="module">console.log("hello")</script>
    <div style="background: url(./image.png)"></div>
    <style>body { color: red }</style>
  `
  // @ts-expect-error transform.handler should exist
  const result = await plugin.transform.handler.call({ environment }, html, id)
  const [imports] = parseWithEsModuleLexer(result.code)
  expect(imports.map((specifier) => specifier.specifier)).toStrictEqual([
    `${id}?html-proxy&index=0.js`,
    `${id}?html-proxy&inline-css&style-attr&index=1.css`,
    `${id}?html-proxy&inline-css&index=2.css`,
  ])
})

function createChunk(
  fileName: string,
  imports: string[],
  importedCss: string[],
): OutputChunk {
  return {
    type: 'chunk',
    fileName,
    imports,
    viteMetadata: { importedCss: new Set(importedCss) },
  } as unknown as OutputChunk
}

function createBundle(...chunks: OutputChunk[]): OutputBundle {
  const bundle: Record<string, OutputChunk> = {}
  for (const chunk of chunks) {
    bundle[chunk.fileName] = chunk
  }
  return bundle as unknown as OutputBundle
}

describe('getCssFilesForChunk', () => {
  test('single chunk with own CSS', () => {
    const chunk = createChunk('entry.js', [], ['style.css'])
    const bundle = createBundle(chunk)
    const cache = new Map<OutputChunk, string[]>()
    expect(getCssFilesForChunk(chunk, bundle, cache)).toStrictEqual([
      'style.css',
    ])
  })

  test('chunk with no CSS returns empty array', () => {
    const chunk = createChunk('entry.js', [], [])
    const bundle = createBundle(chunk)
    const cache = new Map<OutputChunk, string[]>()
    expect(getCssFilesForChunk(chunk, bundle, cache)).toStrictEqual([])
  })

  test('imported chunk CSS comes before own CSS', () => {
    const dep = createChunk('dep.js', [], ['dep.css'])
    const entry = createChunk('entry.js', ['dep.js'], ['entry.css'])
    const bundle = createBundle(entry, dep)
    const cache = new Map<OutputChunk, string[]>()
    expect(getCssFilesForChunk(entry, bundle, cache)).toStrictEqual([
      'dep.css',
      'entry.css',
    ])
  })

  test('deep import chain preserves order', () => {
    const c = createChunk('c.js', [], ['c.css'])
    const b = createChunk('b.js', ['c.js'], ['b.css'])
    const a = createChunk('a.js', ['b.js'], ['a.css'])
    const bundle = createBundle(a, b, c)
    const cache = new Map<OutputChunk, string[]>()
    expect(getCssFilesForChunk(a, bundle, cache)).toStrictEqual([
      'c.css',
      'b.css',
      'a.css',
    ])
  })

  test('cache is populated and used on second call', () => {
    const dep = createChunk('dep.js', [], ['dep.css'])
    const entry = createChunk('entry.js', ['dep.js'], ['entry.css'])
    const bundle = createBundle(entry, dep)
    const cache = new Map<OutputChunk, string[]>()

    const result = getCssFilesForChunk(entry, bundle, cache)
    expect(result).toStrictEqual(['dep.css', 'entry.css'])
    expect(cache.has(dep)).toBe(true)
    expect(cache.has(entry)).toBe(true)

    expect(getCssFilesForChunk(entry, bundle, cache)).toStrictEqual(result)
  })

  test('shared dependency CSS is output for each entry point', () => {
    const shared = createChunk('shared.js', [], ['shared.css'])
    const entryA = createChunk('a.js', ['shared.js'], ['a.css'])
    const entryB = createChunk('b.js', ['shared.js'], ['b.css'])
    const bundle = createBundle(entryA, entryB, shared)
    const cache = new Map<OutputChunk, string[]>()
    expect(getCssFilesForChunk(entryA, bundle, cache)).toStrictEqual([
      'shared.css',
      'a.css',
    ])
    expect(getCssFilesForChunk(entryB, bundle, cache)).toStrictEqual([
      'shared.css',
      'b.css',
    ])
  })

  test('diamond dependency deduplicates CSS and preserves order', () => {
    //   A
    //  / \
    // B   C
    //  \ /
    //   D
    const d = createChunk('d.js', [], ['d.css'])
    const b = createChunk('b.js', ['d.js'], ['b.css'])
    const c = createChunk('c.js', ['d.js'], ['c.css'])
    const a = createChunk('a.js', ['b.js', 'c.js'], ['a.css'])
    const bundle = createBundle(a, b, c, d)
    const cache = new Map<OutputChunk, string[]>()
    expect(getCssFilesForChunk(a, bundle, cache)).toStrictEqual([
      'd.css',
      'b.css',
      'c.css',
      'a.css',
    ])
  })

  test('multiple shared dependencies with different CSS', () => {
    const shared1 = createChunk('shared1.js', [], ['shared1.css'])
    const shared2 = createChunk('shared2.js', [], ['shared2.css'])
    const entryA = createChunk('a.js', ['shared1.js', 'shared2.js'], ['a.css'])
    const entryB = createChunk('b.js', ['shared2.js', 'shared1.js'], ['b.css'])
    const bundle = createBundle(entryA, entryB, shared1, shared2)
    const cache = new Map<OutputChunk, string[]>()
    expect(getCssFilesForChunk(entryA, bundle, cache)).toStrictEqual([
      'shared1.css',
      'shared2.css',
      'a.css',
    ])
    expect(getCssFilesForChunk(entryB, bundle, cache)).toStrictEqual([
      'shared2.css',
      'shared1.css',
      'b.css',
    ])
  })

  test('cache from one entry does not corrupt results for another with overlapping subgraph', () => {
    //        entryA        entryB
    //       /      \          |
    //    mid1     mid2      mid2
    //      |       |          |
    //    leaf    shared     shared
    const shared = createChunk('shared.js', [], ['shared.css'])
    const leaf = createChunk('leaf.js', [], ['leaf.css'])
    const mid1 = createChunk('mid1.js', ['leaf.js'], ['mid1.css'])
    const mid2 = createChunk('mid2.js', ['shared.js'], ['mid2.css'])
    const entryA = createChunk('a.js', ['mid1.js', 'mid2.js'], ['a.css'])
    const entryB = createChunk('b.js', ['mid2.js'], ['b.css'])
    const bundle = createBundle(entryA, entryB, mid1, mid2, leaf, shared)
    const cache = new Map<OutputChunk, string[]>()
    expect(getCssFilesForChunk(entryA, bundle, cache)).toStrictEqual([
      'leaf.css',
      'mid1.css',
      'shared.css',
      'mid2.css',
      'a.css',
    ])
    expect(getCssFilesForChunk(entryB, bundle, cache)).toStrictEqual([
      'shared.css',
      'mid2.css',
      'b.css',
    ])
  })

  test('cached chunk does not lose CSS that was already in seenCss during first entry (#21298)', () => {
    // entry  → chunk1 (chunk1.css, chunk-shared.css)
    //        → chunk2 (chunk2.css, chunk-shared.css)
    // entry2 → chunk2
    const chunk1 = createChunk(
      'chunk1.js',
      [],
      ['chunk1.css', 'chunk-shared.css'],
    )
    const chunk2 = createChunk(
      'chunk2.js',
      [],
      ['chunk2.css', 'chunk-shared.css'],
    )
    const entry = createChunk(
      'entry.js',
      ['chunk1.js', 'chunk2.js'],
      ['entry.css'],
    )
    const entry2 = createChunk('entry2.js', ['chunk2.js'], ['entry2.css'])
    const bundle = createBundle(entry, entry2, chunk1, chunk2)
    const cache = new Map<OutputChunk, string[]>()

    expect(getCssFilesForChunk(entry, bundle, cache)).toStrictEqual([
      'chunk1.css',
      'chunk-shared.css',
      'chunk2.css',
      'entry.css',
    ])
    expect(getCssFilesForChunk(entry2, bundle, cache)).toStrictEqual([
      'chunk2.css',
      'chunk-shared.css',
      'entry2.css',
    ])
  })

  test('dirty leaf chunk CSS is not lost through cached parent (#21298 edge case)', () => {
    //  entry1 → other (shared.css)
    //         → mid   → leaf (shared.css, leaf.css)
    //  entry2 → mid   → leaf (shared.css, leaf.css)
    const leaf = createChunk('leaf.js', [], ['shared.css', 'leaf.css'])
    const mid = createChunk('mid.js', ['leaf.js'], ['mid.css'])
    const other = createChunk('other.js', [], ['shared.css'])
    const entry1 = createChunk(
      'entry1.js',
      ['other.js', 'mid.js'],
      ['entry1.css'],
    )
    const entry2 = createChunk('entry2.js', ['mid.js'], ['entry2.css'])
    const bundle = createBundle(entry1, entry2, other, mid, leaf)
    const cache = new Map<OutputChunk, string[]>()

    expect(getCssFilesForChunk(entry1, bundle, cache)).toStrictEqual([
      'shared.css',
      'leaf.css',
      'mid.css',
      'entry1.css',
    ])
    // entry2 must still get shared.css via leaf, even though mid's cache
    // was built while shared.css was already seen
    expect(getCssFilesForChunk(entry2, bundle, cache)).toStrictEqual([
      'shared.css',
      'leaf.css',
      'mid.css',
      'entry2.css',
    ])
  })

  test('chunk reached through an import cycle is not cached with a partial list (#23628)', () => {
    //   index        dashboard
    //     |              |
    //   shared  <-->  feature
    const shared = createChunk('shared.js', ['feature.js'], ['shared.css'])
    const feature = createChunk('feature.js', ['shared.js'], ['feature.css'])
    const index = createChunk('index.js', ['shared.js'], ['index.css'])
    const dashboard = createChunk(
      'dashboard.js',
      ['feature.js'],
      ['dashboard.css'],
    )
    const bundle = createBundle(index, dashboard, shared, feature)
    const cache = new Map<OutputChunk, string[]>()
    expect(getCssFilesForChunk(index, bundle, cache)).toStrictEqual([
      'feature.css',
      'shared.css',
      'index.css',
    ])
    expect(getCssFilesForChunk(dashboard, bundle, cache)).toStrictEqual([
      'shared.css',
      'feature.css',
      'dashboard.css',
    ])
  })

  test('circular imports do not cause infinite loop', () => {
    const a = createChunk('a.js', ['b.js'], ['a.css'])
    const b = createChunk('b.js', ['a.js'], ['b.css'])
    const bundle = createBundle(a, b)
    const cache = new Map<OutputChunk, string[]>()
    expect(getCssFilesForChunk(a, bundle, cache)).toStrictEqual([
      'b.css',
      'a.css',
    ])
  })
})

describe('postImportMapHook with build.chunkImportMap', () => {
  const importMapTag = '<script type="importmap">{"imports":{}}</script>'

  async function transform(
    html: string,
    {
      cspNonce,
      importMap = '{"imports":{}}',
      warn = vi.fn(),
    }: { cspNonce?: string; importMap?: string; warn?: () => void } = {},
  ) {
    const config = await resolveConfig(
      {
        configFile: false,
        html: { cspNonce },
        build: { chunkImportMap: true },
      },
      'build',
    )
    const bundle = {
      'importmap.json': {
        type: 'asset',
        fileName: 'importmap.json',
        source: importMap,
      },
    } as unknown as OutputBundle
    return postImportMapHook(config).call(
      { warn } as unknown as MinimalPluginContextWithoutEnvironment,
      html,
      { path: '/index.html', filename: '/index.html', bundle },
    ) as string
  }

  test('injects at the end of head when there is no module script', async () => {
    const html = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>Classic</title>
  </head>
</html>`
    expect(await transform(html)).toBe(`<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>Classic</title>
    ${importMapTag}
  </head>
</html>`)
  })

  for (const html of [
    '<!-- generated -->\n<!DOCTYPE html>\n<head><title>Classic</title></head>',
    '<!doctype html>\n<title>Classic</title>\n<body><p>Classic</p></body>',
    '<!doctype html>\n<html lang="en">\n<p>Classic</p>\n</html>',
    '<!doctype html>\n<p>Classic</p>',
    '<!DOCTYPE html SYSTEM "about:legacy-compat">\n<p>Classic</p>',
  ]) {
    test(`keeps standards mode: ${JSON.stringify(html)}`, async () => {
      const result = await transform(html)
      expect(result).toContain(importMapTag)
      expect(parse(result).mode).toBe('no-quirks')
    })
  }

  test('keeps $ patterns in the import map and nonce', async () => {
    const importMap = `{"imports":{"/$'$&/a-1.js":"/$'$&/a-2.js"}}`
    const tag = `<script type="importmap" nonce="$$CSP_NONCE$$">${importMap}</script>`
    for (const html of ['<html><p>Classic</p></html>', '<!doctype html>']) {
      expect(
        await transform(html, { cspNonce: '$$CSP_NONCE$$', importMap }),
      ).toContain(tag)
    }
  })

  test('warns when the page has its own import map and no module script', async () => {
    const warn = vi.fn()
    const html = `<head>
  <script type="importmap">{"imports":{"/foo":"/bar"}}</script>
</head>`
    expect(await transform(html, { warn })).toBe(`<head>
  <script type="importmap">{"imports":{"/foo":"/bar"}}</script>
  ${importMapTag}
</head>`)
    expect(warn).toHaveBeenCalledOnce()
  })

  test('injects before a modulepreload link without a module script', async () => {
    const html = `<head>
  <link rel="modulepreload" href="/index.js">
</head>`
    expect(await transform(html)).toBe(`<head>
${importMapTag}
  <link rel="modulepreload" href="/index.js">
</head>`)
  })
})

test('applyHtmlTransforms keeps $ patterns in tags injected without body', async () => {
  const html = await applyHtmlTransforms(
    '<html><p>Classic</p></html>',
    [() => [{ tag: 'script', children: "$'$&", injectTo: 'body' }]],
    {} as MinimalPluginContextWithoutEnvironment,
    { path: '/index.html', filename: '/index.html' },
  )
  expect(html).toContain("<script>$'$&</script>")
})
