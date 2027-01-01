import { expect, test } from 'vitest'
import { isBuild, page, viteTestUrl } from '~utils'

const attackerUrl = 'http://attacker.example/x.js'

// The legacy loader snippets are only injected into the built HTML. This test
// intercepts the page response to inject a DOM-clobbering element before the
// loader's tags and then asserts that the real legacy assets still load.
test.runIf(isBuild)(
  'legacy entry with clobbered id still loads the real entry',
  async () => {
    const attackerRequests: string[] = []
    await using _route1 = await page.route(
      '**/attacker.example/**',
      (route) => {
        attackerRequests.push(route.request().url())
        return route.abort()
      },
    )
    await using _route2 = await page.route(viteTestUrl + '/', async (route) => {
      const response = await route.fetch()
      let html = await response.text()
      // a stored, sanitized element that wins the entry id lookup
      html = html.replace(
        '<script',
        `<span id="vite-legacy-entry" data-src="${attackerUrl}"></span><script`,
      )
      await route.fulfill({ response, body: html })
    })

    await page.goto(viteTestUrl + '/')
    await expect.poll(() => page.textContent('#app')).toMatch('Hello')
    expect(attackerRequests).toStrictEqual([])
  },
)
