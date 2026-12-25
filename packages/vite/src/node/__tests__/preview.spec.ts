import { once } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, onTestFinished, test } from 'vitest'
import { preview } from '../preview'

test('preview holds a poll until the output changes and catches up late clients', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vite-preview-'))
  onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }))
  const dist = path.join(root, 'dist')
  fs.mkdirSync(dist)
  fs.writeFileSync(path.join(dist, 'index.html'), '<h1>Preview</h1>')
  const server = await preview({
    root,
    configFile: false,
    preview: { watch: true, host: '127.0.0.1', port: 0 },
  })
  onTestFinished(() => server.close())

  const base = server.resolvedUrls!.local[0]
  const index = await fetch(base)
  expect(index.headers.get('content-type')).toMatch(/charset=utf-8/i)
  const html = await index.text()
  expect(html).not.toContain('nonce=')
  const src = html.match(/src="([^"]+)"/)?.[1]
  expect.assert(src)
  const url = new URL(src, base)
  url.pathname += '/poll'

  const received = once(server.httpServer, 'request')
  const poll = fetch(url)
  const [, response] = await received
  expect(response.writableEnded).toBe(false)
  fs.writeFileSync(path.join(dist, 'new.js'), 'export default 1')
  expect((await poll).status).toBe(205)
  expect((await fetch(url)).status).toBe(205)
})
