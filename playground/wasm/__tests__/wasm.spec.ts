import { expect, test } from 'vitest'
import { editFile, isBuild, isBundled, page, readFile } from '~utils'

test('should work when inlined', async () => {
  // `.url` is populated last in the script tag, so it signals initialization is complete.
  await expect.poll(() => page.textContent('.url')).toBeTruthy()

  await page.click('.inline-wasm .run')
  await expect
    .poll(() => page.textContent('.inline-wasm .result'))
    .toMatch('42')
})

test('should work when output', async () => {
  await page.click('.output-wasm .run')
  await expect
    .poll(() => page.textContent('.output-wasm .result'))
    .toMatch('24')
})

test('init function returns WebAssembly.Instance', async () => {
  await page.click('.init-returns-instance .run')
  await expect
    .poll(() => page.textContent('.init-returns-instance .result'))
    .toMatch('true')
})

test('?url', async () => {
  expect(await page.textContent('.url')).toMatch(
    isBundled ? 'data:application/wasm' : '/light.wasm',
  )
})

test('?init and import source refresh when the wasm file changes', async () => {
  await expect.poll(() => page.textContent('.hmr-wasm .result')).toMatch('42')
  await expect
    .poll(() => page.textContent('.hmr-source-wasm .result'))
    .toMatch('42')
  if (isBuild) return

  // heavy.wasm has the same imports and exports, and passes 24 instead of 42
  const newContent = readFile('heavy.wasm', null)
  editFile('hmr.wasm', null, () => newContent)
  await expect.poll(() => page.textContent('.hmr-wasm .result')).toMatch('24')
  await expect
    .poll(() => page.textContent('.hmr-source-wasm .result'))
    .toMatch('24')
})

test('should work when wasm in worker', async () => {
  await expect.poll(() => page.textContent('.worker-wasm .result')).toMatch('3')
})

test('direct wasm import', async () => {
  await expect.poll(() => page.textContent('.direct-wasm .result')).toMatch('3')
})

test('direct wasm import with reserved export names', async () => {
  await expect
    .poll(() => page.textContent('.direct-wasm-reserved-names .result'))
    .toBe('42 42 42')
})

test('direct wasm import with wasm imports', async () => {
  await expect
    .poll(() => page.textContent('.direct-wasm-with-imports .result'))
    .toMatch('42')
})

test('direct wasm import unwraps exported WebAssembly.Global', async () => {
  await expect
    .poll(() => page.textContent('.direct-wasm-global .result'))
    .toMatch('42 number')
})

test('wasm importing a global from another wasm', async () => {
  await expect
    .poll(() => page.textContent('.direct-wasm-global-import .result'))
    .toMatch('43')
})

test('wasm reading a mutable global mutated by another wasm', async () => {
  await expect
    .poll(() => page.textContent('.direct-wasm-mutable-global-import .result'))
    .toMatch('9')
})

test('wasm using js-string builtins and imported string constants', async () => {
  await expect
    .poll(() => page.textContent('.direct-wasm-string-builtins .result'))
    .toMatch('5')
})

test('wasm importing its JS glue from an optimized dependency', async () => {
  await expect
    .poll(() => page.textContent('.wasm-from-optimized-dep .result'))
    .toBe('42')
})

test('wasm importing JS glue from a parent directory', async () => {
  await expect
    .poll(() => page.textContent('.wasm-from-nested-optimized-dep .result'))
    .toBe('42')
})

test('wasm importing explicitly optimized JS glue by package name', async () => {
  await expect
    .poll(() => page.textContent('.wasm-from-bare-optimized-dep .result'))
    .toBe('42')
})

test('source phase import yields a WebAssembly.Module', async () => {
  await expect
    .poll(() => page.textContent('.source-phase-wasm .result'))
    .toMatch('3')
})

test('dynamic source phase import yields a WebAssembly.Module', async () => {
  await expect
    .poll(() => page.textContent('.source-phase-wasm-dynamic .result'))
    .toMatch('7')
})

test('source phase import instantiated with imports', async () => {
  await expect
    .poll(() => page.textContent('.source-phase-wasm-with-imports .result'))
    .toMatch('42')
})
