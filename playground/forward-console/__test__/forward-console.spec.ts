import { stripVTControlCharacters } from 'node:util'
import { expect, test } from 'vitest'
import { isServe, page, serverLogs } from '~utils'

function normalizeLogs(logs: string[]) {
  return (
    logs
      .map((log) => stripVTControlCharacters(log))
      .join('\n')
      // normalize .pnpm path
      .replaceAll(
        /node_modules\/\.pnpm\/[^/\n]+\/node_modules\//g,
        'node_modules/.pnpm/<normalized>/node_modules/',
      )
      // strip trailing spaces of code frame
      .replaceAll(/ +\n/g, '\n')
  )
}

test.runIf(isServe)('unhandled error', async () => {
  await page.click('#test-error')
  await expect.poll(() => normalizeLogs(serverLogs)).toContain(`\
[Unhandled error] Error: this is test error
 > testError src/main.ts:30:8
    28 |
    29 |  function testError() {
    30 |    throw new Error('this is test error')
       |          ^
    31 |  }
    32 |
 > HTMLButtonElement.<anonymous> src/main.ts:8:2
`)
})

test.runIf(isServe)('unhandled rejection', async () => {
  const logIndex = serverLogs.length
  await page.click('#test-unhandledrejection')
  await expect.poll(() => normalizeLogs(serverLogs.slice(logIndex)))
    .toContain(`\
[Unhandled rejection] Error: this is test unhandledrejection
 > testUnhandledRejection src/main.ts:34:17
    32 |
    33 |  function testUnhandledRejection() {
    34 |    Promise.reject(new Error('this is test unhandledrejection'))
       |                   ^
    35 |  }
    36 |
 > HTMLButtonElement.<anonymous> src/main.ts:14:4
`)
})

test.runIf(isServe)('console.error', async () => {
  const logIndex = serverLogs.length
  await page.click('#test-console-error')
  await expect
    .poll(() => normalizeLogs(serverLogs.slice(logIndex)))
    .toContain(
      `[console.error] format: string=hello number=12.9 int=42 float=3.5 json={"id":1} object={ enabled: true } object2={ nested: { deep: 1 } } style= literal=% trailing done`,
    )
})

test.runIf(isServe)('dependency stack uses source map path', async () => {
  const logIndex = serverLogs.length
  await page.click('#test-dep-error')
  await expect.poll(() => normalizeLogs(serverLogs.slice(logIndex)))
    .toContain(`\
[Unhandled error] Error: this is test dependency error
 > throwDepError ../../node_modules/.pnpm/<normalized>/node_modules/@vitejs/test-forward-console-throw-dep/index.js:2:8
 > testDepError src/main.ts:38:2
    36 |
    37 |  function testDepError() {
    38 |    throwDepError()
       |    ^
    39 |  }
    40 |
 > HTMLButtonElement.<anonymous> src/main.ts:22:2
`)
})

// Under bundled dev, the frame is in a lazy payload, whose map only the
// payload route keeps
test.runIf(isServe)('lazily imported module uses source map path', async () => {
  const logIndex = serverLogs.length
  await page.click('#test-lazy-error')
  await expect.poll(() => normalizeLogs(serverLogs.slice(logIndex)))
    .toContain(`\
[Unhandled rejection] Error: this is test lazy error
 > throwLazyError src/lazy-error.ts:2:8
    1  |  export function throwLazyError() {
    2  |    throw new Error('this is test lazy error')
       |          ^
    3  |  }
    4  |
`)
  expect(normalizeLogs(serverLogs.slice(logIndex))).not.toContain(
    '__rolldown_hmr_patch',
  )
})
