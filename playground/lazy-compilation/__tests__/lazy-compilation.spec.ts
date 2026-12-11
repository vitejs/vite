import { describe, expect, onTestFinished, test } from 'vitest'
import {
  factoryPattern,
  isBundledDev,
  page,
  promiseWithResolvers,
} from '~utils'

// Regression test for rolldown/rolldown#10774.
//
// A lazy chunk omits every factory the client already holds. The client lists
// them in the request itself, so a response that left the server but did not
// reach the page yet cannot make a later chunk omit a factory. If it did, the
// later chunk would omit a shared factory and `initModule` would throw
// `MissingFactoryError` in the browser.
//
// The spec makes that window deterministic with Playwright routing: A's
// response is fetched from the server (so the server finished writing it) but
// held back from the page until B has been requested and evaluated.
//
// Both tests share one page session on purpose: the second test continues from
// the state the first test leaves behind, a page that ran A and B.

/**
 * Records the body of every pull before the page gets it. `hold` can delay
 * the delivery of a body.
 */
async function recordPulls(hold?: (body: string) => Promise<void>) {
  const bodies: string[] = []
  const handled: Promise<void>[] = []
  const router = await page.route('**/__rolldown_hmr_patch.js?*', (route) => {
    const done = (async () => {
      const response = await route.fetch()
      const body = await response.text()
      bodies.push(body)
      await hold?.(body)
      await route.fulfill({ response })
    })()
    handled.push(done)
    return done
  })
  onTestFinished(async () => {
    // disposing the route first makes a pending `fulfill` throw
    await Promise.allSettled(handled)
    await router.dispose()
  })
  return (file: string) => {
    const body = bodies.find((body) => factoryPattern(file).test(body))
    expect(body, `the pull that brings ${file}`).toBeDefined()
    return body!
  }
}

describe.runIf(isBundledDev)('lazy compilation', () => {
  test('a chunk compiled while an earlier chunk is still in flight carries the shared factory', async () => {
    const aFetched = promiseWithResolvers<void>()
    const releaseA = promiseWithResolvers<void>()
    const pullOf = await recordPulls(async (body) => {
      if (factoryPattern('page-a.js').test(body)) {
        aFetched.resolve()
        await releaseA.promise
      }
    })

    try {
      await page.click('#route-a-btn')
      await aFetched.promise

      // B is requested while A's bytes are held back from the page, so the
      // client does not hold shared.js yet and B must carry it.
      await page.click('#route-b-btn')
      await expect
        .poll(() => page.textContent('#route-b-content'))
        .toBe('B:shared-value')
      expect(pullOf('page-b.js')).toMatch(factoryPattern('shared.js'))

      releaseA.resolve()
      await expect
        .poll(() => page.textContent('#route-a-content'))
        .toBe('A:shared-value')
      expect(pullOf('page-a.js')).toMatch(factoryPattern('shared.js'))
    } finally {
      releaseA.resolve()
    }
  })

  test('a chunk requested after the earlier chunks were evaluated omits the shared factory', async () => {
    const pullOf = await recordPulls()
    await page.click('#route-c-btn')
    await expect
      .poll(() => page.textContent('#route-c-content'))
      .toBe('C:shared-value')

    expect(pullOf('page-c.js')).not.toMatch(factoryPattern('shared.js'))
  })
})
