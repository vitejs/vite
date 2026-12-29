import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, test } from 'vitest'
import { createTestServer } from '../testUtils'

test('keeps special queries on JS imports in optimized dependencies', async (ctx) => {
  const root = fs.mkdtempSync(
    path.join(fs.realpathSync(os.tmpdir()), 'vite-optimizer-'),
  )
  ctx.onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }))
  const dep = path.join(root, 'node_modules/dep')
  const other = path.join(root, 'node_modules/other')
  fs.mkdirSync(dep, { recursive: true })
  fs.mkdirSync(other)
  fs.writeFileSync(path.join(dep, 'package.json'), '{}')
  fs.writeFileSync(path.join(other, 'package.json'), '{}')
  fs.writeFileSync(path.join(other, 'index.js'), 'export default 42')
  fs.writeFileSync(path.join(dep, 'worker.js'), 'export default 0')
  fs.writeFileSync(
    path.join(dep, 'index.js'),
    `export { default as url } from 'other/index?url'
     export { default as Worker } from './worker.js?worker'
     export { default as value } from 'other/index.js'`,
  )

  const server = await createTestServer({
    root,
    configFile: false,
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: ['dep'] },
  })
  const { optimized } = server.environments.client.depsOptimizer!.metadata
  const code = fs.readFileSync(optimized.dep.file, 'utf8')
  expect(code).toContain('/other/index.js?url')
  expect(code).toContain('/dep/worker.js?worker')
  expect(code).toContain('42')
})
