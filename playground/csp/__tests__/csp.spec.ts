import { expect, test } from 'vitest'
import {
  browserErrors,
  bundledDevTodo,
  getColor,
  isServe,
  page,
  untilBrowserLogAfter,
  viteServer,
} from '~utils'

const transformIndexHtmlTodo = bundledDevTodo(
  '`server.transformIndexHtml` currently returns HTML that points at the source files, not at the files bundled dev produces; how it should work in bundled dev is not decided yet, e.g. return the HTML that the build HTML plugin emits as `index.html` in `bundledDev.memoryFiles`',
  { vite: [20374] },
)

test('linked css', transformIndexHtmlTodo, async () => {
  expect(await getColor('.linked')).toBe('blue')
})

test('inline style tag', async () => {
  expect(await getColor('.inline')).toBe('green')
})

test('imported css', transformIndexHtmlTodo, async () => {
  expect(await getColor('.from-js')).toBe('blue')
})

test('dynamic css', transformIndexHtmlTodo, async () => {
  // applied by a dynamic import, which the page load does not wait for
  await expect.poll(() => getColor('.dynamic')).toBe('red')
})

test('script tag', transformIndexHtmlTodo, async () => {
  await expect.poll(() => page.textContent('.js')).toBe('js: ok')
})

test('dynamic js', transformIndexHtmlTodo, async () => {
  await expect
    .poll(() => page.textContent('.dynamic-js'))
    .toBe('dynamic-js: ok')
})

test('inline js', async () => {
  await expect.poll(() => page.textContent('.inline-js')).toBe('inline-js: ok')
})

test('nonce attributes are not repeated', async () => {
  const htmlSource = await page.content()
  expect(htmlSource).not.toContain(/nonce=""[^>]*nonce=""/)
  await expect
    .poll(() => page.textContent('.double-nonce-js'))
    .toBe('double-nonce-js: ok')
})

test('meta[property=csp-nonce] is injected', async () => {
  const meta = await page.$('meta[property=csp-nonce]')
  expect(await (await meta.getProperty('nonce')).jsonValue()).not.toBe('')
})

test.runIf(isServe)('reconnects after a server restart', async () => {
  browserErrors.length = 0

  await untilBrowserLogAfter(
    () => viteServer.restart(),
    [
      '[vite] server connection lost. Polling for restart...',
      '[vite] connected.',
    ],
  )

  expect(browserErrors).toStrictEqual([])
})
