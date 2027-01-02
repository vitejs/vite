import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, onTestFinished, test } from 'vitest'
import { normalizePath } from '../../utils'
import { createTestServer } from '../testUtils'

// #24693: the same bare import can refer to different workspace dependencies.
for (const dedupe of [false, true]) {
  test(`resolves optimized workspace dependencies with dedupe=${dedupe}`, async () => {
    const root = fs.mkdtempSync(
      path.join(fs.realpathSync(os.tmpdir()), 'vite-workspace-deps-'),
    )
    onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }))
    for (const [dir, version] of [
      ['', '1.0.0'],
      ['nested', '2.0.0'],
    ]) {
      const dep = path.join(root, dir, 'node_modules', 'shared-dep')
      fs.mkdirSync(dep, { recursive: true })
      fs.writeFileSync(
        path.join(dep, 'package.json'),
        JSON.stringify({ name: 'shared-dep', version, main: 'index.js' }),
      )
      fs.writeFileSync(
        path.join(dep, 'index.js'),
        `module.exports = '${version}'`,
      )
      fs.writeFileSync(path.join(root, dir, 'main.js'), "import 'shared-dep'")
    }
    const server = await createTestServer({
      root,
      configFile: false,
      logLevel: 'error',
      resolve: { dedupe: dedupe ? ['shared-dep'] : [] },
      optimizeDeps: { include: ['shared-dep'], entries: ['main.js'] },
      server: { middlewareMode: true, ws: false },
    })
    const client = server.environments.client
    const resolve = async (dir: string) => {
      const importer = normalizePath(path.join(root, dir, 'main.js'))
      const result = await client.pluginContainer.resolveId(
        'shared-dep',
        importer,
      )
      expect(result?.id).toContain('/.vite/deps/')
      return result!.id
    }
    const first = await resolve('')
    const second = await resolve('nested')
    expect(first === second).toBe(dedupe)
    expect(await resolve('nested')).toBe(second)
    expect(await resolve('')).toBe(first)
  })
}
