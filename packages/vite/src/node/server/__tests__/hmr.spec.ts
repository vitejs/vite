import path from 'node:path'
import { describe, expect, onTestFinished, test, vi } from 'vitest'
import { handleHMRUpdate, updateModules } from '../hmr'
import { type ServerOptions, createServer } from '../index'
import { EnvironmentModuleGraph, EnvironmentModuleNode } from '../moduleGraph'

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

describe('updateModules circular import detection', () => {
  function createMockEnvironment() {
    const graph = new EnvironmentModuleGraph('client', async (url) => ({
      id: url,
    }))
    const sent: any[] = []
    const env = {
      name: 'client',
      config: { root: '/root', server: { middlewareMode: false } },
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      moduleGraph: graph,
      hot: {
        send(payload: any) {
          sent.push(payload)
        },
      },
    } as any
    return { env, sent }
  }

  function createModuleNode(url: string, isSelfAccepting = false) {
    const mod = new EnvironmentModuleNode(url)
    mod.id = url
    mod.file = url
    mod.type = 'js'
    mod.isSelfAccepting = isSelfAccepting
    return mod
  }

  function linkImport(
    importer: EnvironmentModuleNode,
    imported: EnvironmentModuleNode,
  ) {
    imported.importers.add(importer)
    importer.importedModules.add(imported)
  }

  test('detects circular import through self-accepting boundary', () => {
    // a -> b -> c -> accepted -> d -> e -> leaf, with e -> b cycle
    const { env, sent } = createMockEnvironment()
    const a = createModuleNode('/a.js')
    const b = createModuleNode('/b.js')
    const c = createModuleNode('/c.js')
    const accepted = createModuleNode('/accepted.js', true)
    const d = createModuleNode('/d.js')
    const e = createModuleNode('/e.js')
    const leaf = createModuleNode('/leaf.js')

    linkImport(a, b)
    linkImport(b, c)
    linkImport(c, accepted)
    linkImport(accepted, d)
    linkImport(d, e)
    linkImport(e, leaf)
    linkImport(e, b)

    updateModules(env, '/leaf.js', [leaf], 1)

    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({
      type: 'update',
      updates: [
        {
          type: 'js-update',
          path: '/accepted.js',
          acceptedPath: '/accepted.js',
          isWithinCircularImport: true,
        },
      ],
    })
  })

  test('does not falsely flag sibling branches or self-imports as circular', () => {
    // root -> branch1 -> shared -> leaf
    // root -> branch2 -> shared
    // branch1 and branch2 are self-accepting; branch1 also imports itself
    const { env, sent } = createMockEnvironment()
    const root = createModuleNode('/root.js')
    const branch1 = createModuleNode('/branch1.js', true)
    const branch2 = createModuleNode('/branch2.js', true)
    const shared = createModuleNode('/shared.js')
    const leaf = createModuleNode('/leaf.js')

    linkImport(root, branch1)
    linkImport(root, branch2)
    linkImport(branch1, shared)
    linkImport(branch2, shared)
    linkImport(branch1, branch1)
    linkImport(shared, leaf)

    updateModules(env, '/leaf.js', [leaf], 1)

    expect(sent).toHaveLength(1)
    expect(sent[0].type).toBe('update')
    expect(sent[0].updates).toHaveLength(2)
    expect(
      sent[0].updates.every((u: any) => u.isWithinCircularImport === false),
    ).toBe(true)
  })

  test('handles acceptedHmrDeps boundary with and without circular imports', () => {
    const { env, sent } = createMockEnvironment()
    const entry = createModuleNode('/entry.js')
    const depAcceptor = createModuleNode('/acceptor.js')
    const dep = createModuleNode('/dep.js')

    linkImport(entry, depAcceptor)
    linkImport(depAcceptor, dep)
    depAcceptor.acceptedHmrDeps.add(dep)

    updateModules(env, '/dep.js', [dep], 1)
    expect(sent[0].updates).toStrictEqual([
      expect.objectContaining({
        path: '/acceptor.js',
        acceptedPath: '/dep.js',
        isWithinCircularImport: false,
      }),
    ])

    // Add a cycle back from dep -> entry so depAcceptor is now in a loop
    linkImport(dep, entry)
    updateModules(env, '/dep.js', [dep], 2)
    expect(sent[1].updates).toStrictEqual([
      expect.objectContaining({
        path: '/acceptor.js',
        acceptedPath: '/dep.js',
        isWithinCircularImport: true,
      }),
    ])
  })
})
