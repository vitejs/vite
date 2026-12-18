import path from 'node:path'
import {
  type DevEnvironment,
  type InlineConfig,
  createServer,
  mergeConfig,
} from 'vite'
import { describe, expect, onTestFinished, test } from 'vitest'
import {
  browser,
  editFile,
  isServe,
  promiseWithResolvers,
  readFile,
  testDir,
} from '~utils'

async function startServer(config: InlineConfig = {}) {
  const server = await createServer(
    mergeConfig(
      {
        root: path.resolve(testDir, 'stale-chunks'),
        configFile: false,
        logLevel: 'silent',
        experimental: { bundledDev: true },
        server: { watch: { usePolling: true, interval: 100 } },
        build: {
          assetsInlineLimit: 0,
          // eager mode gives each dynamic import a content-hashed chunk
          rolldownOptions: { experimental: { devMode: { lazy: false } } },
        },
      } satisfies InlineConfig,
      config,
    ),
  )
  onTestFinished(() => server.close())
  await server.listen()
  return server
}

function entryCode(env: DevEnvironment) {
  const { facadeToChunk, memoryFiles } = env.bundledDev!
  const [entry] = facadeToChunk.values()
  return entry ? memoryFiles.get(entry)!.source.toString() : ''
}

/** resolves on the next `event` the server receives, after BundledDev handled it */
function nextEvent(env: DevEnvironment, event: string) {
  return new Promise<void>((resolve) => env.hot.on(event, () => resolve()))
}

async function waitForBuild(env: DevEnvironment) {
  await expect
    .poll(() => entryCode(env), { timeout: 10000 })
    .toContain('edited-')
}

/** the hashed file the newest build uses for `name` */
function outputFileName(env: DevEnvironment, name: string) {
  const match = new RegExp(`${name}-[\\w-]+\\.\\w+`).exec(entryCode(env))
  return `assets/${match![0]}`
}

/** rebuilds the way a page load in another tab does, without reloading other pages */
async function editAndRebuild(env: DevEnvironment) {
  const before = outputFileName(env, 'edited')
  editFile('stale-chunks/edited.js', (code) => code.replace("'", "'+"))
  await expect
    .poll(
      async () => {
        await env.bundledDev!.prepareOutputForPageLoad()
        return outputFileName(env, 'edited')
      },
      { timeout: 10000 },
    )
    .not.toBe(before)
  return outputFileName(env, 'edited')
}

async function expectFirstBuildKept(env: DevEnvironment) {
  await waitForBuild(env)
  const a = outputFileName(env, 'edited')
  await editAndRebuild(env)
  await editAndRebuild(env)
  expect(env.bundledDev!.memoryFiles.has(a)).toBe(true)
}

describe.runIf(isServe)('bundled dev releases stale chunks', () => {
  test('drops chunks of builds that no page uses', async () => {
    const { environments } = await startServer()
    await waitForBuild(environments.client)
    const { memoryFiles } = environments.client.bundledDev!
    const a = outputFileName(environments.client, 'edited')
    const stable = outputFileName(environments.client, 'stable')
    const icon = outputFileName(environments.client, 'icon')
    expect(memoryFiles.has(`${a}.map`)).toBe(true)

    const b = await editAndRebuild(environments.client)
    const c = await editAndRebuild(environments.client)

    const has = (file: string) => memoryFiles.has(file)
    expect({
      a: has(a),
      aMap: has(`${a}.map`),
      b: has(b),
      c: has(c),
      stable: has(stable),
      icon: has(icon),
    }).toStrictEqual({
      a: false,
      aMap: false,
      b: true,
      c: true,
      stable: true,
      icon: true,
    })
  })

  test('keeps the builds a connected page may use, but not later ones', async () => {
    const server = await startServer()
    const { client } = server.environments
    await waitForBuild(client)
    const connected = nextEvent(client, 'vite:client-connected')
    const page = await browser.newPage()
    onTestFinished(() => page.close())
    await page.goto(server.resolvedUrls!.local[0])
    await connected

    const a = outputFileName(client, 'edited')
    const valueA = /'(.*)'/.exec(readFile('stale-chunks/edited.js'))![1]
    // B is kept too: a page's entry may come from the build after its hello
    const b = await editAndRebuild(client)
    const c = await editAndRebuild(client)
    const d = await editAndRebuild(client)
    const e = await editAndRebuild(client)

    const has = (file: string) => client.bundledDev!.memoryFiles.has(file)
    expect({
      a: has(a),
      b: has(b),
      c: has(c),
      d: has(d),
      e: has(e),
    }).toStrictEqual({ a: true, b: true, c: false, d: true, e: true })

    // the page still runs build A, so it imports A's chunk
    await page.click('#load-edited')
    await expect.poll(() => page.textContent('.edited')).toBe(valueA)

    await page.close()
    await expect.poll(() => has(a)).toBe(false)
  })

  test('keeps the build a page got its entry from, if a rebuild landed after it connected', async () => {
    const server = await startServer()
    const { client } = server.environments
    await waitForBuild(client)
    const page = await browser.newPage()
    onTestFinished(() => page.close())
    // the page connects during build A, but its entry arrives after build B
    const entryHeld = promiseWithResolvers<void>()
    await page.route('**/assets/index.js', async (route) => {
      await entryHeld.promise
      await route.continue()
    })
    const connected = nextEvent(client, 'vite:client-connected')
    const navigation = page.goto(server.resolvedUrls!.local[0])
    await connected

    const b = await editAndRebuild(client)
    const valueB = /'(.*)'/.exec(readFile('stale-chunks/edited.js'))![1]
    entryHeld.resolve()
    await navigation
    await editAndRebuild(client)
    await editAndRebuild(client)

    expect(client.bundledDev!.memoryFiles.has(b)).toBe(true)
    await page.click('#load-edited')
    await expect.poll(() => page.textContent('.edited')).toBe(valueB)
  })

  test('keeps every chunk when pages cannot connect', async () => {
    const { environments } = await startServer({ server: { ws: false } })
    await expectFirstBuildKept(environments.client)
  })

  test('keeps every chunk for SSR, whose runners import entries of later builds', async () => {
    const { environments } = await startServer({
      environments: {
        ssr: {
          isBundled: true,
          build: {
            rolldownOptions: {
              input: path.resolve(testDir, 'stale-chunks/main.js'),
            },
          },
        },
      },
    })
    await expectFirstBuildKept(environments.ssr)
  })
})
