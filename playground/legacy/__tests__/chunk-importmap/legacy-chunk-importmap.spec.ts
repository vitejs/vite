import { resolve } from 'node:path'
import { build } from 'vite'
import type { Rolldown } from 'vite'
import { assert, expect, test } from 'vitest'
import { browserLogs, isBuild, rootDir } from '~utils'

test('should have no 404s', () => {
  browserLogs.forEach((msg) => {
    expect(msg).not.toMatch('404')
  })
})

test.runIf(isBuild)('escapes HTML in inline chunk import maps', async () => {
  const base = 'https://example.com/assets</script>/'
  const outputs = (await build({
    root: rootDir,
    configFile: resolve(rootDir, 'vite.config-chunk-importmap.js'),
    base,
    logLevel: 'silent',
    build: { write: false, minify: false },
  })) as Rolldown.RolldownOutput[]
  const html = outputs
    .flatMap(({ output }) => output)
    .find(({ fileName }) => fileName === 'index.html')
  assert(html?.type === 'asset')

  for (const type of ['importmap', 'systemjs-importmap']) {
    const json = new RegExp(
      `<script type="${type}">([\\s\\S]*?)</script>`,
    ).exec(String(html.source))?.[1]
    assert(json, `Missing ${type} script`)
    expect(Object.keys(JSON.parse(json).imports)).toContainEqual(
      expect.stringContaining(base),
    )
  }
})
