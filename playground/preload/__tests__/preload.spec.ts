import { describe, expect, test } from 'vitest'
import { browserLogs, getColor, isBuild, listAssets, page } from '~utils'

test('should have no 404s', () => {
  browserLogs.forEach((msg) => {
    expect(msg).not.toMatch('404')
  })
})

describe.runIf(isBuild)('build', () => {
  test('dynamic import', async () => {
    await page.waitForSelector('#done')
    expect(await page.textContent('#done')).toBe('ran js')
  })

  test('retries a stylesheet preload in place after it fails', async () => {
    let requestCount = 0
    await page.route(/\/assets\/hello-.*\.css$/, async (route) => {
      requestCount++
      if (requestCount === 1) {
        await route.abort()
      } else {
        await route.continue()
      }
    })
    await page.evaluate(() => {
      window.addEventListener(
        'vite:preloadError',
        () => {
          document.documentElement.dataset.preloadError = 'true'
        },
        { once: true },
      )
    })

    await page.click('#hello .load')
    await page.waitForFunction(
      () => document.documentElement.dataset.preloadError === 'true',
    )

    const stylesheetSelector = 'link[rel="stylesheet"][href*="/assets/hello-"]'
    expect(await page.locator(stylesheetSelector).count()).toBe(1)
    await page.locator(stylesheetSelector).evaluate((failedLink) => {
      const marker = document.createElement('meta')
      marker.id = 'css-precedence-marker'
      failedLink.after(marker)
    })

    await page.click('#hello .load')
    await page.waitForSelector('#hello output')

    expect(requestCount).toBe(2)
    expect(await getColor('#hello .msg')).toBe('red')
    // make sure the link tag exists in the same place
    // so that the precedence of the CSS link is maintained
    expect(
      await page
        .locator(stylesheetSelector)
        .evaluate(
          (link) => link.nextElementSibling?.id === 'css-precedence-marker',
        ),
    ).toBe(true)
  })

  test('reports a failed stylesheet to all imports that wait for it', async () => {
    const stylesheet = /\/assets\/hello-.*\.css$/
    let requestCount = 0
    await page.reload()
    await page.waitForSelector('#done')
    await page.route(stylesheet, (route) => {
      requestCount++
      return route.abort()
    })
    await page.evaluate(() => {
      window.addEventListener('vite:preloadError', ({ payload }) => {
        document.body.insertAdjacentHTML(
          'beforeend',
          `<div class="preload-error">${payload.message}</div>`,
        )
      })
      const button = document.querySelector<HTMLElement>('#hello .load')
      button.click()
      button.click()
    })

    const error = expect.stringMatching(
      /^Unable to preload CSS for .*\/assets\/hello-/,
    )
    await expect
      .poll(() => page.locator('.preload-error').allTextContents())
      .toStrictEqual([error, error])
    expect(requestCount).toBe(1)
    await page.unroute(stylesheet)
  })

  const runWorker = () => {
    const workerFile = listAssets('normal').find((file) =>
      file.startsWith('worker-'),
    )
    return page.evaluate(
      (url) =>
        new Promise((resolve) => {
          const worker = new Worker(url, { type: 'module' })
          worker.addEventListener('message', (event) => resolve(event.data))
        }),
      `/assets/${workerFile}`,
    )
  }

  test('dynamic import in a worker', async () => {
    expect(await runWorker()).toStrictEqual({
      message: 'lazy [success] message from chunk.js',
    })
  })

  test('emits `vite:preloadError` in a worker', async () => {
    await page.route(/\/assets\/lazy-.*\.js$/, (route) => route.abort())

    const importError = expect.stringMatching(
      /^Failed to fetch dynamically imported module: .*\/lazy-/,
    )
    expect(await runWorker()).toStrictEqual({
      error: importError,
      preloadError: importError,
    })
  })

  test('dynamic import with comments', async () => {
    await page.click('#hello .load')
    await page.waitForSelector('#hello output')

    const html = await page.content()
    expect(html).toMatch(
      /link rel="modulepreload".*?href=".*?\/assets\/hello-[-\w]{8}\.js"/,
    )
    expect(html).toMatch(
      /link rel="stylesheet".*?href=".*?\/assets\/hello-[-\w]{8}\.css"/,
    )
  })

  test('does not re-preload a chunk already preloaded by the HTML', async () => {
    await page.reload()
    await page.waitForSelector('#done')
    await page.evaluate(
      (files) => {
        // links that a server could render for `hello.js` and its stylesheet
        for (const file of files) {
          document.head.insertAdjacentHTML(
            'beforeend',
            `<link crossorigin href="/assets/${file}" ${
              file.endsWith('.js')
                ? 'rel="modulepreload"'
                : 'rel="preload" as="style"'
            }>`,
          )
        }
      },
      listAssets('normal').filter((file) =>
        /^hello-.*\.(?:js|css)$/.test(file),
      ),
    )

    await page.click('#hello .load')
    await page.waitForSelector('#hello output')
    // only the stylesheet has to be added, as it was preloaded but not applied
    expect(
      await page
        .locator('link[href*="/assets/hello-"]')
        .evaluateAll((links) =>
          links.map((link) => (link as HTMLLinkElement).rel).sort(),
        ),
    ).toStrictEqual(['modulepreload', 'preload', 'stylesheet'])
    expect(await getColor('#hello .msg')).toBe('red')
  })

  test('removes load/error listeners once the preload link settles', async () => {
    await page.reload()
    await page.waitForSelector('#done')
    await page.click('#hello .load')
    await page.waitForSelector('#hello output')

    const client = await page.context().newCDPSession(page)
    try {
      const { result: link } = await client.send('Runtime.evaluate', {
        expression: `document.querySelector('link[rel="stylesheet"][href*="/assets/hello-"]')`,
      })
      expect(link.subtype).toBe('node')

      const { listeners } = await client.send('DOMDebugger.getEventListeners', {
        objectId: link.objectId!,
      })
      expect(
        listeners.filter(({ type }) => type === 'load' || type === 'error'),
      ).toStrictEqual([])
    } finally {
      await client.detach()
    }
  })
})
