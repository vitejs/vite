import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TraceMap, originalPositionFor } from '@jridgewell/trace-mapping'
import { expect, onTestFinished, test, vi } from 'vitest'
import { createServer } from '../../server'

test('bundled dev applies a sourcemap to dynamic import vars transforms', async () => {
  const root = mkdtempSync(join(tmpdir(), 'vite-dynamic-import-vars-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const mainSource = [
    "const before = 'BEFORE_MARKER'",
    'export async function load(name) {',
    '  const mod = await import(`./mods/${name}.js`)',
    '  return mod',
    '}',
    "const after = 'AFTER_MARKER'",
    'export { before, after }',
  ].join('\n')
  writeFileSync(
    join(root, 'index.html'),
    '<script type="module" src="/main.js"></script>',
  )
  writeFileSync(join(root, 'main.js'), mainSource)
  mkdirSync(join(root, 'mods'))
  writeFileSync(join(root, 'mods/a.js'), "export const value = 'A'\n")

  const server = await createServer({
    configFile: false,
    root,
    logLevel: 'silent',
    experimental: { bundledDev: true },
    optimizeDeps: { noDiscovery: true },
    server: { host: '127.0.0.1', port: 0, ws: false, watch: null },
  })
  onTestFinished(() => server.close())

  await server.listen()
  const base = server.resolvedUrls!.local[0]
  let entryScript = ''
  await vi.waitFor(
    async () => {
      const html = await (await fetch(new URL('/', base))).text()
      entryScript =
        [...html.matchAll(/<script[^>]* src="([^"]+)"/g)]
          .map((match) => match[1])
          .find((src) => !src.endsWith('/bundledDevClient.mjs')) ?? ''
      expect(entryScript).not.toBe('')
    },
    { timeout: 10_000 },
  )

  const chunkUrl = new URL(entryScript, base)
  const chunk = await (await fetch(chunkUrl)).text()
  const mapPath = chunk.match(/\/\/# sourceMappingURL=(\S+)/)![1]
  const map = await (await fetch(new URL(mapPath, chunkUrl))).json()
  const lines = chunk.split('\n')
  const lineIndex = lines.findIndex(
    (line) => line.includes('requestLazy') && line.includes('mods/a.js'),
  )
  expect(lineIndex).toBeGreaterThanOrEqual(0)
  const generatedColumn = lines[lineIndex].indexOf('Object.assign')
  expect(generatedColumn).toBeGreaterThanOrEqual(0)
  const original = originalPositionFor(new TraceMap(map), {
    line: lineIndex + 1,
    column: generatedColumn,
  })
  expect(original.source).toMatch(/main\.js$/)
  expect(original).toMatchObject({ line: 3, column: 20 })
})
