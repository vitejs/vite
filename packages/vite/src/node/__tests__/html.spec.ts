import fsp from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  OutputAsset,
  OutputBundle,
  OutputChunk,
  RolldownOptions,
  RolldownOutput,
} from 'rolldown'
import { describe, expect, onTestFinished, test } from 'vitest'
import { PartialEnvironment } from '../baseEnvironment'
import { build } from '../build'
import { resolveConfig } from '../config'
import { initEsModuleLexer, parseWithEsModuleLexer } from '../es-module-lexer'
import { buildHtmlPlugin, getCssFilesForChunk } from '../plugins/html'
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

describe('stylesheet links in declarative shadow DOM templates', () => {
  const shadowHtml = (links: string, extraBody = '') => `<!doctype html>
<html>
  <head></head>
  <body>
    <div id="host">
      <template shadowrootmode="open">
        ${links}
        <p>inside shadow</p>
      </template>
    </div>
    ${extraBody}
  </body>
</html>
`

  async function buildShadowProject(
    files: Record<string, string>,
    getBuildOptions: (root: string) => {
      rolldownOptions?: RolldownOptions
    } = () => ({}),
  ) {
    const root = await fsp.realpath(
      await fsp.mkdtemp(join(tmpdir(), 'vite-shadow-css-')),
    )
    onTestFinished(() => fsp.rm(root, { recursive: true, force: true }))
    await Promise.all(
      Object.entries(files).map(([name, source]) =>
        fsp.writeFile(join(root, name), source),
      ),
    )
    const result = (await build({
      root,
      configFile: false,
      logLevel: 'silent',
      build: {
        write: false,
        assetsInlineLimit: 0,
        cssMinify: false,
        modulePreload: false,
        ...getBuildOptions(root),
      },
    })) as RolldownOutput
    const html = result.output.find(
      (output): output is OutputAsset =>
        output.type === 'asset' && output.fileName === 'index.html',
    )
    return { result, root, htmlSource: String(html?.source ?? '') }
  }

  function getShadowHrefs(htmlSource: string) {
    const templateHtml =
      /<template shadowrootmode="open">([\s\S]*?)<\/template>/.exec(
        htmlSource,
      )?.[1] ?? ''
    return [
      ...templateHtml.matchAll(/<link rel="stylesheet" href="([^"]+)"/g),
    ].map((match) => match[1])
  }

  function findAssetForHref(result: RolldownOutput, href: string) {
    const fileName = href.split(/[?#]/)[0].replace(/^\//, '')
    return result.output.find(
      (output): output is OutputAsset =>
        output.type === 'asset' && output.fileName === fileName,
    )
  }

  test('keeps the link inside the template and emits a processed CSS asset (#23981)', async () => {
    const { result, htmlSource } = await buildShadowProject({
      'index.html': shadowHtml('<link rel="stylesheet" href="./shadow.css" />'),
      'shadow.css': `@import './base.css';
:host { color: red; background: url(./pixel.svg); }
`,
      'base.css': `p { color: blue; }
`,
      'pixel.svg': `<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"></svg>
`,
    })

    const headHtml = /<head>([\s\S]*?)<\/head>/.exec(htmlSource)?.[1] ?? ''
    expect(headHtml).not.toContain('rel="stylesheet"')
    expect(htmlSource).not.toContain('__VITE_SHADOW_CSS__')

    const hrefs = getShadowHrefs(htmlSource)
    expect(hrefs).toHaveLength(1)
    const linkHref = hrefs[0]

    const cssAsset = findAssetForHref(result, linkHref)
    expect(cssAsset).toBeDefined()
    expect(linkHref).toBe('/' + cssAsset!.fileName)
    expect(String(cssAsset!.source)).toContain(':host')
    expect(String(cssAsset!.source)).toContain('p {')
    expect(String(cssAsset!.source)).toMatch(
      /url\(\/assets\/pixel-[\w-]+\.svg\)/,
    )

    // the hidden chunk used to process the CSS should not be emitted
    expect(
      result.output.filter((output) => output.type === 'chunk'),
    ).toStrictEqual([])
  })

  test('does not clash with `?url` CSS imports or inputs', async () => {
    const { result, htmlSource } = await buildShadowProject(
      {
        'index.html': shadowHtml(
          '<link rel="stylesheet" href="./shadow.css" />',
          '<script type="module" src="/main.js"></script>',
        ),
        'main.js': `import url from './shadow.css?url'
console.log(url)
`,
        'shadow.css': `:host { color: red; }
`,
      },
      (root) => ({
        rolldownOptions: {
          input: {
            index: join(root, 'index.html'),
            cssUrl: `${normalizePath(join(root, 'shadow.css'))}?url`,
          },
        },
      }),
    )

    expect(htmlSource).not.toContain('__VITE_SHADOW_CSS__')
    const hrefs = getShadowHrefs(htmlSource)
    expect(hrefs).toHaveLength(1)
    const cssAsset = findAssetForHref(result, hrefs[0])
    expect(cssAsset).toBeDefined()
    expect(String(cssAsset!.source)).toContain(':host')

    const chunks = result.output.filter(
      (output): output is OutputChunk => output.type === 'chunk',
    )
    // the user-provided entry chunk is preserved
    expect(
      chunks.some(
        (chunk) =>
          chunk.facadeModuleId?.endsWith('shadow.css?url') && chunk.isEntry,
      ),
    ).toBe(true)
    // internal chunks are removed and no placeholder leaks into JS
    expect(
      chunks.some((chunk) =>
        chunk.facadeModuleId?.startsWith('\0vite-shadow-css:'),
      ),
    ).toBe(false)
    expect(
      chunks.every((chunk) => !chunk.code.includes('__VITE_SHADOW_CSS__')),
    ).toBe(true)
    expect(
      chunks.some((chunk) => chunk.code.includes('/' + cssAsset!.fileName)),
    ).toBe(true)
  })

  test('links the template to its own CSS asset when the CSS references another CSS file', async () => {
    const { result, htmlSource } = await buildShadowProject({
      'index.html': shadowHtml('<link rel="stylesheet" href="./shadow.css" />'),
      'shadow.css': `:host { color: red; background: url(./other.css); }
`,
      'other.css': `p { color: blue; }
`,
    })

    expect(htmlSource).not.toContain('__VITE_SHADOW_CSS__')
    const hrefs = getShadowHrefs(htmlSource)
    expect(hrefs).toHaveLength(1)
    const cssAsset = findAssetForHref(result, hrefs[0])
    expect(cssAsset).toBeDefined()
    expect(cssAsset!.fileName).toMatch(/^assets\/shadow-/)
    expect(String(cssAsset!.source)).toContain(':host')
    expect(String(cssAsset!.source)).toMatch(
      /url\(\/assets\/other-[\w-]+\.css\)/,
    )
  })

  test('preserves query strings and hashes and handles multiple links', async () => {
    const { result, htmlSource } = await buildShadowProject({
      'index.html': shadowHtml(
        '<link rel="stylesheet" href="./shadow.css?v=1&amp;lang=en#top" />\n' +
          '        <link rel="stylesheet" href="./shadow.css?v=2#bottom" />',
      ),
      'shadow.css': `:host { color: red; }
`,
    })

    expect(htmlSource).not.toContain('__VITE_SHADOW_CSS__')
    const hrefs = getShadowHrefs(htmlSource)
    expect(hrefs).toHaveLength(2)
    expect(hrefs[0]).toMatch(
      /^\/assets\/shadow-[\w-]+\.css\?v=1&amp;lang=en#top$/,
    )
    expect(hrefs[1]).toMatch(/^\/assets\/shadow-[\w-]+\.css\?v=2#bottom$/)
    expect(findAssetForHref(result, hrefs[0])).toBeDefined()
    expect(findAssetForHref(result, hrefs[1])).toBeDefined()
    expect(
      result.output.filter((output) => output.type === 'chunk'),
    ).toStrictEqual([])
  })
})
