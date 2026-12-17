import { randomUUID } from 'node:crypto'
import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, onTestFinished, test } from 'vitest'
import { createTestServer } from '../../testUtils'

test('starting SSR preserves client glob invalidation when a file is added', async () => {
  const root = join(import.meta.dirname, 'fixture-hmr')
  const server = await createTestServer({
    configFile: false,
    root,
    logLevel: 'silent',
    optimizeDeps: { noDiscovery: true },
    server: {
      middlewareMode: true,
      watch: null,
      ws: false,
      perEnvironmentStartEndDuringDev: true,
    },
  })

  const transformClient = async () =>
    (await server.environments.client.transformRequest('/client.js'))?.code

  expect(await transformClient()).toContain('./match-existing.js')
  await expect(server.ssrLoadModule('/ssr.js')).resolves.toHaveProperty(
    'default',
    2,
  )

  const addedFile = `match-${randomUUID()}.js`
  const addedFilePath = join(root, addedFile)
  await writeFile(addedFilePath, 'export default 3', { flag: 'wx' })
  onTestFinished(() => rm(addedFilePath, { force: true }))
  server.watcher.emit('add', addedFilePath)

  await expect.poll(transformClient).toContain(`./${addedFile}`)
})
