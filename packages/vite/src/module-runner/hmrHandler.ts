import type { ErrorPayload, HotPayload } from '#types/hmrPayload'
import { ERR_OUTDATED_OPTIMIZED_DEP } from '../shared/constants'
import { createHMRHandler } from '../shared/hmrHandler'
import { slash } from '../shared/utils'
import type { ModuleRunner } from './runner'

export function createHMRHandlerForRunner(
  runner: ModuleRunner,
): (payload: HotPayload) => Promise<void> {
  return createHMRHandler(async (payload) => {
    const hmrClient = runner.hmrClient
    if (!hmrClient || runner.isClosed()) return
    const handleError = async (payload: ErrorPayload) => {
      await hmrClient.notifyListeners('vite:error', payload)
      const err = payload.err
      hmrClient.logger.error(
        `Internal Server Error\n${err.message}\n${err.stack}`,
      )
    }
    switch (payload.type) {
      case 'connected':
        hmrClient.logger.debug(`connected.`)
        break
      case 'update':
        await hmrClient.notifyListeners('vite:beforeUpdate', payload)
        await Promise.all(
          payload.updates.map(async (update): Promise<void> => {
            if (update.type === 'js-update') {
              return hmrClient.queueUpdate(update)
            }

            hmrClient.logger.error('css hmr is not supported in runner mode.')
          }),
        )
        await hmrClient.notifyListeners('vite:afterUpdate', payload)
        break
      case 'custom': {
        await hmrClient.notifyListeners(payload.event, payload.data)
        break
      }
      case 'full-reload': {
        // only the browser's bundling-fallback page acts on these (see
        // `client.ts`). A runner never shows that page, and resetting it here
        // would break requests that are running.
        if (payload.ifFallback) break
        const { triggeredBy } = payload
        const clearEntrypointUrls = triggeredBy
          ? getModulesEntrypoints(
              runner,
              getModulesByFile(runner, slash(triggeredBy)),
            )
          : findAllEntrypoints(runner)

        if (!clearEntrypointUrls.size) break

        hmrClient.logger.debug(`program reload`)
        await hmrClient.notifyListeners('vite:beforeFullReload', payload)
        await reimportEntrypoints(runner, clearEntrypointUrls)
        break
      }
      case 'prune':
        await hmrClient.notifyListeners('vite:beforePrune', payload)
        try {
          await hmrClient.prunePaths(payload.paths)
        } finally {
          runner._prune(payload.paths)
        }
        break
      case 'error':
        await handleError(payload)
        break
      case 'ping': // noop
        break
      case 'bundled-dev-update':
        runner._bundledDevHmrClient?.handlePush(payload)
        break
      case 'bundled-dev-state':
        runner._bundledDevHmrClient?.handleState(payload)
        if (runner._bundledDevHmrClient?.isNewStateError(payload.err)) {
          await handleError({ type: 'error', err: payload.err! })
        }
        break
      default: {
        const check: never = payload
        return check
      }
    }
  })
}

/**
 * The module runner equivalent of a browser page reload: drop every evaluated
 * module and run the entrypoints again.
 */
export function reloadEntrypoints(runner: ModuleRunner): Promise<void> {
  return reimportEntrypoints(runner, findAllEntrypoints(runner))
}

async function reimportEntrypoints(
  runner: ModuleRunner,
  entrypointUrls: Set<string>,
): Promise<void> {
  if (runner._bundledDevHmrClient) {
    await runner._resetBundledDevRuntime()
  } else {
    runner.evaluatedModules.clear()
  }

  for (const url of entrypointUrls) {
    if (runner.isClosed()) break
    try {
      await runner.import(url)
    } catch (err) {
      if (runner.isClosed()) break
      if (err.code !== ERR_OUTDATED_OPTIMIZED_DEP) {
        runner.hmrClient?.logger.error(
          `An error happened during full reload\n${err.message}\n${err.stack}`,
        )
      }
    }
  }
}

function getModulesByFile(runner: ModuleRunner, file: string): string[] {
  const nodes = runner.evaluatedModules.getModulesByFile(file)
  if (!nodes) {
    return []
  }
  return [...nodes].map((node) => node.id)
}

function getModulesEntrypoints(
  runner: ModuleRunner,
  modules: string[],
  visited = new Set<string>(),
  entrypoints = new Set<string>(),
) {
  for (const moduleId of modules) {
    if (visited.has(moduleId)) continue
    visited.add(moduleId)
    const module = runner.evaluatedModules.getModuleById(moduleId)
    if (!module) {
      continue
    }
    if (!module.importers.size) {
      entrypoints.add(module.url)
      continue
    }
    for (const importer of module.importers) {
      getModulesEntrypoints(runner, [importer], visited, entrypoints)
    }
  }
  return entrypoints
}

function findAllEntrypoints(
  runner: ModuleRunner,
  entrypoints = new Set<string>(),
): Set<string> {
  for (const mod of runner.evaluatedModules.idToModuleMap.values()) {
    if (!mod.importers.size) {
      entrypoints.add(mod.url)
    }
  }
  return entrypoints
}
