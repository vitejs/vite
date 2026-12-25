import { expect, test } from 'vitest'
import { getColor, page } from '~utils'
import { tests } from './tests'

test('module type should be supported', async () => {
  expect(await page.textContent('#module-type-json-pre')).toBe('json')
  expect(await page.textContent('#module-type-json-post')).toBe('js')
  expect(await page.textContent('#module-type-json-virtual-pre')).toBe('json')
  expect(await page.textContent('#module-type-json-virtual-post')).toBe('js')
  expect(await page.textContent('#module-type-jsx')).toBe('span:md-jsx')
  expect(await page.textContent('#module-type-ts')).toBe('42')
  expect(await page.textContent('#module-type-json-custom')).toBe(
    'hello-from-json',
  )
  expect(await page.textContent('#module-type-text')).toBe('hello-from-text')
  expect(await getColor('#module-type-css')).toBe('red')
})

test('lazy hook filter should be applied', async () => {
  expect(await page.textContent('#lazy-hook-filter')).toBe('success')
})

tests()
