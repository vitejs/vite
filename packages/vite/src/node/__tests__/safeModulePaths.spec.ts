import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { createServer } from '..'
import type { ViteDevServer } from '..'
import { normalizePath, safeRealpathSync } from '../utils'

// References written in a module are only safe to register automatically when
// every module is checked against the `server.fs` check, which is what
// `server.fs.strict: 'extended'` does. With `server.fs.strict: true` the
// referenced file may live outside `server.fs.allow` and would otherwise be
// granted access just by being referenced.
describe('safe module registration in dev', () => {
  let server: ViteDevServer
  let base: string
  let outsideFile: string
  let outsideWorker: string

  // `safeModulePaths` holds the canonical path of every reference, so the
  // expected paths are resolved and normalized the same way before comparing.
  // Without this the assertion fails wherever `os.tmpdir()` is a symlink (macOS
  // `/var` -> `/private/var`) or uses short names and backslashes (Windows).
  const canonical = (file: string) => normalizePath(safeRealpathSync(file))

  beforeEach(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'vite-safe-module-'))
    const root = path.join(base, 'root')
    const outside = path.join(base, 'outside')
    fs.mkdirSync(root, { recursive: true })
    fs.mkdirSync(outside, { recursive: true })
    outsideFile = path.join(outside, 'img.png')
    outsideWorker = path.join(outside, 'entry.js')
    fs.writeFileSync(outsideFile, 'png')
    fs.writeFileSync(outsideWorker, 'export default 1')
    fs.writeFileSync(
      path.join(root, 'style.css'),
      'body{background:url(../outside/img.png)}',
    )
    fs.writeFileSync(
      path.join(root, 'worker.js'),
      "export const w = new Worker(new URL('../outside/entry.js', import.meta.url), { type: 'module' })",
    )
  })

  afterEach(async () => {
    await server?.close()
    fs.rmSync(base, { recursive: true, force: true })
  })

  async function startServer(strict: boolean | 'extended') {
    server = await createServer({
      configFile: false,
      root: path.join(base, 'root'),
      logLevel: 'silent',
      optimizeDeps: { noDiscovery: true },
      server: { middlewareMode: true, ws: false, fs: { strict } },
    })
    await server.transformRequest('/style.css')
    await server.transformRequest('/worker.js')
    return server.environments.client.safeModulePaths
  }

  test('does not register references outside the allow list with fs.strict: true', async () => {
    const safeModulePaths = await startServer(true)
    expect(safeModulePaths.has(canonical(outsideFile))).toBe(false)
    expect(safeModulePaths.has(canonical(outsideWorker))).toBe(false)
  })

  test('registers references with fs.strict: extended', async () => {
    const safeModulePaths = await startServer('extended')
    expect(safeModulePaths.has(canonical(outsideFile))).toBe(true)
    expect(safeModulePaths.has(canonical(outsideWorker))).toBe(true)
  })
})
