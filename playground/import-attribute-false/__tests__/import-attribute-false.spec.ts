import { resolve } from 'node:path'
import { normalizePath } from 'vite'
import { expect, test } from 'vitest'
import { isBundled, page, testDir, viteTestUrl } from '~utils'

test('from source code', async () => {
  expect(await page.textContent('.src')).toBe('bar')
})

test('from dependency', async () => {
  expect(await page.textContent('.dep')).toBe('world')
})

test.runIf(!isBundled)(
  'forwards the raw importer ID with import attributes disabled',
  async () => {
    await page.goto(viteTestUrl + '/raw-importer.html')
    await page.locator('#load-raw-importer').click()

    await expect
      .poll(() => page.locator('output').textContent())
      .toBe(normalizePath(resolve(testDir, 'raw-importer.js')))
  },
)
