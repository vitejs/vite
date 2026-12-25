import path from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { x } from 'tinyexec'
import { expect, test } from 'vitest'
import { editFile, isServe, page, rootDir, viteBinPath } from '~utils'
import { port, streams } from './serve'

test('cli should work', async () => {
  // this test uses a custom serve implementation, so regular helpers for browserLogs and goto don't work
  // do the same thing manually
  const logs = []
  const onConsole = (msg) => {
    logs.push(msg.text())
  }
  try {
    page.on('console', onConsole)
    await page.goto(`http://localhost:${port}/`)

    expect(await page.textContent('.app')).toBe('vite cli works!')
    expect(logs.some((msg) => msg.match('vite cli works!'))).toBe(true)
  } finally {
    page.off('console', onConsole)
  }
})

test.runIf(isServe)('prints the plugin above the stack', async () => {
  const { stderr } = await x(
    viteBinPath,
    ['build', '--config', 'vite.config.throws.mjs'],
    { nodeOptions: { cwd: rootDir } },
  )
  const output = stripVTControlCharacters(stderr).replace(
    /^(?: {6}at .*\r?\n)* {6}at .*?(?= \{$|$)/m,
    '      [[stacktrace]]',
  )

  expect(output).toMatchInlineSnapshot(`
    "error during build:
      Plugin: throws
      Error: missing apiKey
          [[stacktrace]] {
        plugin: 'throws',
        hook: 'config'
      }
    "
  `)
})

test.runIf(isServe)(
  'prints the thrown value when a plugin hook throws a primitive',
  async () => {
    const { stderr } = await x(
      viteBinPath,
      ['build', '--config', 'vite.config.throws-string.mjs'],
      { nodeOptions: { cwd: rootDir } },
    )
    expect(stripVTControlCharacters(stderr)).toMatchInlineSnapshot(`
    "error during build:
      'missing apiKey'
    "
  `)
  },
)

test.runIf(isServe)(
  'prints the thrown value when the config file throws a primitive',
  async () => {
    const { stderr } = await x(
      viteBinPath,
      ['build', '--config', 'vite.config.throws-string-toplevel.mjs'],
      { nodeOptions: { cwd: rootDir } },
    )
    const stripped = stripVTControlCharacters(stderr)
    expect(stripped).toContain('failed to load config')
    const output = stripped
      .slice(stripped.indexOf('failed to load config'))
      .replaceAll(rootDir + path.sep, '')
    expect(output).toMatchInlineSnapshot(`
    "failed to load config from vite.config.throws-string-toplevel.mjs
    error during build:
      'missing apiKey'
    "
  `)
  },
)

test.runIf(isServe)('should restart', async () => {
  const logsLengthBeforeEdit = streams.server.out.length
  editFile('./vite.config.js', (content) => content + '\n')
  await expect
    .poll(() => {
      const logs = streams.server.out.slice(logsLengthBeforeEdit)
      expect(logs).toContainEqual(expect.stringMatching('server restarted'))
      // Don't reprint the server URLs as they are the same
      expect(logs).not.toContainEqual(expect.stringMatching('http://localhost'))
      expect(logs).not.toContainEqual(expect.stringMatching('error'))
    })
    .toSatisfy(() => true)
})
