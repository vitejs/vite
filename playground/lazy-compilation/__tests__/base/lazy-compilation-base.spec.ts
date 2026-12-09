import type { Response } from 'playwright-chromium'
import { describe, expect, onTestFinished, test } from 'vitest'
import { factoryPattern, isBundledDev, page } from '~utils'

// Regression test for https://github.com/vitejs/vite/issues/23216

describe.runIf(isBundledDev)('lazy compilation with a non-root base', () => {
  test('lazy imports are requested under base', async () => {
    const lazyResponses: { res: Response; body: Promise<string> }[] = []
    const onResponse = (res: Response) => {
      if (res.url().includes('/__rolldown_hmr_patch.js?')) {
        lazyResponses.push({ res, body: res.text() })
      }
    }
    page.on('response', onResponse)
    onTestFinished(() => {
      page.off('response', onResponse)
    })

    // A lazy import from the initial chunk
    await page.click('#route-a-btn')
    await expect
      .poll(() => page.textContent('#route-a-content'))
      .toBe('A:shared-value')

    // A lazy import from inside a lazy chunk
    await page.click('#route-nested-btn')
    await expect
      .poll(() => page.textContent('#route-nested-content'))
      .toBe('nested-inner')

    const bodies = await Promise.all(lazyResponses.map(({ body }) => body))
    for (const file of [
      'page-a.js',
      'page-nested.js',
      'page-nested-inner.js',
    ]) {
      expect(
        bodies.some((body) => factoryPattern(file).test(body)),
        file,
      ).toBe(true)
    }
    for (const { res } of lazyResponses) {
      expect(new URL(res.url()).pathname).toBe('/foo/__rolldown_hmr_patch.js')
      expect(res.status()).toBe(200)
    }
  })

  test('a query sent in a POST body is posted under base', async () => {
    const posts: string[] = []
    const pulls: Response[] = []
    const onResponse = (res: Response) => {
      const url = new URL(res.url())
      if (res.request().method() === 'POST') {
        posts.push(`${res.status()} ${url.pathname}`)
      } else if (url.pathname === '/foo/__rolldown_hmr_patch.js') {
        pulls.push(res)
      }
    }
    page.on('response', onResponse)
    // every query is longer than 0 characters, so every request posts first
    const maxQueryLength = await page.evaluate(() => {
      const runtime = (globalThis as any).__rolldown_runtime__
      const old = runtime.maxQueryLength
      runtime.maxQueryLength = 0
      return old
    })
    onTestFinished(async () => {
      page.off('response', onResponse)
      await page.evaluate((old) => {
        ;(globalThis as any).__rolldown_runtime__.maxQueryLength = old
      }, maxQueryLength)
    })

    await page.click('#route-b-btn')
    await expect
      .poll(() => page.textContent('#route-b-content'))
      .toBe('B:shared-value')
    expect(posts).toStrictEqual(['200 /foo/__rolldown_hmr_have'])
    // absolute, so a page on another origin (`server.origin`) still posts to Vite
    expect(
      await page.evaluate(() =>
        (globalThis as any).__rolldown_runtime__.haveUrl(),
      ),
    ).toBe(new URL('/foo/__rolldown_hmr_have', page.url()).href)
    expect(pulls.map((res) => new URL(res.url()).search)).toStrictEqual([
      expect.stringMatching(/^\?t=[\w-]+&n=\d+$/),
    ])
    const body = await pulls[0].text()
    expect(body).toMatch(factoryPattern('page-b.js'))
    // a posted lazy query keeps its map apart from the patches
    const mapUrl = body.match(/\/\/# sourceMappingURL=(\S+)$/)?.[1]
    expect(mapUrl).toMatch(/^\/foo\/__rolldown_payload_map_l\d+\.map$/)
    const map = await page.request.get(new URL(mapUrl!, page.url()).href)
    expect(map.status()).toBe(200)
  })
})
