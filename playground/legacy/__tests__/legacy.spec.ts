import { describe, expect, test } from 'vitest'
import {
  findAssetFile,
  getColor,
  isBuild,
  isBundled,
  isBundledDev,
  listAssets,
  page,
  readFile,
  readManifest,
} from '~utils'

test('should load the worker', async () => {
  await expect.poll(() => page.textContent('.worker-message')).toMatch('module')
})

test('should work', async () => {
  await expect.poll(() => page.textContent('#app')).toMatch('Hello')
})

test('import.meta.env.LEGACY', async () => {
  await expect
    .poll(() => page.textContent('#env'))
    .toMatch(isBuild ? 'true' : 'false')
  await expect.poll(() => page.textContent('#env-equal')).toMatch('true')
})

// https://github.com/vitejs/vite/issues/3400
test('transpiles down iterators correctly', async () => {
  await expect.poll(() => page.textContent('#iterators')).toMatch('hello')
})

test('async generator', async () => {
  await expect
    .poll(() => page.textContent('#async-generator'))
    .toMatch('[0,1,2]')
})

test('wraps with iife', async () => {
  await expect
    .poll(() => page.textContent('#babel-helpers'))
    .toMatch('exposed babel helpers: false')
})

test('generates assets', async () => {
  await expect
    .poll(() => page.textContent('#assets'))
    .toMatch(
      isBuild
        ? [
            'index: text/html',
            'index-legacy: text/html',
            'chunk-async: text/html',
            'chunk-async-legacy: text/html',
            'immutable-chunk: text/javascript',
            'immutable-chunk-legacy: text/javascript',
            'polyfills-legacy: text/html',
          ].join('\n')
        : isBundledDev
          ? [
              // bundled dev serves the entry at /assets/index.js. That name
              // has no hash, so the request finds it and gets JavaScript.
              // Legacy chunks do not exist at all, because the legacy plugin
              // only runs on build.
              // Every other chunk name has a hash. A request for the plain
              // name finds nothing and falls back to index.html.
              // `immutable-chunk` gets a hash here too, because the dev bundle
              // ignores `build.rolldownOptions.output` naming. Whether it
              // should ignore it is still undecided (vitejs/vite#23028).
              'index: text/javascript',
              'index-legacy: text/html',
              'chunk-async: text/html',
              'chunk-async-legacy: text/html',
              'immutable-chunk: text/html',
              'immutable-chunk-legacy: text/html',
              'polyfills-legacy: text/html',
            ].join('\n')
          : [
              'index: text/html',
              'index-legacy: text/html',
              'chunk-async: text/html',
              'chunk-async-legacy: text/html',
              'immutable-chunk: text/html',
              'immutable-chunk-legacy: text/html',
              'polyfills-legacy: text/html',
            ].join('\n'),
    )
})

test('correctly emits styles', async () => {
  expect(await getColor('#app')).toBe('red')
})

// dynamic import css
test('should load dynamic import with css', async () => {
  await page.click('#dynamic-css-button')
  await expect.poll(() => getColor('#dynamic-css')).toBe('red')
})

test('asset url', async () => {
  expect(await page.textContent('#asset-path')).toMatch(
    isBundled ? /\/assets\/vite-[-\w]+\.svg/ : '/vite.svg',
  )
})

describe.runIf(isBuild)('build', () => {
  test('renderBuiltUrl rewrites script URLs injected by the legacy plugin', () => {
    const html = readFile('dist/nested/index.html')

    expect(html).toMatch(
      /src="\.\.\/assets\/polyfills-[-\w]{8}\.js\?from=nested%2Findex\.html"/,
    )
    expect(html).toMatch(
      /src="\.\.\/assets\/polyfills-legacy-[-\w]{8}\.js\?from=nested%2Findex\.html"/,
    )
    expect(html).toMatch(
      /data-src="\.\.\/assets\/[^"/]+-legacy-[-\w]{8}\.js\?from=nested%2Findex\.html"/,
    )
  })

  test('should generate correct manifest', async () => {
    const manifest = readManifest()
    // legacy polyfill
    expect(manifest['../../vite/legacy-polyfills-legacy']).toBeDefined()
    expect(manifest['../../vite/legacy-polyfills-legacy'].src).toBe(
      '../../vite/legacy-polyfills-legacy',
    )
    expect(manifest['custom0-legacy.js'].file).toMatch(
      /chunk-X-legacy\.[-\w]{8}.js/,
    )
    expect(manifest['custom1-legacy.js'].file).toMatch(
      /chunk-X-legacy-[-\w]{8}.js/,
    )
    expect(manifest['custom2-legacy.js'].file).toMatch(
      /chunk-X-legacy[-\w]{8}.js/,
    )
    // modern polyfill
    expect(manifest['../../vite/legacy-polyfills']).toBeDefined()
    expect(manifest['../../vite/legacy-polyfills'].src).toBe(
      '../../vite/legacy-polyfills',
    )
  })

  test('should minify legacy chunks', async () => {
    // This is a ghetto heuristic, but Oxc output seems to reliably include
    // this code
    const terserPattern = /,function\(e,/

    expect(findAssetFile(/chunk-async-legacy/)).toMatch(terserPattern)
    expect(findAssetFile(/chunk-async(?!-legacy)/)).not.toMatch(terserPattern)
    expect(findAssetFile(/immutable-chunk-legacy/)).toMatch(terserPattern)
    expect(findAssetFile(/immutable-chunk(?!-legacy)/)).not.toMatch(
      terserPattern,
    )
    expect(findAssetFile(/index-legacy/)).toMatch(terserPattern)
    expect(findAssetFile(/index(?!-legacy)/)).not.toMatch(terserPattern)
    expect(findAssetFile(/polyfills-legacy/)).toMatch(terserPattern)
  })

  test('should not use newer syntax when minifying legacy chunks', () => {
    // The playground targets IE 11, so babel lowers the legacy chunks to ES5.
    // The minifier must not reintroduce syntax newer than its `es2015` compress
    // target: `try {} catch (e) {}` must not be collapsed to `try {} catch {}`
    // (ES2019) and optional chaining (ES2020) must not appear.
    const mainLegacyChunk = findAssetFile(/chunk-main-legacy/)
    expect(mainLegacyChunk).toMatch(/catch\s*\(/)
    expect(mainLegacyChunk).not.toMatch(/catch\s*\{/)
    expect(mainLegacyChunk).not.toMatch(/\w\?\.\w/)
  })

  test('minifies CSS for the IE 11 target', () => {
    const { file } = readManifest()['style.css']
    expect(readFile(`dist/${file}`)).toContain('-ms-user-select:none')
  })

  test('includes structuredClone polyfill which is supported after core-js v3', () => {
    expect(findAssetFile(/polyfills-legacy/)).toMatch('`structuredClone`')
    expect(findAssetFile(/polyfills-[-\w]{8}\./)).toMatch('`structuredClone`')
  })

  test('should generate legacy sourcemap file', async () => {
    expect(listAssets()).toContainEqual(
      expect.stringMatching(/chunk-main-legacy\.[-\w]{8}\.js\.map$/),
    )
    expect(listAssets()).toContainEqual(
      expect.stringMatching(/polyfills-legacy-[-\w]{8}\.js\.map$/),
    )
    // also for modern polyfills
    expect(listAssets()).toContainEqual(
      expect.stringMatching(/polyfills-[-\w]{8}\.js\.map$/),
    )
  })

  test('should have only modern entry files guarded', async () => {
    const guard = /(import\s*\()|(import.meta)|(async\s*function\*)/
    expect(findAssetFile(/index(?!-legacy)/)).toMatch(guard)
    expect(findAssetFile(/polyfills(?!-legacy)/)).toMatch(guard)

    expect(findAssetFile(/chunk-async(?!-legacy)/)).not.toMatch(guard)
    expect(findAssetFile(/index-legacy/)).not.toMatch(guard)
  })

  test('should not include preload helper in legacy chunks', async () => {
    expect(
      listAssets().filter(
        (filename) =>
          filename.includes('-legacy') &&
          readFile(`dist/assets/${filename}`).includes('Unable to preload'),
      ),
    ).toStrictEqual([])
  })
})
