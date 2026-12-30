import { describe, expect, test } from 'vitest'
import {
  findAssetFile,
  getColor,
  isBuild,
  listAssets,
  page,
  readManifest,
} from '~utils'

test('should load all stylesheets', async () => {
  expect(await getColor('h1')).toBe('red')
  expect(await getColor('h2')).toBe('blue')
  await expect.poll(() => getColor('.dynamic')).toBe('green')
  await expect.poll(() => getColor('.async-js')).toBe('blue')
  expect(await getColor('.chunk')).toBe('magenta')
})

test('should load dynamic import with inline', async () => {
  await expect
    .poll(() => page.textContent('.dynamic-inline'))
    .toMatch('.inline')

  expect(await getColor('.inline')).not.toBe('yellow')
})

test('should load dynamic import with module', async () => {
  await expect.poll(() => page.textContent('.dynamic-module')).toMatch('_mod_')

  await expect.poll(() => getColor('.mod')).toBe('yellow')
})

test('style order should be consistent when style tag is inserted by JS', async () => {
  expect(await getColor('.order-bulk')).toBe('orange')
  await page.click('.order-bulk-update')
  await expect.poll(() => getColor('.order-bulk')).toBe('green')
})

describe.runIf(isBuild)('build', () => {
  test('should remove empty chunk', async () => {
    expect(findAssetFile(/style-.*\.js$/)).toBeUndefined()
    const styleChunkImport = /['"]\.\/style-[^'"]+\.js['"]/
    expect(findAssetFile(/^main-.*\.js$/)).not.toMatch(styleChunkImport)
    expect(findAssetFile(/^other-.*\.js$/)).not.toMatch(styleChunkImport)
    expect(findAssetFile(/async-[-\w]{8}\.js$/)).toBeUndefined()

    const assets = listAssets()
    expect(assets).not.toContainEqual(
      expect.stringMatching(/async-js-[-\w]{8}\.js$/),
    )
  })

  test('should remove empty chunk, HTML without JS', async () => {
    const sharedCSSWithJSChunk = findAssetFile('shared-css-with-js.*.js$')
    // there are functions and modules in the src code that should be tree-shaken
    expect(sharedCSSWithJSChunk).not.toMatch('function')
    expect(sharedCSSWithJSChunk).not.toMatch(/import(?!\s*".\/modulepreload)/)
  })

  test('should generate correct manifest', async () => {
    const manifest = readManifest()
    expect(manifest['index.html'].css).toHaveLength(2)
    expect(manifest['other.js'].css).toHaveLength(1)
  })

  // Regression test for vitejs/vite#22856: when rolldown deduplicates two same-content css
  // assets, it must not rename the survivor after Vite has recorded the earlier name, or the
  // manifest ends up pointing at a css file that was never written.
  test('manifest should not reference a deduplicated css file that does not exist', () => {
    const emitted = new Set(listAssets())
    const referenced = Object.values(readManifest())
      .flatMap((chunk) => chunk.css ?? [])
      .map((file) => file.replace(/^assets\//, ''))
    for (const file of referenced) {
      expect(emitted).toContain(file)
    }
  })

  test('should not mark a css chunk with ?url and normal import as pure css chunk', () => {
    expect(findAssetFile(/chunk-.*\.js$/)).toBeDefined()
  })
})
