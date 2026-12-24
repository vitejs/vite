import { expect, test } from 'vitest'
import { isBundled, page, serverLogs, viteServer } from '~utils'

test('renders the imported value', async () => {
  expect(await page.textContent('#result')).toBe('dependency, entry, 42')
})

const eagerEvaluationWarning = expect.stringContaining(
  'side effects run immediately',
)

test.runIf(!isBundled)(
  'evaluates a deferred import eagerly in the browser',
  async () => {
    expect(serverLogs).toContainEqual(eagerEvaluationWarning)
  },
)

test.runIf(!isBundled)(
  'evaluates a deferred import eagerly in SSR',
  async () => {
    const logIndex = serverLogs.length
    const { result } = await viteServer.ssrLoadModule('/main.js')
    expect(result).toBe('dependency, entry, 42')
    expect(serverLogs.slice(logIndex)).toContainEqual(eagerEvaluationWarning)
  },
)
