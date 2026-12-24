import { ModuleRunner } from 'vite/module-runner'
import { expect, onTestFinished, test } from 'vitest'
import type { DevEnvironment } from '../../..'
import { createServer } from '../../../server'

async function waitForPendingTransforms(environment: DevEnvironment) {
  while (environment._pendingRequests.size > 0) {
    await Promise.allSettled(
      [...environment._pendingRequests.values()].map(({ request }) => request),
    )
  }
}

async function setup(preTransformRequests: boolean) {
  const loads: Record<string, number> = {}
  const modules: Record<string, () => string> = {
    'virtual:entry': () =>
      `export { count } from 'virtual:middle'\n` +
      `export { stable } from 'virtual:stable'`,
    'virtual:middle': () => `export { count } from 'virtual:counter'`,
    'virtual:counter': () => `export const count = ${loads['virtual:counter']}`,
    'virtual:stable': () => `export const stable = {}`,
  }

  const server = await createServer({
    configFile: false,
    root: import.meta.dirname,
    logLevel: 'error',
    server: { middlewareMode: true, watch: null, ws: false },
    optimizeDeps: { noDiscovery: true, include: [] },
    environments: { ssr: { dev: { preTransformRequests } } },
    plugins: [
      {
        name: 'virtual-modules',
        resolveId(id) {
          if (id in modules) return '\0' + id
        },
        load(id) {
          const name = id.slice(1)
          if (id[0] !== '\0' || !(name in modules)) return
          loads[name] = (loads[name] ?? 0) + 1
          return modules[name]()
        },
      },
    ],
  })
  onTestFinished(() => server.close())

  const environment = server.environments.ssr
  const runner = new ModuleRunner({
    hmr: false,
    sourcemapInterceptor: false,
    transport: {
      async invoke(payload) {
        const result = await environment.hot.handleInvoke(payload)
        await waitForPendingTransforms(environment)
        return result
      },
    },
  })
  onTestFinished(() => runner.close())

  const invalidate = (name: string) =>
    environment.moduleGraph.invalidateModule(
      environment.moduleGraph.getModuleById('\0' + name)!,
    )

  return { environment, runner, invalidate, loads, modules }
}

for (const preTransformRequests of [true, false]) {
  test(`re-evaluates an invalidated dependency of a changed module with preTransformRequests: ${preTransformRequests}`, async () => {
    const { runner, invalidate, loads } = await setup(preTransformRequests)
    const before = await runner.import('virtual:entry')
    expect(before.count).toBe(1)

    invalidate('virtual:entry')
    invalidate('virtual:counter')

    const after = await runner.import('virtual:entry')
    expect(after.count).toBe(2)
    expect(after.stable).toBe(before.stable)
    expect(loads).toStrictEqual({
      'virtual:entry': 2,
      'virtual:middle': 1,
      'virtual:counter': 2,
      'virtual:stable': 1,
    })
  })
}

test('re-evaluates a module invalidated while it was being fetched', async () => {
  const { environment, runner, invalidate, loads, modules } = await setup(true)
  const loadCounter = modules['virtual:counter']
  modules['virtual:counter'] = () => {
    if (loads['virtual:counter'] === 1) invalidate('virtual:counter')
    return loadCounter()
  }
  expect((await runner.import('virtual:counter')).count).toBe(1)

  await environment.warmupRequest('virtual:counter')

  expect((await runner.import('virtual:counter')).count).toBe(2)
})
