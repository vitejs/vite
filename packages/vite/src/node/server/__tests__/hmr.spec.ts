import path from 'node:path'
import { expect, onTestFinished, test, vi } from 'vitest'
import { handleHMRUpdate, handlePrunedModules, updateModules } from '../hmr'
import { type ServerOptions, createServer } from '../index'

async function testRestartDuringHotUpdate(serverOptions: ServerOptions = {}) {
  let hookCalls = 0
  const server = await createServer({
    configFile: false,
    root: import.meta.dirname,
    logLevel: 'silent',
    server: {
      middlewareMode: true,
      ws: false,
      ...serverOptions,
    },
    plugins: [
      {
        name: 'restart-during-hot-update',
        async hotUpdate() {
          if (hookCalls++ === 0) {
            await server.restart()
            throw new Error('hot update interrupted by restart')
          }
        },
      },
    ],
  })
  onTestFinished(async () => {
    await server.close()
  })

  await expect(
    handleHMRUpdate(
      'update',
      path.join(import.meta.dirname, 'fixture.js'),
      server,
    ),
  ).resolves.toBeUndefined()
}

test('cancels HMR when the server restarts during a hot update', async () => {
  await testRestartDuringHotUpdate()
})

test('does not schedule stale HMR with a custom environment handler', async () => {
  let hotUpdateEnvironmentsCalls = 0
  await testRestartDuringHotUpdate({
    async hotUpdateEnvironments(server, hmr) {
      hotUpdateEnvironmentsCalls++
      await Promise.all(Object.values(server.environments).map(hmr))
    },
  })
  expect(hotUpdateEnvironmentsCalls).toBe(0)
})

for (const isSelfAccepting of [true, false]) {
  test(`pruned modules do not send HMR updates (self-accepting: ${isSelfAccepting})`, async () => {
    const server = await createServer({
      configFile: false,
      root: import.meta.dirname,
      logLevel: 'silent',
      server: { middlewareMode: true, ws: false },
    })
    onTestFinished(() => server.close())
    const environment = server.environments.client
    const graph = environment.moduleGraph
    const parent = await graph.ensureEntryFromUrl('/parent.js')
    const child = await graph.ensureEntryFromUrl(
      isSelfAccepting ? '/child.css' : '/child.js',
    )
    await graph.updateModuleInfo(
      parent,
      new Set([child]),
      null,
      new Set(),
      null,
      true,
    )
    child.isSelfAccepting = isSelfAccepting
    const pruned = await graph.updateModuleInfo(
      parent,
      new Set(),
      null,
      new Set(),
      null,
      true,
    )
    expect(pruned).toStrictEqual(new Set([child]))
    handlePrunedModules(pruned!, environment)
    const send = vi.spyOn(environment.hot, 'send')
    updateModules(environment, child.url, [child], Date.now())
    expect(send).not.toHaveBeenCalled()
    // Reimporting the module restores ordinary HMR propagation.
    await graph.updateModuleInfo(
      parent,
      new Set([child]),
      null,
      new Set(),
      null,
      true,
    )
    updateModules(environment, child.url, [child], Date.now())
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'update' }),
    )
    send.mockClear()
    const root = await graph.ensureEntryFromUrl('/root.js')
    updateModules(environment, root.url, [root], Date.now())
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'full-reload' }),
    )
  })
}

test('a module loaded directly from HTML is not pruned when its importer is removed', async () => {
  const server = await createServer({
    configFile: false,
    root: import.meta.dirname,
    logLevel: 'silent',
    server: { middlewareMode: true, ws: false, preTransformRequests: false },
  })
  onTestFinished(() => server.close())
  const environment = server.environments.client
  const graph = environment.moduleGraph
  await server.transformIndexHtml(
    '/index.html',
    '<script type="module" src="/entry.js"></script>',
  )
  const entry = await graph.ensureEntryFromUrl('/entry.js')
  entry.isSelfAccepting = false
  const importer = await graph.ensureEntryFromUrl('/importer.js')
  await graph.updateModuleInfo(
    importer,
    new Set([entry]),
    null,
    new Set(),
    null,
    true,
  )
  const pruned = await graph.updateModuleInfo(
    importer,
    new Set(),
    null,
    new Set(),
    null,
    true,
  )
  const send = vi.spyOn(environment.hot, 'send')
  handlePrunedModules(pruned!, environment)
  expect(send).not.toHaveBeenCalled()
  updateModules(environment, entry.url, [entry], Date.now())
  expect(send).toHaveBeenCalledWith(
    expect.objectContaining({ type: 'full-reload' }),
  )
})
