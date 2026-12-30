import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, onTestFinished, test } from 'vitest'
import { createLogger } from '../..'
import { normalizePath } from '../../utils'
import { createTestServer } from '../testUtils'

for (const cacheDir of ['node_modules/.vite', 'custom-cache']) {
  test(`does not warn on non-analyzable dynamic imports in optimized deps (${cacheDir})`, async () => {
    const root = fs.mkdtempSync(
      path.join(fs.realpathSync(os.tmpdir()), 'vite-optimizer-import-warning-'),
    )
    onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }))

    fs.writeFileSync(path.join(root, 'package.json'), '{"type":"module"}')
    const depDir = path.join(root, 'node_modules', 'warn-dep')
    fs.mkdirSync(depDir, { recursive: true })
    fs.writeFileSync(
      path.join(depDir, 'package.json'),
      JSON.stringify({
        name: 'warn-dep',
        version: '1.0.0',
        type: 'module',
        main: 'index.js',
      }),
    )
    const dynamicImport = `
      export const load = (url) => import(url)
      export const loadWithOptions = (opts) =>
        import('https://example.test/module.js', opts)
    `
    fs.writeFileSync(path.join(depDir, 'index.js'), dynamicImport)
    fs.writeFileSync(
      path.join(root, 'entry.js'),
      'export { load, loadWithOptions } from "warn-dep"',
    )
    fs.writeFileSync(path.join(root, 'own.js'), dynamicImport)

    const warnings: string[] = []
    const logger = createLogger('warn')
    logger.warn = (msg) => warnings.push(msg)
    const server = await createTestServer({
      configFile: false,
      root,
      cacheDir,
      experimental: { importAttributes: true },
      customLogger: logger,
      optimizeDeps: { noDiscovery: true, include: ['warn-dep'] },
      server: { port: 0, host: '127.0.0.1', ws: false },
    })
    await server.listen()
    await server.transformRequest('/entry.js')

    const optimizer = server.environments.client.depsOptimizer!
    const dep =
      optimizer.metadata.optimized['warn-dep'] ??
      optimizer.metadata.discovered['warn-dep']
    expect(dep).toBeDefined()
    await dep.processing
    const url = '/' + normalizePath(path.relative(root, dep.file))

    const result = await server.transformRequest(`${url}?v=${dep.browserHash}`)
    expect(result?.code).toContain('__vite__injectQuery')
    const importWarnings = () =>
      warnings.filter((msg) =>
        msg.includes('The above dynamic import cannot be analyzed'),
      )
    const optionsWarnings = () =>
      warnings.filter((msg) =>
        msg.includes(
          'Vite cannot statically analyze these dynamic import options',
        ),
      )
    expect(importWarnings()).toHaveLength(0)
    expect(optionsWarnings()).toHaveLength(0)

    await server.transformRequest('/own.js')
    expect(importWarnings()).toHaveLength(1)
    expect(optionsWarnings()).toHaveLength(1)
  })
}
