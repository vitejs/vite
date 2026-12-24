import { expect, test } from 'vitest'
import { page } from '~utils'

test('imports the same file as JavaScript and as text', async () => {
  await expect.poll(() => page.textContent('.module')).toBe('hello')
  await expect
    .poll(async () => (await page.textContent('.text'))?.trim())
    .toBe("export default 'hello'")
})

test('imports a file as JSON', async () => {
  expect(await page.textContent('.json')).toBe('["π"]')
})

test('imports a file as bytes', async () => {
  expect(await page.textContent('.bytes')).toBe('91,34,207,128,34,93,10')
  expect(await page.getAttribute('.bytes', 'data-type')).toBe('Uint8Array')
})

test('imports a stylesheet as text', async () => {
  expect(await page.textContent('.css')).toBe('.test {\n  color: red;\n}')
})
