import { expect, test } from 'vitest'
import {
  editFile,
  getBg,
  getColor,
  isBundled,
  page,
  untilBrowserLogAfterNavigation,
  viteTestUrl,
} from '~utils'
import { tests } from './tests'

tests()

// not included in tests.ts because the lightningcss variant does not use
// the postcss pipeline
test('postcss plugin that injects url() at OnceExit', async () => {
  await page.goto(viteTestUrl)
  const imported = await page.waitForSelector('.inject-url-once-exit')
  // url should be rebased against the injected source file
  expect(await getBg(imported)).toMatch(
    isBundled ? /base64/ : '/injected-source/injected-bg.png',
  )
})

test('linked CSS with bare query flags', async () => {
  await page.goto(viteTestUrl)
  expect(await getColor('.linked-query')).toBe('blue')
})

test.runIf(!isBundled)(
  'linked CSS HMR preserves bare query flags',
  async () => {
    await untilBrowserLogAfterNavigation(
      () => page.goto(viteTestUrl),
      /\[vite\] connected\./,
    )
    const styled = await page.$('.linked-query')
    expect(await getColor(styled)).toBe('blue')

    editFile('linked-query.scss-source', (code) => code.replace('blue', 'red'))

    const link = page.locator('link[href*="linked-query.scss-source"]').last()
    await expect
      .poll(() => link.getAttribute('href'))
      .toMatch(/\?vue&type=style&index=0&lang\.scss&t=\d+$/)
    await expect.poll(() => getColor(styled)).toBe('red')
  },
)
