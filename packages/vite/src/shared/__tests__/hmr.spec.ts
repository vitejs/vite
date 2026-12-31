import { describe, expect, test, vi } from 'vitest'
import type { Update } from '#types/hmrPayload'
import { HMRClient, HMRContext } from '../hmr'
import type { NormalizedModuleRunnerTransport } from '../moduleRunnerTransport'

function createHMRClient(importUpdatedModule = vi.fn()) {
  const transport: NormalizedModuleRunnerTransport = {
    send: async () => {},
    invoke: async () => {
      throw new Error('unused')
    },
  }
  const client = new HMRClient(
    { error: () => {}, debug: () => {} },
    transport,
    importUpdatedModule,
  )
  return { client, importUpdatedModule }
}

const selfUpdate: Update = {
  type: 'js-update',
  path: '/src/left.js',
  acceptedPath: '/src/left.js',
  timestamp: 1,
}

describe('HMRClient.prunePaths', () => {
  test('forgets the HMR registration of pruned modules', async () => {
    const { client, importUpdatedModule } = createHMRClient()
    const path = '/src/left.js'

    const context = new HMRContext(client, path)
    context.accept(() => {})
    context.dispose(() => {})
    context.prune(() => {})

    expect(client.hotModulesMap.has(path)).toBe(true)
    expect(client.disposeMap.has(path)).toBe(true)
    expect(client.pruneMap.has(path)).toBe(true)
    expect(client.dataMap.has(path)).toBe(true)

    await client.prunePaths([path])

    expect(client.hotModulesMap.has(path)).toBe(false)
    expect(client.disposeMap.has(path)).toBe(false)
    expect(client.pruneMap.has(path)).toBe(false)
    expect(client.dataMap.has(path)).toBe(false)

    // a later update for the pruned module must not try to re-import it
    await client.queueUpdate(selfUpdate)
    expect(importUpdatedModule).not.toHaveBeenCalled()
  })

  test('keeps the HMR registration of modules that are still imported', async () => {
    const { client } = createHMRClient()
    const prunedPath = '/src/left.js'
    const keptPath = '/src/right.js'

    new HMRContext(client, prunedPath).accept(() => {})
    new HMRContext(client, keptPath).accept(() => {})

    await client.prunePaths([prunedPath])

    expect(client.hotModulesMap.has(prunedPath)).toBe(false)
    expect(client.hotModulesMap.has(keptPath)).toBe(true)
  })
})
