import { renameSync } from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, onTestFinished, test, vi } from 'vitest'
import type { UpdatePayload } from '#types/hmrPayload'
import { promiseWithResolvers } from '../../../shared/utils'
import { createTestServer } from '../../__tests__/testUtils'
import * as packages from '../../packages'
import { ensureWatchedFile, normalizePath } from '../../utils'
import { handleHMRUpdate } from '../hmr'

test('updates each imported PnP instance from the physical file event', async () => {
  const root = normalizePath(import.meta.dirname)
  const physicalFile = root + '/workspace/index.js'
  const firstUrl = '/first.js'
  const secondUrl = '/second.js'
  const physicalUrl = '/physical.js'
  const virtualFile = (url: string) => root + '/.yarn/__virtual__' + url
  const resolvePnpVirtualPath = vi
    .spyOn(packages, 'resolvePnpVirtualPath')
    .mockImplementation((file) =>
      [virtualFile(firstUrl), virtualFile(secondUrl)].includes(file)
        ? physicalFile
        : undefined,
    )
  onTestFinished(() => resolvePnpVirtualPath.mockRestore())
  const watchChange = vi.fn()
  const hotUpdate = vi.fn()
  const handleHotUpdate = vi.fn()
  let hmrDone = promiseWithResolvers<void>()
  const server = await createTestServer({
    root,
    configFile: false,
    logLevel: 'silent',
    optimizeDeps: { noDiscovery: true },
    server: {
      middlewareMode: true,
      watch: null,
      ws: false,
      async hotUpdateEnvironments(server, hmr) {
        try {
          await Promise.all(Object.values(server.environments).map(hmr))
          hmrDone.resolve()
        } catch (error) {
          hmrDone.reject(error)
        }
      },
    },
    plugins: [
      {
        name: 'pnp-resolution',
        resolveId(url) {
          if (url === firstUrl || url === secondUrl) return virtualFile(url)
          if (url === physicalUrl) return physicalFile
        },
      },
      {
        name: 'observe-watch-change',
        applyToEnvironment: (environment) => environment.name === 'client',
        watchChange,
        hotUpdate,
      },
      {
        name: 'observe-legacy-update',
        handleHotUpdate,
      },
    ],
  })
  const { moduleGraph: graph, hot } = server.environments.client
  const send = vi.spyOn(hot, 'send')
  const firstConsumer = await graph.ensureEntryFromUrl('/consumer-first.js')
  const secondConsumer = await graph.ensureEntryFromUrl('/consumer-second.js')
  const first = await graph.ensureEntryFromUrl(firstUrl)
  await graph.updateModuleInfo(
    firstConsumer,
    new Set([first]),
    null,
    new Set([first]),
    null,
    false,
  )

  async function checkEvent(
    event: 'change' | 'unlink' | 'add',
    urls: string[],
  ) {
    hmrDone = promiseWithResolvers<void>()
    send.mockClear()
    watchChange.mockClear()
    hotUpdate.mockClear()
    handleHotUpdate.mockClear()
    graph.updateModuleTransformResult(first, {
      code: 'export {}',
      map: null,
      etag: 'a',
    })
    server.watcher.emit(event, path.resolve(physicalFile))
    await hmrDone.promise

    const type = { change: 'update', unlink: 'delete', add: 'create' }[event]
    expect(watchChange).toHaveBeenCalledExactlyOnceWith(physicalFile, {
      event: type,
    })
    const modules = urls.map((url) =>
      expect.objectContaining({
        url,
        file: url === physicalUrl ? physicalFile : virtualFile(url),
      }),
    )
    expect(hotUpdate).toHaveBeenCalledTimes(1)
    expect(hotUpdate.mock.calls[0][0]).toMatchObject({
      type,
      file: physicalFile,
      modules: expect.arrayContaining(modules),
    })
    expect(hotUpdate.mock.calls[0][0].modules).toHaveLength(modules.length)
    if (event === 'change') {
      expect(handleHotUpdate).toHaveBeenCalledTimes(1)
      expect(handleHotUpdate.mock.calls[0][0]).toMatchObject({
        file: physicalFile,
        modules: expect.arrayContaining(modules),
      })
      expect(handleHotUpdate.mock.calls[0][0].modules).toHaveLength(
        modules.length,
      )
    }
    const payloads = send.mock.calls.map(([payload]) => payload)
    expect(payloads).toStrictEqual([
      expect.objectContaining({ type: 'update' }),
    ])
    const updates = (payloads[0] as UpdatePayload).updates
    expect(
      updates.map(({ acceptedPath }) => acceptedPath).toSorted(),
    ).toStrictEqual(urls.toSorted())
    expect(first.transformResult).toBeNull()
  }

  await checkEvent('change', [firstUrl])

  const second = await graph.ensureEntryFromUrl(secondUrl)
  expect(first).not.toBe(second)
  await graph.updateModuleInfo(second, new Set(), null, new Set(), null, true)
  // A directly imported HTML entry has no importers in the module graph.
  await checkEvent('change', [firstUrl, secondUrl])
  await graph.updateModuleInfo(second, new Set(), null, new Set(), null, false)
  await graph.updateModuleInfo(
    secondConsumer,
    new Set([second]),
    null,
    new Set([second]),
    null,
    false,
  )
  await checkEvent('change', [firstUrl, secondUrl])
  await checkEvent('unlink', [firstUrl, secondUrl])
  await checkEvent('add', [firstUrl, secondUrl])
  await checkEvent('change', [firstUrl, secondUrl])

  await graph.updateModuleInfo(
    firstConsumer,
    new Set(),
    null,
    new Set(),
    null,
    true,
  )
  await checkEvent('change', [secondUrl])
  await checkEvent('unlink', [secondUrl])
  await checkEvent('add', [secondUrl])

  const ssrFirst =
    await server.environments.ssr.moduleGraph.ensureEntryFromUrl(firstUrl)
  const mixedModules = server.moduleGraph.getModulesByFile(physicalFile)!
  expect([...mixedModules].find((mod) => mod.id === first.id)).toMatchObject({
    _clientModule: undefined,
    _ssrModule: ssrFirst,
  })

  await graph.updateModuleInfo(
    firstConsumer,
    new Set([first]),
    null,
    new Set([first]),
    null,
    false,
  )
  await checkEvent('change', [firstUrl, secondUrl])

  const physical = await graph.ensureEntryFromUrl(physicalUrl)
  await graph.updateModuleInfo(physical, new Set(), null, new Set(), null, true)
  await checkEvent('change', [physicalUrl, firstUrl, secondUrl])
})

test('skips pruned PnP import branches but keeps shared descendants active', async () => {
  const root = normalizePath(import.meta.dirname)
  const physicalFile = root + '/workspace/child.js'
  const detachedUrl = '/detached-child.js'
  const sharedUrl = '/shared-child.js'
  const virtualFile = (url: string) => root + '/.yarn/__virtual__' + url
  const resolvePnpVirtualPath = vi
    .spyOn(packages, 'resolvePnpVirtualPath')
    .mockImplementation((file) =>
      [virtualFile(detachedUrl), virtualFile(sharedUrl)].includes(file)
        ? physicalFile
        : undefined,
    )
  onTestFinished(() => resolvePnpVirtualPath.mockRestore())

  const server = await createTestServer({
    root,
    configFile: false,
    logLevel: 'silent',
    optimizeDeps: { noDiscovery: true },
    server: { middlewareMode: true, watch: null, ws: false },
    plugins: [
      {
        name: 'pnp-resolution',
        resolveId(url) {
          if (url === detachedUrl || url === sharedUrl) return virtualFile(url)
        },
      },
    ],
  })
  const { moduleGraph: graph, hot } = server.environments.client
  const send = vi.spyOn(hot, 'send')
  const [detachedChild, sharedChild, firstFacade, secondFacade, first, second] =
    await Promise.all(
      [
        detachedUrl,
        sharedUrl,
        '/first-facade.js',
        '/second-facade.js',
        '/first.js',
        '/second.js',
      ].map((url) => graph.ensureEntryFromUrl(url)),
    )
  await graph.updateModuleInfo(
    firstFacade,
    new Set([detachedChild, sharedChild]),
    null,
    new Set(),
    null,
    false,
  )
  await graph.updateModuleInfo(
    secondFacade,
    new Set([sharedChild]),
    null,
    new Set(),
    null,
    false,
  )
  await graph.updateModuleInfo(
    first,
    new Set([firstFacade]),
    null,
    new Set([firstFacade]),
    null,
    true,
  )
  await graph.updateModuleInfo(
    second,
    new Set([secondFacade]),
    null,
    new Set([secondFacade]),
    null,
    true,
  )

  async function checkUpdatedFacades(expected: string[]) {
    send.mockClear()
    graph.updateModuleTransformResult(detachedChild, {
      code: 'export {}',
      map: null,
    })
    graph.onFileChange(physicalFile)
    await handleHMRUpdate('update', physicalFile, server)
    expect(send).toHaveBeenCalledTimes(1)
    const [payload] = send.mock.calls[0]
    expect(payload).toMatchObject({ type: 'update' })
    const updates = (payload as UpdatePayload).updates
    expect(
      updates.map(({ acceptedPath }) => acceptedPath).toSorted(),
    ).toStrictEqual(expected)
    expect(detachedChild.transformResult).toBeNull()
  }

  await checkUpdatedFacades([firstFacade.url, secondFacade.url])
  await graph.updateModuleInfo(first, new Set(), null, new Set(), null, true)
  const detachedTimestamp = detachedChild.lastHMRTimestamp
  await checkUpdatedFacades([secondFacade.url])
  expect(detachedChild.lastHMRTimestamp).toBeGreaterThan(detachedTimestamp)
  await graph.updateModuleInfo(
    first,
    new Set([firstFacade]),
    null,
    new Set([firstFacade]),
    null,
    true,
  )
  await checkUpdatedFacades([firstFacade.url, secondFacade.url])
})

test('keeps watching an external PnP file after it is replaced', async () => {
  const temp = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'vite-pnp-watch-')),
  )
  const root = normalizePath(path.join(temp, 'project'))
  const workspace = path.join(temp, 'workspace [source]')
  const physicalFile = path.join(workspace, 'index[1].js')
  const sibling = path.join(workspace, 'unrelated.js')
  const renamed = path.join(workspace, 'renamed.js')
  const replacement = path.join(workspace, 'atomic.js')
  await fs.mkdir(root)
  await fs.mkdir(workspace)
  await fs.writeFile(physicalFile, 'initial content')
  onTestFinished(() => fs.rm(temp, { recursive: true, force: true }))

  const virtualFiles = [
    root + '/.yarn/__virtual__/first/index.js',
    root + '/.yarn/__virtual__/second/index.js',
  ]
  const virtualSibling = root + '/.yarn/__virtual__/first/unrelated.js'
  const resolvePnpVirtualPath = vi
    .spyOn(packages, 'resolvePnpVirtualPath')
    .mockImplementation((file) => {
      if (virtualFiles.includes(file)) return normalizePath(physicalFile)
      if (file === virtualSibling) return normalizePath(sibling)
    })
  onTestFinished(() => resolvePnpVirtualPath.mockRestore())
  const supportsPnpVirtualPaths = vi
    .spyOn(packages, 'supportsPnpVirtualPaths')
    .mockReturnValue(true)
  onTestFinished(() => supportsPnpVirtualPaths.mockRestore())

  const server = await createTestServer({
    root,
    configFile: false,
    optimizeDeps: { noDiscovery: true },
    server: {
      middlewareMode: true,
      watch: { useFsEvents: false, usePolling: true, ignoreInitial: false },
      ws: false,
    },
  })
  const { watcher } = server
  const events: string[] = []
  watcher.on('all', (event, file) => {
    if (path.dirname(file) === workspace) {
      events.push(
        event +
          ' ' +
          (file === physicalFile ? 'index.js' : path.basename(file)),
      )
    }
  })

  for (const file of [...virtualFiles, ...virtualFiles]) {
    ensureWatchedFile(watcher, file, root)
  }
  const initial = ['add index.js']
  await vi.waitFor(() => expect(events).toStrictEqual(initial))
  await fs.writeFile(sibling, 'not a dependency')

  await fs.rename(physicalFile, renamed)
  const deleted = [...initial, 'unlink index.js']
  await vi.waitFor(() => expect(events).toStrictEqual(deleted))
  await fs.rename(renamed, physicalFile)
  const restored = [...deleted, 'add index.js']
  await vi.waitFor(() => expect(events).toStrictEqual(restored))
  await fs.appendFile(physicalFile, 'edit after rename and return')
  const edited = [...restored, 'change index.js']
  await vi.waitFor(() => expect(events).toStrictEqual(edited))

  await fs.unlink(physicalFile)
  const unlinked = [...edited, 'unlink index.js']
  await vi.waitFor(() => expect(events).toStrictEqual(unlinked))
  await fs.writeFile(physicalFile, 'new file')
  const recreated = [...unlinked, 'add index.js']
  await vi.waitFor(() => expect(events).toStrictEqual(recreated))

  await fs.writeFile(replacement, 'atomic replacement')
  await fs.rename(replacement, physicalFile)
  const replaced = [...recreated, 'change index.js']
  await vi.waitFor(() => expect(events).toStrictEqual(replaced))
  await fs.appendFile(physicalFile, 'edit after atomic replacement')
  const editedAgain = [...replaced, 'change index.js']
  await vi.waitFor(() => expect(events).toStrictEqual(editedAgain))

  watcher.once('unlink', () => renameSync(renamed, physicalFile))
  await fs.rename(physicalFile, renamed)
  const restoredImmediately = [
    ...editedAgain,
    'unlink index.js',
    'add index.js',
  ]
  await vi.waitFor(() => expect(events).toStrictEqual(restoredImmediately))

  // The second path was ignored until Vite explicitly asked to watch it.
  ensureWatchedFile(watcher, virtualSibling, root)
  const secondAdded = [...restoredImmediately, 'add unrelated.js']
  await vi.waitFor(() => expect(events).toStrictEqual(secondAdded))
  await fs.appendFile(sibling, 'edit the second dependency')
  const secondEdited = [...secondAdded, 'change unrelated.js']
  await vi.waitFor(() => expect(events).toStrictEqual(secondEdited))

  expect(watcher.getWatched()[workspace]).toStrictEqual([
    'index[1].js',
    'unrelated.js',
  ])
  watcher.unwatch(physicalFile)
  expect(watcher.getWatched()[workspace]).toStrictEqual(['unrelated.js'])
  await fs.appendFile(physicalFile, 'edit while explicitly unwatched')
  await fs.appendFile(sibling, 'edit the remaining watched file')
  const stillWatchingSibling = [...secondEdited, 'change unrelated.js']
  await vi.waitFor(() => expect(events).toStrictEqual(stillWatchingSibling))
  watcher.add(physicalFile)
  const explicitlyAddedAgain = [...stillWatchingSibling, 'add index.js']
  await vi.waitFor(() => expect(events).toStrictEqual(explicitlyAddedAgain))

  await server.restart()
  expect(server.watcher).not.toBe(watcher)
  const restartedEvents: string[] = []
  server.watcher.on('all', (event, file) => {
    if (path.dirname(file) === workspace) {
      restartedEvents.push(
        event +
          ' ' +
          (file === physicalFile ? 'index.js' : path.basename(file)),
      )
    }
  })
  ensureWatchedFile(server.watcher, virtualFiles[0], root)
  await vi.waitFor(() =>
    expect(restartedEvents).toStrictEqual(['add index.js']),
  )
  await fs.appendFile(physicalFile, 'edit after restart')
  await vi.waitFor(() =>
    expect(restartedEvents).toStrictEqual(['add index.js', 'change index.js']),
  )
  expect(events).toStrictEqual(explicitlyAddedAgain)

  const disabled = await createTestServer({
    root,
    configFile: false,
    optimizeDeps: { noDiscovery: true },
    server: { middlewareMode: true, watch: null, ws: false },
  })
  const disabledEvent = vi.fn()
  disabled.watcher.on('all', disabledEvent)
  ensureWatchedFile(disabled.watcher, virtualFiles[0], root)
  await fs.writeFile(physicalFile, 'another edit')
  await vi.waitFor(() =>
    expect(restartedEvents).toStrictEqual([
      'add index.js',
      'change index.js',
      'change index.js',
    ]),
  )
  expect(disabledEvent).not.toHaveBeenCalled()
})
