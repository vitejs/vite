import { fileURLToPath } from 'node:url'
import type { InlineConfig } from '../config'
import { resolveConfig } from '../config'
import { createRunnableDevEnvironment } from '../server/environments/runnableEnvironment'
import { isInNodeModules, mergeConfig } from '../utils'

interface RunnerImportResult<T> {
  module: T
  dependencies: string[]
  /**
   * @internal Files outside `node_modules` of the bare imports that stay
   * external, such as a workspace package.
   */
  linkedPackageImports: string[]
}

/**
 * Import any file using the default Vite environment.
 * @experimental
 */
export async function runnerImport<T>(
  moduleId: string,
  inlineConfig?: InlineConfig,
): Promise<RunnerImportResult<T>> {
  const isModuleSyncConditionEnabled = (await import('#module-sync-enabled'))
    .default
  const config = await resolveConfig(
    mergeConfig(inlineConfig || {}, {
      configFile: false,
      envDir: false,
      cacheDir: process.cwd(),
      environments: {
        inline: {
          consumer: 'server',
          dev: {
            moduleRunnerTransform: true,
          },
          resolve: {
            external: true,
            mainFields: [],
            conditions: [
              'node',
              ...(isModuleSyncConditionEnabled ? ['module-sync'] : []),
            ],
          },
        },
      },
    } satisfies InlineConfig),
    'serve',
  )
  const environment = createRunnableDevEnvironment('inline', config, {
    runnerOptions: {
      hmr: {
        logger: false,
      },
    },
    hot: false,
  })
  await environment.init()
  try {
    const module = await environment.runner.import(moduleId)
    const modules = [
      ...environment.runner.evaluatedModules.urlToIdModuleMap.values(),
    ]
    const dependencies = modules
      .filter((m) => {
        // ignore all externalized modules
        if (!m.meta || 'externalize' in m.meta) {
          return false
        }
        // ignore the current module
        return m.exports !== module
      })
      .map((m) => m.file)
    const linkedPackageImports = modules.flatMap((m) => {
      const url = m.meta && 'externalize' in m.meta ? m.meta.externalize : ''
      if (!url.startsWith('file:')) return []
      const file = fileURLToPath(url)
      return isInNodeModules(file) ? [] : [file]
    })
    return {
      module,
      dependencies,
      linkedPackageImports,
    }
  } finally {
    await environment.close()
  }
}
