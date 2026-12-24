import { resolve } from 'node:path'
import { normalizePath } from 'vite'
import { expect, test } from 'vitest'
import { isBundled, page, serverLogs, testDir, viteTestUrl } from '~utils'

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

test.runIf(!isBundled)(
  'warns and drops `with` attributes when import attributes are disabled',
  async () => {
    const logIndex = serverLogs.length
    await page.goto(viteTestUrl + '/with-disabled.html')

    await expect
      .poll(() => page.textContent('.glob-result'), { timeout: 10_000 })
      .toBe('bar')
    await expect.poll(() => page.textContent('.vars-result')).toBe('bar')
    const logs = serverLogs.slice(logIndex)
    expect(logs).toContainEqual(
      expect.stringContaining(
        'The "with" glob option requires `experimental.importAttributes`',
      ),
    )
    expect(logs).toContainEqual(
      expect.stringContaining(
        'Import attributes on variable dynamic imports require ' +
          '`experimental.importAttributes`',
      ),
    )
  },
)
