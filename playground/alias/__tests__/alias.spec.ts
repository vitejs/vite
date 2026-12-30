import { expect, test } from 'vitest'
import {
  editFile,
  getColor,
  isBuild,
  isBundledDev,
  isServe,
  isWindows,
  page,
  viteTestUrl,
} from '~utils'

test('fs', async () => {
  expect(await page.textContent('.fs')).toMatch('[success] alias to fs path')
})

test('fs directory', async () => {
  expect(await page.textContent('.fs-dir')).toMatch(
    '[success] alias to directory',
  )
})

test('regex', async () => {
  expect(await page.textContent('.regex')).toMatch(
    '[success] alias to directory via regex',
  )
})

test('dependency', async () => {
  expect(await page.textContent('.dep')).toMatch('[success] out of root')
})

test('js via script src', async () => {
  expect(await page.textContent('.from-script-src')).toMatch(
    '[success] from script src',
  )
})

test('css via link', async () => {
  expect(await getColor('body')).toBe('grey')
  if (isBuild) return
  editFile('dir/test.css', (code) => code.replace('grey', 'red'))
  await expect.poll(() => getColor('body')).toBe('red')
})

test('optimized dep', async () => {
  expect(await page.textContent('.optimized')).toMatch(
    '[success] alias optimized',
  )
})

test('aliased module', async () => {
  expect(await page.textContent('.aliased-module')).toMatch(
    '[success] aliased module',
  )
})

test('url conflict alias', async () => {
  expect(await page.textContent('.url-conflict')).toMatch(
    '[success] url conflict alias',
  )
})

test('custom resolver', async () => {
  expect(await page.textContent('.custom-resolver')).toMatch(
    '[success] alias to custom-resolver path',
  )
})

// on Windows the alias replacement is a native path, which is not mapped into the root
test.runIf(isServe && !isBundledDev && !isWindows)('static file', async () => {
  const res = await fetch(new URL('/@/static.txt', viteTestUrl))
  expect(await res.text()).toBe('aliased static file\n')
})

// like in any URL, `..` cannot leave the root
test.runIf(isServe && !isBundledDev)('static file in a parent', async () => {
  const res = await fetch(new URL('/parent/static.txt', viteTestUrl))
  expect(await res.text()).toBe('aliased static file\n')
})
