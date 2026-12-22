import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import type { InlineConfig, ViteDevServer } from '../..'
import { normalizePath } from '../../utils'
import { createTestServer } from '../testUtils'

let root: string

beforeEach(() => {
  root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'vite-multiple-versions-')),
  )
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

function write(files: Record<string, string>) {
  for (const [file, content] of Object.entries(files)) {
    const filePath = path.join(root, file)
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    fs.writeFileSync(filePath, content)
  }
}

function writeFoo(dir: string, version: string, instance = version) {
  write({
    [`${dir}/node_modules/foo/package.json`]: JSON.stringify({
      name: 'foo',
      version,
      main: 'index.js',
    }),
    [`${dir}/node_modules/foo/index.js`]: `module.exports = 'foo ${instance}'`,
    [`${dir}/node_modules/foo/sub.js`]: `module.exports = 'foo/sub ${instance}'`,
  })
}

// link `packages/<name>` to `app/node_modules/<name>`
function linkPackage(name: string, code: string) {
  write({
    [`packages/${name}/package.json`]: JSON.stringify({
      name,
      version: '1.0.0',
      type: 'module',
      main: 'index.js',
    }),
    [`packages/${name}/index.js`]: code,
  })
  fs.mkdirSync(path.join(root, 'app/node_modules'), { recursive: true })
  fs.symlinkSync(
    path.join(root, 'packages', name),
    path.join(root, 'app/node_modules', name),
    'junction',
  )
}

async function startServer(config: InlineConfig = {}) {
  const server = await createTestServer({
    configFile: false,
    root: path.join(root, 'app'),
    logLevel: 'silent',
    ...config,
    server: { fs: { strict: false }, ...config.server },
  })
  await server.listen()
  return server
}

// Returns the code of the module that `importer` gets when importing `id`
async function loadImported(
  server: ViteDevServer,
  importer: string,
  id: string,
) {
  const { client } = server.environments
  const importerPath = normalizePath(path.join(root, importer))
  const resolved = await client.pluginContainer.resolveId(id, importerPath)
  const result = await client.transformRequest(resolved!.id)
  return result!.code
}

const optimizedIds = (server: ViteDevServer) => {
  const { optimized, discovered } =
    server.environments.client.depsOptimizer!.metadata
  return Object.keys({ ...optimized, ...discovered }).sort()
}

describe('multiple versions of a dependency', () => {
  const html = '<script type="module" src="/main.js"></script>'

  test('linked package gets the version it depends on', async () => {
    writeFoo('app', '1.0.0')
    writeFoo('packages/linked', '2.0.0')
    linkPackage('linked', `import 'foo'; import 'foo/sub.js'`)
    write({
      'app/index.html': html,
      'app/main.js': `import 'foo'; import 'foo/sub.js'; import 'linked'`,
    })
    const server = await startServer()
    await server.environments.client.depsOptimizer!.scanProcessing

    // both versions are found by the scanner, whichever is found first gets the plain id
    expect(optimizedIds(server)).toHaveLength(4)

    const app = 'app/main.js'
    const linked = 'packages/linked/index.js'
    expect(await loadImported(server, app, 'foo')).toContain('foo 1.0.0')
    expect(await loadImported(server, linked, 'foo')).toContain('foo 2.0.0')
    expect(await loadImported(server, app, 'foo/sub.js')).toContain(
      'foo/sub 1.0.0',
    )
    expect(await loadImported(server, linked, 'foo/sub.js')).toContain(
      'foo/sub 2.0.0',
    )
    expect(optimizedIds(server)).toHaveLength(4)
  })

  test('works when the root does not depend on the package', async () => {
    writeFoo('packages/a', '1.0.0')
    writeFoo('packages/b', '2.0.0')
    linkPackage('a', `import 'foo'`)
    linkPackage('b', `import 'foo'`)
    write({
      'app/index.html': html,
      'app/main.js': `import 'a'; import 'b'`,
    })
    const server = await startServer()

    expect(await loadImported(server, 'packages/a/index.js', 'foo')).toContain(
      'foo 1.0.0',
    )
    expect(await loadImported(server, 'packages/b/index.js', 'foo')).toContain(
      'foo 2.0.0',
    )
  })

  test('works when a version is missed by the scanner', async () => {
    writeFoo('app', '1.0.0')
    writeFoo('packages/linked', '2.0.0')
    linkPackage('linked', '')
    write({ 'app/index.html': html, 'app/main.js': `import 'foo'` })
    const server = await startServer()

    const linked = 'packages/linked/index.js'
    expect(await loadImported(server, linked, 'foo')).toContain('foo 2.0.0')
    expect(await loadImported(server, 'app/main.js', 'foo')).toContain(
      'foo 1.0.0',
    )
    expect(optimizedIds(server)).toStrictEqual(['foo', 'foo@2.0.0'])
  })

  test('manually included dep keeps its id', async () => {
    writeFoo('app', '1.0.0')
    writeFoo('packages/linked', '2.0.0')
    linkPackage('linked', `import 'foo'`)
    write({ 'app/index.html': html, 'app/main.js': `import 'linked'` })
    const server = await startServer({ optimizeDeps: { include: ['foo'] } })
    await server.environments.client.depsOptimizer!.scanProcessing

    expect(optimizedIds(server)).toStrictEqual(['foo', 'foo@2.0.0'])
    expect(await loadImported(server, 'app/main.js', 'foo')).toContain(
      'foo 1.0.0',
    )
  })

  test('nested include takes precedence for an excluded dependency', async () => {
    writeFoo('app', '1.0.0')
    writeFoo('app/node_modules/excluded', '2.0.0')
    write({
      'app/node_modules/excluded/package.json': JSON.stringify({
        name: 'excluded',
        version: '1.0.0',
        type: 'module',
        main: 'index.js',
      }),
      'app/node_modules/excluded/index.js': `import 'foo'`,
      'app/index.html': html,
      'app/main.js': `import 'foo'; import 'excluded'`,
    })
    const importer = 'app/node_modules/excluded/index.js'

    const server = await startServer({
      optimizeDeps: { exclude: ['excluded'], include: ['excluded > foo'] },
    })
    expect(await loadImported(server, importer, 'foo')).toContain('foo 2.0.0')
    await server.close()

    // without the nested include, the CJS dep would be served as is
    const server2 = await startServer({
      optimizeDeps: { exclude: ['excluded'] },
    })
    const id = await server2.environments.client.pluginContainer.resolveId(
      'foo',
      normalizePath(path.join(root, importer)),
    )
    expect(id!.id).toContain('/.vite/deps/foo.js')
  })

  test('import redirected to the optimized version is not duplicated', async () => {
    writeFoo('app', '1.0.0')
    writeFoo('packages/linked', '2.0.0')
    linkPackage('linked', `import 'foo'`)
    write({
      'packages/linked/tsconfig.json': JSON.stringify({
        compilerOptions: {
          paths: { foo: ['../../app/node_modules/foo/index.js'] },
          allowJs: true,
        },
        include: ['**/*'],
      }),
      'app/index.html': html,
      'app/main.js': `import 'foo'; import 'linked'`,
    })
    const server = await startServer({ resolve: { tsconfigPaths: true } })
    await server.environments.client.depsOptimizer!.scanProcessing

    expect(
      await loadImported(server, 'packages/linked/index.js', 'foo'),
    ).toContain('foo 1.0.0')
    expect(optimizedIds(server)).toStrictEqual(['foo'])
  })

  test('versions are kept when the optimizer cache is reused', async () => {
    writeFoo('app', '1.0.0')
    writeFoo('packages/linked', '2.0.0')
    linkPackage('linked', `import 'foo'`)
    write({
      'app/index.html': html,
      'app/main.js': `import 'foo'; import 'linked'`,
    })
    const importers = ['app/main.js', 'packages/linked/index.js']

    for (let i = 0; i < 2; i++) {
      const server = await startServer()
      const { depsOptimizer } = server.environments.client
      // only the first start has to scan and optimize
      if (i === 1) expect(depsOptimizer!.scanProcessing).toBeUndefined()
      const [app, linked] = await Promise.all(
        importers.map((importer) => loadImported(server, importer, 'foo')),
      )
      expect(app).toContain('foo 1.0.0')
      expect(linked).toContain('foo 2.0.0')
      await expect
        .poll(() => Object.keys(depsOptimizer!.metadata.optimized))
        .toHaveLength(2)
      await server.close()
    }
  })

  for (const { name, version, dedupe } of [
    { name: 'the same version', version: '1.0.0', dedupe: [] },
    { name: 'a deduped package', version: '2.0.0', dedupe: ['foo'] },
  ]) {
    test(`${name} is not duplicated`, async () => {
      writeFoo('app', '1.0.0', 'app')
      writeFoo('packages/linked', version, 'linked')
      linkPackage('linked', `import 'foo'`)
      write({
        'app/index.html': html,
        'app/main.js': `import 'foo'; import 'linked'`,
      })
      const server = await startServer({ resolve: { dedupe } })
      await server.environments.client.depsOptimizer!.scanProcessing

      expect(optimizedIds(server)).toStrictEqual(['foo'])
    })
  }
})
