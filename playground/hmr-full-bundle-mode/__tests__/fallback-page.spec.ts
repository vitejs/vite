import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createServer, type InlineConfig } from 'vite'
import {
  type MockInstance,
  describe,
  expect,
  onTestFinished,
  test,
  vi,
} from 'vitest'
import { browser, isServe, promiseWithResolvers } from '~utils'

async function createTestServer(config: InlineConfig) {
  const server = await createServer(config)
  onTestFinished(() => server.close())
  return server
}

describe.runIf(isServe)('full bundle mode fallback page', () => {
  for (const bundleState of [
    'ready',
    'rebuilding',
    'failed',
    'fails-during-wait',
  ] as const) {
    test(`recovers a late fallback page when the bundle is ${bundleState}`, async () => {
      let buildCount = 0
      let failRebuild =
        bundleState === 'failed' || bundleState === 'fails-during-wait'
      const buildGate = promiseWithResolvers<void>()
      const rebuildGate = promiseWithResolvers<void>()

      const server = await createTestServer({
        root: path.resolve(import.meta.dirname, '..'),
        configFile: false,
        logLevel: 'silent',
        experimental: { bundledDev: true },
        server: { port: 0 },
        plugins: [
          {
            name: 'hold-build',
            buildStart: {
              order: 'pre',
              async handler() {
                buildCount++
                if (buildCount === 1) {
                  await buildGate.promise
                } else {
                  await rebuildGate.promise
                  if (failRebuild) {
                    throw new Error('test rebuild failed')
                  }
                }
              },
            },
            generateBundle(_options, bundle) {
              for (const output of Object.values(bundle)) {
                if (output.type === 'chunk' && output.isEntry) {
                  output.code = `document.documentElement.dataset.testBuild = '${buildCount}';\n${output.code}`
                }
              }
            },
          },
        ],
      })
      onTestFinished(() => {
        buildGate.resolve()
        rebuildGate.resolve()
      })
      const firstAppConnected = promiseWithResolvers<void>()
      server.ws.on('vite:client-connected', ({ fallback }) => {
        if (!fallback) firstAppConnected.resolve()
      })
      await server.listen()
      const url = server.resolvedUrls!.local[0]
      const firstPage = await browser.newPage()
      const latePage = await browser.newPage()
      await latePage.context().grantPermissions(['local-network-access'])
      onTestFinished(async () => {
        await firstPage.close()
        await latePage.close()
      })

      await firstPage.goto(url)
      const fallbackResponse = await latePage.request.get(url)
      expect(await fallbackResponse.text()).toContain('Bundling in progress')
      await expect.poll(() => server.ws.clients.size).toBe(1)

      buildGate.resolve()
      await expect
        .poll(() => firstPage.textContent('h1'))
        .toBe('HMR Full Bundle Mode')
      await expect
        .poll(() => firstPage.getAttribute('html', 'data-test-build'))
        .toBe('1')
      await firstAppConnected.promise
      await firstPage.evaluate(() => {
        document.body.dataset.keepAlive = 'yes'
      })

      const engine = server.environments.client.bundledDev!['devEngine']

      if (bundleState !== 'ready') {
        engine.triggerFullBuild()
        await expect.poll(() => buildCount).toBe(2)
        if (bundleState === 'failed') {
          rebuildGate.resolve()
          await expect
            .poll(() => firstPage.isVisible('vite-error-overlay'))
            .toBe(true)
        }
      }

      let sendToLatePage: MockInstance | undefined
      server.ws.on('vite:client:connect', (_, client) => {
        sendToLatePage ??= vi.spyOn(client.socket, 'send')
      })
      onTestFinished(() => sendToLatePage?.mockRestore())

      let latePageRequests = 0
      await latePage.route(url, async (route) => {
        if (route.request().isNavigationRequest()) {
          latePageRequests++
          // Replay the captured fallback once and let Vite handle reloads.
          if (latePageRequests === 1) {
            await route.fulfill({ response: fallbackResponse })
            return
          }
        }
        await route.continue()
      })
      await latePage.goto(url)
      const fullReloadMessage = expect.stringContaining('"type":"full-reload"')

      if (bundleState === 'rebuilding' || bundleState === 'fails-during-wait') {
        // the server knows that the late page is a fallback page
        await expect
          .poll(
            () =>
              server.environments.client.bundledDev!['fallbackClients'].size,
          )
          .toBe(1)
        expect(sendToLatePage).not.toHaveBeenCalledWith(fullReloadMessage)
        expect(latePageRequests).toBe(1)
        expect(await latePage.textContent('h1')).toBe('Bundling in progress')
        rebuildGate.resolve()
      }
      if (bundleState === 'failed' || bundleState === 'fails-during-wait') {
        await expect
          .poll(() => latePage.isVisible('vite-error-overlay'))
          .toBe(true)
        expect(sendToLatePage).not.toHaveBeenCalledWith(fullReloadMessage)
        expect(latePageRequests).toBe(1)
        failRebuild = false
        engine.triggerFullBuild()
      }
      await expect
        .poll(() => latePage.textContent('h1'))
        .toBe('HMR Full Bundle Mode')
      const expectedBuild =
        bundleState === 'ready' ? '1' : bundleState === 'rebuilding' ? '2' : '3'
      await expect
        .poll(() => latePage.getAttribute('html', 'data-test-build'))
        .toBe(expectedBuild)
      expect(latePageRequests).toBe(2)
      // the build that fixed the error sent no update to the first page
      await expect
        .poll(() => firstPage.isVisible('vite-error-overlay'))
        .toBe(false)
      expect(await firstPage.getAttribute('body', 'data-keep-alive')).toBe(
        'yes',
      )
    })
  }

  test('reloads a fallback page that connects after an HMR update', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vite-late-fallback-'))
    fs.writeFileSync(
      path.join(root, 'index.html'),
      `<h1>App</h1><div class="app"></div><script type="module" src="./main.js"></script>\n`,
    )
    const writeMain = (value: string) =>
      fs.writeFileSync(
        path.join(root, 'main.js'),
        `document.querySelector('.app').textContent = '${value}'\nimport.meta.hot?.accept()\n`,
      )
    writeMain('first')
    const buildGate = promiseWithResolvers<void>()
    let buildCount = 0
    const server = await createTestServer({
      root,
      configFile: false,
      logLevel: 'silent',
      experimental: { bundledDev: true },
      server: { port: 0, watch: { usePolling: true, interval: 100 } },
      plugins: [
        {
          name: 'hold-first-build',
          buildStart: {
            order: 'pre',
            async handler() {
              if (++buildCount === 1) await buildGate.promise
            },
          },
        },
      ],
    })
    onTestFinished(() => {
      buildGate.resolve()
      fs.rmSync(root, { recursive: true, force: true })
    })
    await server.listen()
    const url = server.resolvedUrls!.local[0]
    const page = await browser.newPage()
    await page.context().grantPermissions(['local-network-access'])
    onTestFinished(() => page.close())

    const fallbackResponse = await page.request.get(url)
    expect(await fallbackResponse.text()).toContain('Bundling in progress')
    buildGate.resolve()
    const bundledDev = server.environments.client.bundledDev!
    await expect.poll(() => bundledDev['initialBuildCompleted']).toBe(true)

    // an HMR update leaves the output stale
    writeMain('second')
    await expect
      .poll(
        async () =>
          (await bundledDev['devEngine'].getBundleState()).hasStaleOutput,
      )
      .toBe(true)

    let navigations = 0
    await page.route(url, async (route) => {
      if (route.request().isNavigationRequest() && navigations++ === 0) {
        await route.fulfill({ response: fallbackResponse })
        return
      }
      await route.continue()
    })
    await page.goto(url)
    await expect.poll(() => page.textContent('.app')).toBe('second')
    expect(navigations).toBe(2)
  })
})
