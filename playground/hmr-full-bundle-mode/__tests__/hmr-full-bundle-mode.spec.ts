import { setTimeout } from 'node:timers/promises'
import type { Response } from 'playwright-chromium'
import { expect, test, onTestFinished } from 'vitest'
import {
  addFile,
  browser,
  browserLogs,
  editFile,
  isBuild,
  page,
  promiseWithResolvers,
  readFile,
  serverLogs,
  viteServer,
  viteTestUrl,
} from '~utils'

const assetUrl = /asset-[\w-]+\.png/

if (isBuild) {
  test('should render', async () => {
    expect(await page.textContent('h1')).toContain('HMR Full Bundle Mode')
    await expect.poll(() => page.textContent('.app')).toBe('hello')
    await expect.poll(() => page.textContent('.hmr')).toBe('hello')
  })
} else {
  // INITIAL -> BUNDLING -> BUNDLED
  test('show bundling in progress', async () => {
    const reloadPromise = page.waitForEvent('load')
    await expect
      .poll(() => page.textContent('body'))
      .toContain('Bundling in progress')
    await reloadPromise // page shown after reload
    await expect.poll(() => page.textContent('h1')).toBe('HMR Full Bundle Mode')
    await expect.poll(() => page.textContent('.app')).toBe('hello')
    await expect.poll(() => page.textContent('.asset')).toMatch(assetUrl)
    await expect
      .poll(() => page.textContent('.worker-query'))
      .toBe('worker-query')
    await expect.poll(() => page.textContent('.worker-url')).toBe('worker-url')
  })

  // The runtime must be the installed rolldown's, served by the dev server
  test('loads the rolldown runtime from the server', async () => {
    const runtimeUrl = new URL(
      '/@rolldown/experimental-runtime.mjs',
      page.url(),
    )
    const client = await page.request.get(
      new URL('/bundledDevClient.mjs', page.url()).href,
    )
    expect(await client.text()).toContain(`from "${runtimeUrl.pathname}"`)
    const runtime = await page.request.get(runtimeUrl.href)
    expect(runtime.status()).toBe(200)
    expect(await runtime.text()).toContain('DevRuntime')
    const loaded: string[] = await page.evaluate(() =>
      performance.getEntriesByType('resource').map((entry) => entry.name),
    )
    expect(loaded).toContain(runtimeUrl.href)
  })

  // The output code does not carry the generation, so an undo gives the same bytes
  test('the page starts at the generation of the output in its HTML', async () => {
    const generation = await page.getAttribute(
      'meta[name="vite-bundled-dev-generation"]',
      'content',
    )
    expect(generation).toMatch(/^\d+$/)
    expect(
      await page.evaluate(
        () => (globalThis as any).__rolldown_runtime__.knownGen,
      ),
    ).toBe(Number(generation))
  })

  // BUNDLED -> GENERATE_HMR_PATCH -> BUNDLING -> BUNDLE_ERROR -> BUNDLING -> BUNDLED
  test('handle bundle error', async () => {
    editFile('main.js', (code) =>
      code.replace("text('.app', 'hello')", "text('.app', 'hello'); text("),
    )
    await expect.poll(() => page.isVisible('vite-error-overlay')).toBe(true)
    editFile('main.js', (code) =>
      code.replace("text('.app', 'hello'); text(", "text('.app', 'hello')"),
    )
    await expect.poll(() => page.isVisible('vite-error-overlay')).toBe(false)
    await expect.poll(() => page.textContent('.app')).toBe('hello')
  })

  // BUNDLED -> GENERATE_HMR_PATCH -> BUNDLING -> BUNDLED
  test('update bundle', async () => {
    editFile('main.js', (code) =>
      code.replace("text('.app', 'hello')", "text('.app', 'hello1')"),
    )
    await expect.poll(() => page.textContent('.app')).toBe('hello1')

    editFile('main.js', (code) =>
      code.replace("text('.app', 'hello1')", "text('.app', 'hello')"),
    )
    await expect.poll(() => page.textContent('.app')).toBe('hello')
    await expect.poll(() => page.textContent('.asset')).toMatch(assetUrl)
  })

  // An HMR update leaves the stored output stale. A page opened then waits
  // for the rebuild and gets the fresh page; open pages are not reloaded.
  test('a page opened after an edit gets the fresh page', async () => {
    editFile('hmr.js', (code) =>
      code.replace("const foo = 'hello'", "const foo = 'hello-fresh'"),
    )
    await expect.poll(() => page.textContent('.hmr')).toBe('hello-fresh')

    let firstPageLoads = 0
    const onLoad = () => firstPageLoads++
    page.on('load', onLoad)
    const secondPage = await browser.newPage()
    onTestFinished(async () => {
      page.off('load', onLoad)
      await secondPage.close()
      editFile('hmr.js', (code) =>
        code.replace("const foo = 'hello-fresh'", "const foo = 'hello'"),
      )
      await expect.poll(() => page.textContent('.hmr')).toBe('hello')
    })

    const response = await secondPage.goto(viteTestUrl)
    expect(await response!.text()).not.toContain('__vite_is_fallback_page__')
    await expect.poll(() => secondPage.textContent('.hmr')).toBe('hello-fresh')
    // give a reload of the first page time to happen before counting
    await setTimeout(300)
    expect(firstPageLoads).toBe(0)
  })

  // BUNDLED -> GENERATE_HMR_PATCH -> BUNDLING -> BUNDLING -> BUNDLED
  test('debounce bundle', async () => {
    editFile('main.js', (code) =>
      code.replace(
        "text('.app', 'hello')",
        "text('.app', 'hello1')\n" + '// @delay-transform',
      ),
    )
    await setTimeout(100)
    editFile('main.js', (code) =>
      code.replace("text('.app', 'hello1')", "text('.app', 'hello2') "),
    )
    await expect.poll(() => page.textContent('.app')).toBe('hello2')

    editFile('main.js', (code) =>
      code.replace(
        "text('.app', 'hello2') \n" + '// @delay-transform',
        "text('.app', 'hello')",
      ),
    )
    await expect.poll(() => page.textContent('.app')).toBe('hello')
  })

  // BUNDLED -> GENERATING_HMR_PATCH -> BUNDLED
  test('handle generate hmr patch error', async () => {
    await expect.poll(() => page.textContent('.hmr')).toBe('hello')
    const lastServerLogIndex = serverLogs.length
    editFile('hmr.js', (code) =>
      code.replace("const foo = 'hello'", "const foo = 'hello"),
    )
    await expect.poll(() => page.isVisible('vite-error-overlay')).toBe(true)
    await expect
      .poll(() => serverLogs.slice(lastServerLogIndex))
      .toContainEqual(expect.stringContaining('Build error'))

    editFile('hmr.js', (code) =>
      code.replace("const foo = 'hello", "const foo = 'hello'"),
    )
    await expect.poll(() => page.isVisible('vite-error-overlay')).toBe(false)
    await expect.poll(() => page.textContent('.hmr')).toContain('hello')
  })

  test('a page that gets the fallback page after an update error loads the fix once', async () => {
    await expect.poll(() => page.textContent('.app')).toBe('hello')
    const original = readFile('main.js')
    onTestFinished(async () => {
      editFile('main.js', () => original)
      await expect.poll(() => page.textContent('.app')).toBe('hello')
    })
    const serverLogIndex = serverLogs.length
    editFile('main.js', (code) =>
      code.replace("text('.app', 'hello')", "text('.app', 'hello'); text("),
    )
    await expect
      .poll(() => serverLogs.slice(serverLogIndex))
      .toContainEqual(expect.stringContaining('Build error'))

    let loads = 0
    const onLoad = () => loads++
    page.on('load', onLoad)
    onTestFinished(() => {
      page.off('load', onLoad)
    })
    editFile('main.js', (code) =>
      code.replace(
        "text('.app', 'hello'); text(",
        "text('.app', 'hello-fixed')",
      ),
    )
    // The page load still finds the update error: it gets the fallback page,
    // and a full build starts. Only the fallback page reloads after it.
    await page.reload()
    await expect.poll(() => page.textContent('.app')).toBe('hello-fixed')
    // give a second reload time to happen before counting
    await setTimeout(500)
    expect(loads).toBe(2)
  })

  test('a page reloaded during an update error, then the fix, reloads every page onto the fix', async () => {
    await expect.poll(() => page.textContent('.hmr')).toBe('hello')
    const original = readFile('hmr.js')
    const otherPage = await browser.newPage()
    onTestFinished(async () => {
      await otherPage.close()
      editFile('hmr.js', () => original)
      await expect.poll(() => page.textContent('.hmr')).toBe('hello')
    })
    await otherPage.goto(viteTestUrl)
    await expect.poll(() => otherPage.textContent('.hmr')).toBe('hello')

    editFile('hmr.js', (code) =>
      code.replace("const foo = 'hello'", "const foo = 'hello"),
    )
    await expect.poll(() => page.isVisible('vite-error-overlay')).toBe(true)
    await expect
      .poll(() => otherPage.isVisible('vite-error-overlay'))
      .toBe(true)

    // after an update error, a page load starts a full build, which fails too
    await page.reload()
    const bundledDev = viteServer.environments.client.bundledDev!
    await expect
      .poll(
        async () =>
          (await bundledDev['devEngine'].getBundleState()).lastErrorStage,
      )
      .not.toBe('Hmr')

    // the fix is a full build, which sends no update
    editFile('hmr.js', (code) =>
      code.replace("const foo = 'hello", "const foo = 'hello-fixed'"),
    )
    for (const p of [page, otherPage]) {
      await expect.poll(() => p.textContent('.hmr')).toBe('hello-fixed')
      await expect.poll(() => p.isVisible('vite-error-overlay')).toBe(false)
    }
  })

  test('the fix of an error in a module that a page never ran clears its overlay', async () => {
    await expect.poll(() => page.textContent('.hmr')).toBe('hello')
    const original = readFile('dynamic.js')
    // accepted in place, so no reload rebuilds the output
    editFile('dynamic.js', (code) => `${code}\nimport.meta.hot.accept()\n`)
    // only this page runs `dynamic.js`
    const otherPage = await browser.newPage()
    onTestFinished(async () => {
      await otherPage.close()
      editFile('dynamic.js', () => original)
    })
    await otherPage.goto(viteTestUrl)
    await otherPage.click('#load-dynamic')
    await expect.poll(() => otherPage.textContent('.dynamic')).toBe('loaded')
    // a page reloads on its first update after an error, so it gets one now
    editFile('dynamic.js', (code) => code.replace("'loaded'", "'loaded-2'"))
    await expect.poll(() => otherPage.textContent('.dynamic')).toBe('loaded-2')

    editFile('dynamic.js', (code) => code.replace("'loaded-2')", "'loaded-2'"))
    await expect.poll(() => page.isVisible('vite-error-overlay')).toBe(true)
    editFile('dynamic.js', (code) =>
      code.replace("'loaded-2'", "'loaded-fixed')"),
    )
    await expect
      .poll(() => otherPage.textContent('.dynamic'))
      .toBe('loaded-fixed')
    await expect.poll(() => page.isVisible('vite-error-overlay')).toBe(false)
    await expect.poll(() => page.textContent('.hmr')).toBe('hello')
  })

  // BUNDLED -> GENERATING_HMR_PATCH -> BUNDLED
  test('generate hmr patch', async () => {
    await expect.poll(() => page.textContent('.hmr')).toBe('hello')
    const hmrPatchFileRes = page.waitForResponse(/\/__rolldown_hmr_patch\.js\?/)
    editFile('hmr.js', (code) =>
      code.replace("const foo = 'hello'", "const foo = 'hello1'"),
    )
    try {
      await expect.poll(() => page.textContent('.hmr')).toBe('hello1')

      const response = await hmrPatchFileRes
      expect(response.headers()['content-type']).toBe('text/javascript')
      expect(response.headers()['cache-control']).toBe('no-store')
      // ensure that the generated hmr patch contains ESM syntax
      // so that it's not possible to load it in a <script> tag without type="module"
      // which would allow cross origin reads
      const code = await response.text()
      const mapUrl = code.match(
        /\n; export \{\}\n\/\/# sourceMappingURL=(\S+)$/,
      )?.[1]
      expect(mapUrl).toMatch(/^\/__rolldown_payload_map_p\d+\.map$/)

      const map = await page.request.get(new URL(mapUrl!, page.url()).href)
      expect(map.status()).toBe(200)
      expect(map.headers()['content-type']).toBe('application/json')
      const { version, sources } = await map.json()
      expect(version).toBe(3)
      expect(
        sources.map((source: string) => new URL(source, map.url()).pathname),
      ).toContain('/hmr.js')
      // with this Accept, the SPA fallback does not answer for the map route
      for (const unknownId of ['p999999', 'l999999']) {
        const unknownMap = await page.request.get(
          new URL(`/__rolldown_payload_map_${unknownId}.map`, page.url()).href,
          { headers: { accept: 'application/json' } },
        )
        expect(unknownMap.status(), unknownId).toBe(404)
      }
    } finally {
      editFile('hmr.js', (code) =>
        code.replace("const foo = 'hello1'", "const foo = 'hello'"),
      )
    }
    await expect.poll(() => page.textContent('.hmr')).toContain('hello')
    await expect.poll(() => page.textContent('.asset')).toMatch(assetUrl)
  })

  // BUNDLED -> GENERATING_HMR_PATCH -> GENERATING_HMR_PATCH -> BUNDLED
  test('continuous generate hmr patch', async () => {
    editFile('hmr.js', (code) =>
      code.replace(
        "const foo = 'hello'",
        "const foo = 'hello1'\n" + '// @delay-transform',
      ),
    )
    await setTimeout(100)
    editFile('hmr.js', (code) =>
      code.replace("const foo = 'hello1'", "const foo = 'hello2' "),
    )
    await expect.poll(() => page.textContent('.hmr')).toBe('hello2')

    editFile('hmr.js', (code) =>
      code.replace(
        "const foo = 'hello2' \n" + '// @delay-transform',
        "const foo = 'hello'",
      ),
    )
    await expect.poll(() => page.textContent('.hmr')).toBe('hello')
  })

  test('applies an update that was pushed before the output ran', async () => {
    const original = readFile('hmr.js')
    await expect.poll(() => page.textContent('.hmr')).toBe('hello')

    const release = promiseWithResolvers<void>()
    const entryRequested = promiseWithResolvers<void>()
    const entryUrl = '**/assets/index.js'
    await page.route(entryUrl, async (route) => {
      // fetched before the edit, so it is the output from before the push
      const response = await route.fetch()
      entryRequested.resolve()
      await release.promise
      await route.fulfill({ response })
    })
    onTestFinished(async () => {
      release.resolve()
      await page.unroute(entryUrl)
      addFile('hmr.js', original)
      await expect.poll(() => page.textContent('.hmr')).toBe('hello')
    })

    const clientConnected = promiseWithResolvers<void>()
    const pushed = promiseWithResolvers<void>()
    page.once('websocket', (ws) => {
      ws.on('framesent', ({ payload }) => {
        if (String(payload).includes('vite:client-connected')) {
          clientConnected.resolve()
        }
      })
      ws.on('framereceived', ({ payload }) => {
        if (String(payload).includes('"bundled-dev-update"')) pushed.resolve()
      })
    })

    const reload = page.reload()
    await entryRequested.promise
    await clientConnected.promise
    editFile('hmr.js', (code) =>
      code.replace("const foo = 'hello'", "const foo = 'hello-pushed'"),
    )
    await pushed.promise
    release.resolve()
    await reload
    await expect.poll(() => page.textContent('.hmr')).toBe('hello-pushed')
  })

  /**
   * Makes the page late: `hello` keeps back its hello and every message after
   * it, in order, on an open socket. `connection` opens no socket to the
   * server, so nothing the server sends reaches the page. `release()` lets
   * the page go on.
   */
  async function holdPage(late: 'hello' | 'connection') {
    let held: (string | Buffer)[] | undefined = []
    let flush = (_messages: (string | Buffer)[]) => {}
    await page.routeWebSocket(/.*/, (ws) => {
      let server = late === 'hello' || !held ? ws.connectToServer() : undefined
      ws.onMessage((message) => {
        if (
          held &&
          (!server ||
            held.length > 0 ||
            String(message).includes('vite:client-connected'))
        ) {
          held.push(message)
        } else {
          server!.send(message)
        }
      })
      flush = (messages) => {
        server ??= ws.connectToServer()
        for (const message of messages) server.send(message)
      }
    })
    onTestFinished(() => page.unrouteAll({ behavior: 'ignoreErrors' }))
    return {
      release() {
        const messages = held!
        held = undefined
        flush(messages)
      },
    }
  }

  for (const late of ['hello', 'connection'] as const) {
    test(`a page whose ${late} comes after an update still gets it`, async () => {
      await expect.poll(() => page.textContent('.hmr')).toBe('hello')

      const latePage = await holdPage(late)
      onTestFinished(async () => {
        editFile('hmr.js', (code) =>
          code.replace("const foo = 'hello-late'", "const foo = 'hello'"),
        )
        await expect.poll(() => page.textContent('.hmr')).toBe('hello')
      })

      await page.reload()
      await page.waitForFunction(() => document.readyState === 'complete')
      const serverLogIndex = serverLogs.length
      editFile('hmr.js', (code) =>
        code.replace("const foo = 'hello'", "const foo = 'hello-late'"),
      )
      // the push goes out while the page is held
      await expect
        .poll(() =>
          serverLogs
            .slice(serverLogIndex)
            .some((l) => l.includes('hmr update') && l.includes('hmr.js')),
        )
        .toBe(true)
      latePage.release()

      await expect.poll(() => page.textContent('.hmr')).toBe('hello-late')
    })
  }

  test('the error page of a failed request keeps its overlay', async () => {
    let hellos = 0
    const onHello = () => hellos++
    viteServer.ws.on('vite:client-connected', onHello)
    const errorPage = await browser.newPage()
    onTestFinished(async () => {
      viteServer.ws.off('vite:client-connected', onHello)
      await errorPage.close()
      // the open page got the error of the request too
      await page.reload()
    })
    await errorPage.goto(`${viteTestUrl}/__fail-request`)
    await expect
      .poll(() => errorPage.isVisible('vite-error-overlay'))
      .toBe(true)
    // the client of the error page says hello, and gets the server state
    await expect.poll(() => hellos).toBe(1)
    await setTimeout(300)
    expect(await errorPage.isVisible('vite-error-overlay')).toBe(true)
  })

  test('a page that connects after a build error shows it, and its fix clears it', async () => {
    await expect.poll(() => page.textContent('.hmr')).toBe('hello')

    const original = readFile('hmr.js')
    const latePage = await holdPage('connection')
    onTestFinished(async () => {
      editFile('hmr.js', () => original)
      await expect.poll(() => page.isVisible('vite-error-overlay')).toBe(false)
      await expect.poll(() => page.textContent('.hmr')).toBe('hello')
    })

    await page.reload()
    await page.waitForFunction(() => document.readyState === 'complete')
    const serverLogIndex = serverLogs.length
    editFile('hmr.js', (code) =>
      code.replace("const foo = 'hello'", "const foo = 'hello"),
    )
    // the error goes out while the page is held
    await expect
      .poll(() => serverLogs.slice(serverLogIndex))
      .toContainEqual(expect.stringContaining('Build error'))
    latePage.release()
    await expect.poll(() => page.isVisible('vite-error-overlay')).toBe(true)

    editFile('hmr.js', (code) =>
      code.replace("const foo = 'hello", "const foo = 'hello-fixed'"),
    )
    await expect.poll(() => page.isVisible('vite-error-overlay')).toBe(false)
    await expect.poll(() => page.textContent('.hmr')).toBe('hello-fixed')
  })

  // an asset added by an HMR patch is emitted without `onOutput`, so it must be
  // served via `onAdditionalAssets`. https://github.com/vitejs/vite/issues/22596
  test('hmr patch serves a newly emitted asset', async () => {
    const original = readFile('hmr-asset.js')
    await expect
      .poll(() => page.getAttribute('#hmr-asset-image', 'alt'))
      .toBe('hmr-asset')

    const assetResponse = page.waitForResponse(/hmr-asset-[\w-]+\.png/)
    editFile(
      'hmr-asset.js',
      (code) =>
        `import imageUrl from './hmr-asset.png'\n` +
        code.replace('/* @asset-src */', 'img.src = imageUrl'),
    )
    onTestFinished(() => {
      addFile('hmr-asset.js', original)
    })

    // the image only decodes if the emitted asset was served (not a 404)
    await expect
      .poll(() =>
        page
          .$eval(
            '#hmr-asset-image',
            (img: HTMLImageElement) => img.complete && img.naturalWidth > 0,
          )
          .catch(() => false),
      )
      .toBe(true)
    const src = await page.getAttribute('#hmr-asset-image', 'src')
    expect(src).toMatch(/\/assets\/hmr-asset-[\w-]+\.png/)
    expect((await assetResponse).status()).toBe(200)
  })

  test('worker with ?worker query', async () => {
    await expect
      .poll(() => page.textContent('.worker-query'))
      .toBe('worker-query')
    editFile('worker-query.js', (code) =>
      code.replace(
        "const msg = 'worker-query'",
        "const msg = 'worker-query-updated'",
      ),
    )
    await expect
      .poll(() => page.textContent('.worker-query'))
      .toBe('worker-query-updated')

    editFile('worker-query.js', (code) =>
      code.replace(
        "const msg = 'worker-query-updated'",
        "const msg = 'worker-query'",
      ),
    )
    await expect
      .poll(() => page.textContent('.worker-query'))
      .toBe('worker-query')
  })

  test('worker with new URL', async () => {
    await expect.poll(() => page.textContent('.worker-url')).toBe('worker-url')
    editFile('worker-url.js', (code) =>
      code.replace(
        "const msg = 'worker-url'",
        "const msg = 'worker-url-updated'",
      ),
    )
    await expect
      .poll(() => page.textContent('.worker-url'))
      .toBe('worker-url-updated')

    editFile('worker-url.js', (code) =>
      code.replace(
        "const msg = 'worker-url-updated'",
        "const msg = 'worker-url'",
      ),
    )
    await expect.poll(() => page.textContent('.worker-url')).toBe('worker-url')
  })

  // The importer self-accepts, so this update arrives as an HMR patch. A patch
  // skips the generate phase, so without the worker files being emitted earlier
  // it ships a URL for a file that was never written.
  test('worker updated through an HMR patch is served', async () => {
    const original = readFile('worker-accept-src.js')
    onTestFinished(async () => {
      addFile('worker-accept-src.js', original)
      await expect
        .poll(() => page.textContent('.worker-accept'))
        .toBe('worker-accept')
    })

    await expect
      .poll(() => page.textContent('.worker-accept'))
      .toBe('worker-accept')

    // survives an HMR patch, but not a page reload
    await page.evaluate(() => {
      ;(window as any).__workerAcceptKeptAlive = true
    })

    editFile('worker-accept-src.js', (code) =>
      code.replace("'worker-accept'", "'worker-accept-updated'"),
    )
    await expect
      .poll(() => page.textContent('.worker-accept'))
      .toBe('worker-accept-updated')

    expect(
      await page.evaluate(() => (window as any).__workerAcceptKeptAlive),
    ).toBe(true)
  })

  // The inner worker is bundled on its own, so a patch that emits only the
  // worker it just resolved leaves one of the two files unserved.
  test('nested worker updated through an HMR patch is served', async () => {
    const original = readFile('worker-nested-inner.js')
    onTestFinished(async () => {
      addFile('worker-nested-inner.js', original)
      await expect
        .poll(() => page.textContent('.worker-nested'))
        .toBe('nested-outer+nested-inner')
    })

    await expect
      .poll(() => page.textContent('.worker-nested'))
      .toBe('nested-outer+nested-inner')

    // survives an HMR patch, but not a page reload
    await page.evaluate(() => {
      ;(window as any).__workerNestedKeptAlive = true
    })

    editFile('worker-nested-inner.js', (code) =>
      code.replace("'nested-inner'", "'nested-inner-updated'"),
    )
    await expect
      .poll(() => page.textContent('.worker-nested'))
      .toBe('nested-outer+nested-inner-updated')

    expect(
      await page.evaluate(() => (window as any).__workerNestedKeptAlive),
    ).toBe(true)
  })

  // The entry of an inline worker is embedded as a blob, but assets it
  // references are still emitted as files. A patch skips the generate phase,
  // so without emitting them during `load` the new asset URL is never served.
  test('inline worker asset updated through an HMR patch is served', async () => {
    const urlRe = /worker-inline-asset-data-[\w-]+\.txt/
    const originalData = readFile('worker-inline-asset-data.txt')
    const originalSrc = readFile('worker-inline-asset-src.js')
    onTestFinished(async () => {
      addFile('worker-inline-asset-data.txt', originalData)
      addFile('worker-inline-asset-src.js', originalSrc)
      await expect
        .poll(() => page.textContent('.worker-inline-asset'))
        .toContain('#inline-asset-label-v1#inline-asset-v1\n')
    })

    const displayedAsset = async () =>
      (await page.textContent('.worker-inline-asset'))!.split('#')

    await expect
      .poll(() => page.textContent('.worker-inline-asset'))
      .toContain('#inline-asset-label-v1#inline-asset-v1\n')
    const [urlBefore] = await displayedAsset()
    expect(urlBefore).toMatch(urlRe)

    // survives an HMR patch, but not a page reload
    await page.evaluate(() => {
      ;(window as any).__workerInlineAssetKeptAlive = true
    })

    // Editing the asset alone does not propagate to the worker module (it is
    // not part of the main module graph). The following worker edit re-runs
    // the sub-build, which picks up the edited asset with a new content hash.
    editFile('worker-inline-asset-data.txt', (code) =>
      code.replace('inline-asset-v1', 'inline-asset-version-2'),
    )
    editFile('worker-inline-asset-src.js', (code) =>
      code.replace('inline-asset-label-v1', 'inline-asset-label-version-2'),
    )
    await expect
      .poll(() => page.textContent('.worker-inline-asset'))
      .toContain('#inline-asset-label-version-2#inline-asset-version-2\n')
    const [urlAfter] = await displayedAsset()
    expect(urlAfter).toMatch(urlRe)
    expect(urlAfter).not.toBe(urlBefore)

    expect(
      await page.evaluate(() => (window as any).__workerInlineAssetKeptAlive),
    ).toBe(true)
  })

  test('lazy bundling', async () => {
    const responsePromise = page.waitForResponse((res) => {
      const url = new URL(res.url())
      return (
        url.pathname === '/__rolldown_hmr_patch.js' && url.searchParams.has('l')
      )
    })
    await page.click('#load-dynamic')
    await expect.poll(() => page.textContent('.dynamic')).toBe('loaded')

    // the chunk links its sourcemap, so the page downloads it only for devtools
    const response = await responsePromise
    const code = await response.text()
    expect(code).not.toContain('sourceMappingURL=data:')
    const url = code.match(/\/\/# sourceMappingURL=(.+)$/m)?.[1]
    expect(url).toMatch(/^\/__rolldown_payload_map_l\d+\.map$/)

    const mapUrl = new URL(url!, response.url())
    const map = await (await page.request.get(mapUrl.href)).json()
    expect(map.version).toBe(3)
    expect(map.mappings.length).toBeGreaterThan(0)
    // the sources resolve against the map URL as they do for an output chunk
    const dynamic = map.sources
      .map((source: string) => new URL(source, mapUrl).pathname)
      .find((source: string) => source.endsWith('dynamic.js'))
    expect(dynamic).toBe('/dynamic.js')
  })

  test('preserves import.meta.hot.data across updates', async () => {
    await expect.poll(() => page.textContent('.data-count')).toBe('1')
    await expect.poll(() => page.textContent('.data-disposed')).toBe('0')

    editFile('data.js', (code) =>
      code.replace(
        "globalThis.__hmrBump = 'initial'",
        "globalThis.__hmrBump = 'first-update'",
      ),
    )
    await expect.poll(() => page.textContent('.data-count')).toBe('2')
    await expect.poll(() => page.textContent('.data-disposed')).toBe('1')

    editFile('data.js', (code) =>
      code.replace(
        "globalThis.__hmrBump = 'first-update'",
        "globalThis.__hmrBump = 'second-update2'",
      ),
    )
    await expect.poll(() => page.textContent('.data-count')).toBe('3')
    await expect.poll(() => page.textContent('.data-disposed')).toBe('2')
  })

  test('invalidate', async () => {
    const original = readFile('invalidation-child.js')
    onTestFinished(() => addFile('invalidation-child.js', original))

    await expect
      .poll(() => page.textContent('.invalidation-parent'))
      .toBe('child')
    const logIndex = browserLogs.length
    await page.evaluate(() => ((window as any).__beforeInvalidate = true))
    editFile('invalidation-child.js', (code) =>
      code.replace("'child'", "'child updated'"),
    )
    // `hot.invalidate()` is handled client-side; the update propagates to the
    // parent, whose code the client requests from the server, and the parent
    // runs again in place
    await expect
      .poll(() => page.textContent('.invalidation-parent'))
      .toBe('child updated')
    expect(await page.evaluate(() => (window as any).__beforeInvalidate)).toBe(
      true,
    )
    expect(
      browserLogs
        .slice(logIndex)
        .some(
          (l) => l.includes('invalidate') && l.includes('invalidation-child'),
        ),
    ).toBe(true)
  })

  test('never-executed accept falls back to a full reload', async () => {
    await expect
      .poll(() => page.textContent('.invalidation-parent'))
      .toBe('child')

    const original = readFile('dead-accept.js')
    onTestFinished(async () => {
      addFile('dead-accept.js', original)
      await expect
        .poll(() => page.textContent('.dead-accept'))
        .toBe('dead-accept')
    })

    await expect
      .poll(() => page.textContent('.dead-accept'))
      .toBe('dead-accept')
    editFile('dead-accept.js', (code) =>
      code.replace("'dead-accept'", "'dead-accept-updated'"),
    )
    await expect
      .poll(() => page.textContent('.dead-accept'))
      .toBe('dead-accept-updated')
  })

  test('a full reload navigates once, onto the rebuilt bundle', async () => {
    const original = readFile('dead-accept.js')

    // the client must not navigate on its own decision: it sends
    // `vite:bundled-dev:reload-needed` and the server answers `full-reload`
    // only after the rebuilt bundle is served — so the page never sees the
    // bundling-fallback document and loads exactly once
    let documentLoads = 0
    let sawFallbackPage = false
    const onResponse = async (response: Response) => {
      if (response.request().resourceType() !== 'document') return
      documentLoads++
      if ((await response.text()).includes('__vite_is_fallback_page__')) {
        sawFallbackPage = true
      }
    }
    page.on('response', onResponse)
    onTestFinished(async () => {
      page.off('response', onResponse)
      addFile('dead-accept.js', original)
      await expect
        .poll(() => page.textContent('.dead-accept'))
        .toBe('dead-accept')
    })

    const serverLogIndex = serverLogs.length
    editFile('dead-accept.js', (code) =>
      code.replace("'dead-accept'", "'dead-accept-reloaded'"),
    )
    await expect
      .poll(() => page.textContent('.dead-accept'))
      .toBe('dead-accept-reloaded')

    await expect
      .poll(() =>
        serverLogs
          .slice(serverLogIndex)
          .some((l) => l.includes('bundling for page reload')),
      )
      .toBe(true)

    // give a hypothetical second navigation time to happen before counting
    await setTimeout(300)
    expect(documentLoads).toBe(1)
    expect(sawFallbackPage).toBe(false)
  })

  test('editing a worker-only module without accept reloads the page', async () => {
    const original = readFile('worker-plain-dep.js')
    onTestFinished(async () => {
      // the restore edit itself makes the page client reload; a manual
      // `page.reload()` here would race the rebuild and lose the update
      addFile('worker-plain-dep.js', original)
      await expect
        .poll(() => page.textContent('.worker-plain'))
        .toBe('worker-plain')
    })

    await expect
      .poll(() => page.textContent('.worker-plain'))
      .toBe('worker-plain')
    editFile('worker-plain-dep.js', (code) =>
      code.replace("'worker-plain'", "'worker-plain-updated'"),
    )
    await expect
      .poll(() => page.textContent('.worker-plain'))
      .toBe('worker-plain-updated')
  })

  test('a lazy route that does not compile answers 500, and a later import works', async () => {
    const original = readFile('lazy-error.js')
    onTestFinished(() => addFile('lazy-error.js', original))
    const serverLogIndex = serverLogs.length
    // the route is not compiled yet, so the edit sends no update
    editFile('lazy-error.js', (code) => code.replace('=', '= ;'))

    const failed = page.waitForResponse((res) => {
      const url = new URL(res.url())
      return (
        url.pathname === '/__rolldown_hmr_patch.js' && url.searchParams.has('l')
      )
    })
    await page.click('#load-lazy-error')
    expect((await failed).status()).toBe(500)
    expect(serverLogs.slice(serverLogIndex)).toContainEqual(
      expect.stringContaining('Failed to render the HMR payload'),
    )
    await expect.poll(() => page.textContent('.lazy-error')).toBe('failed')
    expect(await page.$('vite-error-overlay')).toBeNull()

    addFile('lazy-error.js', original)
    await page.click('#load-lazy-error')
    await expect
      .poll(() => page.textContent('.lazy-error'))
      .toBe('lazy-error-loaded')
  })

  test('requests for the output of another dev server get a reload body', async () => {
    for (const url of [
      '/__rolldown_hmr_patch.js?s=0&g=0&l=bAQ',
      '/__rolldown_hmr_patch.js?s=0&g=0',
    ]) {
      const response = await page.request.get(new URL(url, page.url()).href)
      expect(response.status()).toBe(200)
      expect(await response.text()).toMatch(
        /^__rolldown_runtime__\.reloadNeeded\(".+"\);\nexport \{\}/,
      )
    }
  })

  test('a have-set token works for one request', async () => {
    const token = await page.evaluate(async () => {
      const runtime = (globalThis as any).__rolldown_runtime__
      const response = await fetch('/__rolldown_hmr_have', {
        method: 'POST',
        headers: { 'content-type': 'application/x-rolldown-hmr-have' },
        body: runtime.encodeHave(new Set()),
      })
      return response.text()
    })
    // the default `server.cors` allows localhost origins only
    const foreign = await fetch(new URL('/__rolldown_hmr_have', page.url()), {
      method: 'POST',
      headers: {
        origin: 'https://example.com',
        'content-type': 'application/x-rolldown-hmr-have',
      },
      body: 's=0',
    })
    // the route stores the body, but no CORS header lets that origin read the token
    expect(foreign.status).toBe(200)
    expect(foreign.headers.get('content-type')).toBe('text/plain')
    expect(foreign.headers.get('access-control-allow-origin')).toBeNull()
    // only POST is handled
    const get = await page.request.get(
      new URL('/__rolldown_hmr_have', page.url()).href,
      { headers: { accept: 'application/json' } },
    )
    expect(get.status()).toBe(404)
    const tokenReload =
      '__rolldown_runtime__.reloadNeeded("the have-set token is unknown or expired")'
    const url = new URL(`/__rolldown_hmr_patch.js?t=${token}&n=1`, page.url())
    const first = await page.request.get(url.href)
    expect(first.status()).toBe(200)
    expect(await first.text()).not.toContain(tokenReload)
    const again = await page.request.get(url.href)
    expect(again.status()).toBe(200)
    expect(await again.text()).toContain(tokenReload)
  })

  // Blocked by https://github.com/rolldown/rolldown/issues/10340
  test.skip('chained invalidate in an import cycle settles', async () => {
    const original = readFile('cycle-a.js')
    onTestFinished(async () => {
      addFile('cycle-a.js', original)
      await page.reload()
      await expect.poll(() => page.textContent('.cycle')).toBe('cycle')
    })

    const invalidateCount = () =>
      browserLogs.filter(
        (l) => l.includes('invalidate') && l.includes('cycle-b'),
      ).length

    await expect.poll(() => page.textContent('.cycle')).toBe('cycle')
    editFile('cycle-a.js', (code) => code.replace("'cycle'", "'cycle-updated'"))
    await expect.poll(() => page.textContent('.cycle')).toBe('cycle-updated')

    // the invalidate count must stop growing once the update settles
    await setTimeout(1000)
    const settled = invalidateCount()
    await setTimeout(1000)
    expect(invalidateCount()).toBe(settled)
    expect(settled).toBeLessThanOrEqual(2)
  })
}
