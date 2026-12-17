import path from 'node:path'
import {
  type InlineConfig,
  type ServerOptions,
  createServer,
  preview,
} from 'vite'
import { describe, expect, onTestFinished, test } from 'vitest'
import {
  addFile,
  browser,
  editFile,
  hmrPorts,
  isBuild,
  isServe,
  page,
  ports,
  removeFile,
  rootDir,
} from '~utils'

async function createTestServer(config: InlineConfig) {
  const server = await createServer(config)
  onTestFinished(() => server.close())
  return server
}

async function testClientReload(serverOptions: ServerOptions) {
  // start server
  const server = await createTestServer({
    root: path.resolve(import.meta.dirname, '..'),
    logLevel: 'silent',
    server: {
      strictPort: true,
      ...serverOptions,
    },
  })

  await server.listen()
  const serverUrl = server.resolvedUrls.local[0]

  // open page and wait for connection
  const connectedPromise = page.waitForEvent('console', {
    predicate: (message) => message.text().includes('[vite] connected.'),
    timeout: 5000,
  })
  await page.goto(serverUrl)
  await connectedPromise

  // input state
  await page.locator('input').fill('hello')

  // restart and wait for reconnection after reload
  const reConnectedPromise = page.waitForEvent('console', {
    predicate: (message) => message.text().includes('[vite] connected.'),
    timeout: 5000,
  })
  await server.restart()
  await reConnectedPromise
  expect(await page.textContent('input')).toBe('')
}

describe.runIf(isServe)('client-reload', () => {
  test('default', async () => {
    await testClientReload({
      port: ports['client-reload'],
    })
  })

  test('custom hmr port', async () => {
    await testClientReload({
      port: ports['client-reload/hmr-port'],
      ws: {
        port: hmrPorts['client-reload/hmr-port'],
      },
    })
  })

  test('custom hmr port and cross origin isolation', async () => {
    await testClientReload({
      port: ports['client-reload/cross-origin'],
      ws: {
        port: hmrPorts['client-reload/cross-origin'],
      },
      headers: {
        'Cross-Origin-Embedder-Policy': 'require-corp',
        'Cross-Origin-Opener-Policy': 'same-origin',
      },
    })
  })
})

test.runIf(isBuild)(
  'preview reloads all pages when the output changes',
  async () => {
    addFile('output/nested/index.html', '<h1>Nested</h1>')
    addFile(
      'output/other.html',
      '<h1>中文 café</h1><script src="./app.js"></script>',
    )
    addFile('output/app.js', 'document.title = "Original"')
    const server = await preview({
      root: rootDir,
      base: '/docs/',
      appType: 'mpa',
      build: { outDir: 'output' },
      preview: { port: 0, watch: true },
    })
    onTestFinished(() => server.close())

    const base = server.resolvedUrls.local[0]
    const other = await browser.newPage()
    onTestFinished(() => other.close())
    await page.goto(base + 'nested/')
    await other.goto(base + 'other.html?query')
    expect(await other.title()).toBe('Original')
    expect(await other.textContent('h1')).toBe('中文 café')

    const bothReloaded = Promise.all([
      page.waitForEvent('load'),
      other.waitForEvent('load'),
    ])
    editFile('output/other.html', (html) =>
      html.replace('中文 café', 'Updated'),
    )
    await bothReloaded
    expect(await page.textContent('h1')).toBe('Nested')
    expect(await other.textContent('h1')).toBe('Updated')

    const reloaded = other.waitForEvent('load')
    editFile('output/app.js', (js) => js.replace('Original', 'Changed'))
    await reloaded
    expect(await other.title()).toBe('Changed')
  },
)

test.runIf(isBuild)(
  'preview keeps the current page while the output is empty',
  async () => {
    addFile('dist/index.html', '<h1>Before</h1>')
    const server = await preview({
      root: rootDir,
      base: '/app/',
      preview: { port: 0, watch: true },
    })
    onTestFinished(() => server.close())

    const url = server.resolvedUrls.local[0] + 'deep/route?view=1'
    await page.goto(url)
    const missing = page.waitForResponse(
      (response) => response.url() === url && response.status() === 404,
    )
    removeFile('dist/index.html')
    const request = (await missing).request()
    expect(request.method()).toBe('HEAD')
    expect(request.headers().accept).toContain('text/html')
    expect(await page.textContent('h1')).toBe('Before')

    const reloaded = page.waitForEvent('load')
    addFile('dist/index.html', '<h1>Rebuilt</h1>')
    await reloaded
    expect(page.url()).toBe(url)
    expect(await page.textContent('h1')).toBe('Rebuilt')
  },
)
