import { execSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { LoadResult, RolldownOutput } from 'rolldown'
import {
  type TestContext,
  describe,
  expect,
  onTestFinished,
  test,
  vi,
} from 'vitest'
import { isWindows } from '../../../shared/utils'
import { build } from '../../build'
import { browserExternalId, optionalPeerDepId } from '../../plugins/resolve'
import { createServer } from '../../server'
import { normalizePath } from '../../utils'

describe('externalized module error stubs escape module names', () => {
  // If this payload is interpolated into the generated code without escaping,
  // it is executed and throws a distinguishable error.
  const specialCharacters =
    '${(() => { throw new Error("interpolated") })()}`"\'\\\n\r\u2028\u2029'
  const browserModule = `node:test${specialCharacters}`
  const peerDep = `peer${specialCharacters}`
  const parentDep = `parent${specialCharacters}`

  async function createTestServer(isProduction = false) {
    vi.stubEnv('NODE_ENV', isProduction ? 'production' : 'development')
    onTestFinished(() => {
      vi.unstubAllEnvs()
    })
    const server = await createServer({
      configFile: false,
      root: import.meta.dirname,
      logLevel: 'error',
      server: {
        middlewareMode: true,
        ws: false,
      },
    })
    onTestFinished(() => server.close())
    return server
  }

  // Evaluate ESM and CJS stubs synchronously to avoid probing proxy exports for `.then`.
  function evaluateStub(result: LoadResult) {
    const code = typeof result === 'string' ? result : result!.code
    const module = { exports: {} as Record<string, unknown> }
    new Function('module', code.replace('export default', 'module.exports ='))(
      module,
    )
    return module.exports
  }

  test('browser external module stub is escaped (dev server load)', async () => {
    const server = await createTestServer()
    const result = await server.environments.client.pluginContainer.load(
      `${browserExternalId}:${browserModule}`,
    )
    const stub = evaluateStub(result)
    expect(() => stub.test).toThrow(
      new Error(
        `Module "${browserModule}" has been externalized for browser compatibility. Cannot access "${browserModule}.test" in client code.  See https://vite.dev/guide/troubleshooting.html#module-externalized-for-browser-compatibility for more details.`,
      ),
    )
  })

  test('optional peer dep module stub is escaped (dev server)', async () => {
    const server = await createTestServer()
    const loadResult = await server.environments.client.pluginContainer.load(
      `${optionalPeerDepId}:${peerDep}:${parentDep}`,
    )
    expect(() => evaluateStub(loadResult)).toThrow(
      new Error(`Could not resolve "${peerDep}" imported by "${parentDep}".`),
    )
  })

  test('production stubs are escaped', async () => {
    const server = await createTestServer(true)
    const container = server.environments.client.pluginContainer

    expect(
      evaluateStub(
        await container.load(`${browserExternalId}:${browserModule}`),
      ),
    ).toStrictEqual({})
    const code = await container.load(
      `${optionalPeerDepId}:${peerDep}:${parentDep}`,
    )
    expect(() => evaluateStub(code)).toThrow(
      new Error(
        `Could not resolve "${peerDep}" imported by "${parentDep}". Is it installed?`,
      ),
    )
  })
})

// https://github.com/vitejs/vite/issues/24250
describe.runIf(isWindows)('link target with an 8.3 short name', () => {
  // `linked` is a junction to `lib` through the 8.3 short name of `root`
  function createRoot(skip: TestContext['skip']) {
    // os.tmpdir() can itself be a short path, e.g. RUNNER~1 on GitHub Actions
    const root = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), 'vite-resolve-')),
    )
    onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }))

    // cmd prints the 8.3 short name of the current directory
    const shortName = execSync('for %I in (.) do @echo %~snxI', {
      cwd: root,
      encoding: 'utf-8',
    }).trim()
    skip(shortName === path.basename(root), 'the drive has no short names')

    fs.mkdirSync(path.join(root, 'lib'))
    fs.writeFileSync(
      path.join(root, 'lib/state.js'),
      'export const state = {}\n',
    )
    fs.writeFileSync(
      path.join(root, 'main.js'),
      `import { state } from './lib/state.js'
import { state as linkedState } from './linked/state.js'
console.log(state === linkedState)
`,
    )
    fs.symlinkSync(
      path.join(root, '..', shortName, 'lib'),
      path.join(root, 'linked'),
      'junction',
    )
    return root
  }

  test('resolves to the long path in dev', async ({ skip }) => {
    const root = createRoot(skip)
    const server = await createServer({
      configFile: false,
      root,
      logLevel: 'error',
      server: { middlewareMode: true, ws: false },
    })
    onTestFinished(() => server.close())

    const resolved = await server.environments.client.pluginContainer.resolveId(
      './linked/state.js',
      path.join(root, 'main.js'),
    )
    expect(resolved?.id).toBe(normalizePath(path.join(root, 'lib/state.js')))
  })

  test('is bundled once in build', async ({ skip }) => {
    const root = createRoot(skip)
    const result = (await build({
      configFile: false,
      root,
      logLevel: 'error',
      input: path.join(root, 'main.js'),
      build: { write: false },
    })) as RolldownOutput

    const moduleIds = result.output.flatMap((item) =>
      item.type === 'chunk' ? item.moduleIds : [],
    )
    expect(
      moduleIds.filter((id) => path.basename(id) === 'state.js'),
    ).toStrictEqual([normalizePath(path.join(root, 'lib/state.js'))])
  })
})
