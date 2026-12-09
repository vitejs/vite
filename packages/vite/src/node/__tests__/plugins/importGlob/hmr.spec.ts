import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { ResolvedConfig } from '../../../config'
import type { Environment } from '../../../environment'
import { importGlobPlugin } from '../../../plugins/importMetaGlob'

describe('glob hmr invalidation', () => {
  it('buildStart in one environment does not clear another environment', async () => {
    const root = import.meta.dirname
    const config = {
      root,
      command: 'serve',
      logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
      experimental: { importGlobRestoreExtension: false },
    } as unknown as ResolvedConfig
    const plugin = importGlobPlugin(config)

    const moduleGraph = { getModuleById: () => ({}) }
    const clientEnv = {
      name: 'client',
      config: { isBundled: false },
      moduleGraph,
    } as unknown as Environment
    const ssrEnv = {
      name: 'ssr',
      config: { isBundled: false },
      moduleGraph,
    } as unknown as Environment

    // register glob matchers for the client environment
    const transform = plugin.transform as any
    await transform.handler.call(
      {
        environment: clientEnv,
        resolve: async (id: string) => ({ id }),
      },
      `import.meta.glob('./fixture-a/*.ts')`,
      join(root, 'entry.ts'),
    )

    // the ssr environment's buildStart fires lazily on the first ssr request
    ;(plugin.buildStart as any).call({ environment: ssrEnv })

    // a new file matching the glob should still invalidate the client module
    const hotUpdate = plugin.hotUpdate as any
    const modules = hotUpdate.call(
      { environment: clientEnv },
      {
        type: 'create',
        file: join(root, 'fixture-a/new-file.ts'),
        modules: [],
      },
    )
    expect(modules).toHaveLength(1)
  })
})
