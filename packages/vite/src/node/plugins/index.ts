import aliasPlugin, { type ResolverFunction } from '@rollup/plugin-alias'
import type { ObjectHook, RollupError } from 'rolldown'
import {
  viteAliasPlugin as nativeAliasPlugin,
  viteJsonPlugin as nativeJsonPlugin,
  oxcRuntimePlugin,
} from 'rolldown/experimental'
import type { Alias } from '#dep-types/alias'
import { cleanUrl, withTrailingSlash } from '../../shared/utils'
import { resolveBuildPlugins } from '../build'
import type { PluginHookUtils, ResolvedConfig } from '../config'
import { watchPackageDataPlugin } from '../packages'
import {
  type HookHandler,
  type Plugin,
  type PluginWithRequiredHook,
} from '../plugin'
import { assetPlugin } from './asset'
import { assetImportMetaUrlPlugin } from './assetImportMetaUrl'
import {
  bundledDevClientImportsPlugin,
  clientInjectionsPlugin,
} from './clientInjections'
import { cssAnalysisPlugin, cssPlugin, cssPostPlugin } from './css'
import { definePlugin } from './define'
import { dynamicImportVarsPlugin } from './dynamicImportVars'
import { esbuildBannerFooterCompatPlugin } from './esbuildBannerFooterCompatPlugin'
import { forwardConsolePlugin } from './forwardConsole'
import { buildHtmlPlugin, htmlInlineProxyPlugin } from './html'
import { importAnalysisPlugin } from './importAnalysis'
import { importGlobPlugin } from './importMetaGlob'
import { modulePreloadPolyfillPlugin } from './modulePreloadPolyfill'
import { optimizedDepsPlugin } from './optimizedDeps'
import { oxcPlugin } from './oxc'
import {
  type PluginFilter,
  type TransformHookFilter,
  createFilterForTransform,
  createIdFilter,
} from './pluginFilter'
import { preAliasPlugin } from './preAlias'
import { oxcResolvePlugin } from './resolve'
import { wasmHelperPlugin } from './wasm'
import { webWorkerPlugin } from './worker'
import { workerImportMetaUrlPlugin } from './workerImportMetaUrl'

export async function resolvePlugins(
  config: ResolvedConfig,
  prePlugins: Plugin[],
  normalPlugins: Plugin[],
  postPlugins: Plugin[],
): Promise<Plugin[]> {
  const isBuild = config.command === 'build'
  const isWorker = config.isWorker
  const anyEnvBundled =
    isBuild || Object.values(config.environments).some((env) => env.isBundled)
  const buildPlugins = anyEnvBundled
    ? resolveBuildPlugins(config)
    : { pre: [], post: [] }
  const { modulePreload } = config.build

  return [
    optimizedDepsPlugin(),
    !isWorker ? watchPackageDataPlugin(config.packageCache) : null,
    preAliasPlugin(config),
    aliasQueryPlugin(config.resolve.alias, viteAliasCustomResolver),
    {
      ...aliasPlugin({
        // @ts-expect-error aliasPlugin receives rollup types
        entries: config.resolve.alias,
        customResolver: viteAliasCustomResolver,
      }),
      applyToEnvironment(environment) {
        if (
          environment.config.isBundled &&
          !environment.config.resolve.alias.some((v) => v.customResolver)
        ) {
          return nativeAliasPlugin({
            entries: config.resolve.alias.map((item) => {
              return {
                find: item.find,
                replacement: item.replacement,
              }
            }),
          })
        }
        return true
      },
    } as Plugin,

    ...prePlugins,

    modulePreload !== false && modulePreload.polyfill
      ? modulePreloadPolyfillPlugin()
      : null,
    // before the resolver, which cannot resolve the client's public URL
    bundledDevClientImportsPlugin(config),
    ...oxcResolvePlugin(
      {
        root: config.root,
        isProduction: config.isProduction,
        isBuild,
        packageCache: config.packageCache,
        asSrc: true,
        optimizeDeps: true,
        externalize: true,
        legacyInconsistentCjsInterop: config.legacy?.inconsistentCjsInterop,
      },
      isWorker
        ? {
            ...config,
            consumer: 'client',
            isBundled: true,
            optimizeDepsPluginNames: [],
            safeModulePaths: config.environments.client.safeModulePaths,
          }
        : undefined,
    ),
    htmlInlineProxyPlugin(config),
    cssPlugin(config),
    esbuildBannerFooterCompatPlugin(config),
    // @oxc-project/runtime resolution is handled by rolldown in build
    config.oxc !== false
      ? ({
          // oxlint-disable-next-line typescript/no-misused-spread - BuiltinPlugin is fine
          ...oxcRuntimePlugin(),
          applyToEnvironment(environment) {
            return !environment.config.isBundled
          },
        } satisfies Plugin)
      : null,
    config.oxc !== false ? oxcPlugin(config) : null,
    nativeJsonPlugin({ ...config.json, minify: isBuild }),
    wasmHelperPlugin(),
    webWorkerPlugin(config),
    assetPlugin(config),
    // for now client only
    config.server.forwardConsole.enabled &&
      forwardConsolePlugin({ environments: ['client'] }),

    ...normalPlugins,

    definePlugin(config),
    cssPostPlugin(config),
    buildHtmlPlugin(config),
    workerImportMetaUrlPlugin(config),
    assetImportMetaUrlPlugin(config),
    ...buildPlugins.pre,
    dynamicImportVarsPlugin(config),
    importGlobPlugin(config),

    ...postPlugins,

    ...buildPlugins.post,

    // internal server-only plugins are always applied after everything else
    clientInjectionsPlugin(config),
    cssAnalysisPlugin(config),
    importAnalysisPlugin(config),
  ].filter(Boolean) as Plugin[]
}

export function createPluginHookUtils(
  plugins: readonly Plugin[],
): PluginHookUtils {
  // sort plugins per hook
  const sortedPluginsCache = new Map<keyof Plugin, Plugin[]>()
  function getSortedPlugins<K extends keyof Plugin>(
    hookName: K,
  ): PluginWithRequiredHook<K>[] {
    if (sortedPluginsCache.has(hookName))
      return sortedPluginsCache.get(hookName) as PluginWithRequiredHook<K>[]
    const sorted = getSortedPluginsByHook(hookName, plugins)
    sortedPluginsCache.set(hookName, sorted)
    return sorted
  }
  function getSortedPluginHooks<K extends keyof Plugin>(
    hookName: K,
  ): NonNullable<HookHandler<Plugin[K]>>[] {
    const plugins = getSortedPlugins(hookName)
    return plugins.map((p) => getPluginHookHandler(p, hookName)).filter(Boolean)
  }

  return {
    getSortedPlugins,
    getSortedPluginHooks,
  }
}

export function getSortedPluginsByHook<K extends keyof Plugin>(
  hookName: K,
  plugins: readonly Plugin[],
): PluginWithRequiredHook<K>[] {
  const sortedPlugins: Plugin[] = []
  // Use indexes to track and insert the ordered plugins directly in the
  // resulting array to avoid creating 3 extra temporary arrays per hook
  let pre = 0,
    normal = 0,
    post = 0
  for (const plugin of plugins) {
    const hook = plugin[hookName]
    if (hook) {
      if (typeof hook === 'object') {
        if (hook.order === 'pre') {
          sortedPlugins.splice(pre++, 0, plugin)
          continue
        }
        if (hook.order === 'post') {
          sortedPlugins.splice(pre + normal + post++, 0, plugin)
          continue
        }
      }
      sortedPlugins.splice(pre + normal++, 0, plugin)
    }
  }

  return sortedPlugins as PluginWithRequiredHook<K>[]
}

export function getHookHandler<T extends ObjectHook<Function>>(
  hook: T,
): HookHandler<T> {
  return (typeof hook === 'object' ? hook.handler : hook) as HookHandler<T>
}

interface TaggedHandler {
  handler: Function
  tagged: Function
}

const taggedHandlers = new WeakMap<Plugin, Map<keyof Plugin, TaggedHandler>>()

export function getPluginHookHandler<K extends keyof Plugin>(
  plugin: Plugin,
  hookName: K,
): NonNullable<HookHandler<Plugin[K]>> {
  const handler = getHookHandler(plugin[hookName])
  if (!handler) return handler

  let handlers = taggedHandlers.get(plugin)
  if (!handlers) {
    handlers = new Map()
    taggedHandlers.set(plugin, handlers)
  }
  let cached = handlers.get(hookName)
  if (cached?.handler !== handler) {
    cached = {
      handler,
      tagged: tagHandlerErrors(handler, plugin, hookName),
    }
    handlers.set(hookName, cached)
  }
  return cached.tagged as NonNullable<HookHandler<Plugin[K]>>
}

function tagHandlerErrors(
  handler: (this: unknown, ...args: unknown[]) => unknown,
  plugin: Plugin,
  hook: string,
) {
  const rethrowTagged = (e: unknown): never => {
    tagPluginError(e, plugin.name, hook)
    throw e
  }
  return function (this: unknown, ...args: unknown[]) {
    try {
      const result = handler.apply(this, args)
      return result instanceof Promise
        ? result.then(undefined, rethrowTagged)
        : result
    } catch (e) {
      rethrowTagged(e)
    }
  }
}

function tagPluginError(e: unknown, plugin: string, hook: string): void {
  if (typeof e !== 'object' || e == null) return
  const err = e as RollupError
  if (err.plugin) return
  err.plugin = plugin
  err.hook = hook
}

type FilterForPluginValue = {
  resolveId?: PluginFilter | undefined
  load?: PluginFilter | undefined
  transform?: TransformHookFilter | undefined
}
const filterForPlugin = new WeakMap<Plugin, FilterForPluginValue>()

export function getCachedFilterForPlugin<
  H extends 'resolveId' | 'load' | 'transform',
>(plugin: Plugin, hookName: H): FilterForPluginValue[H] | undefined {
  let filters = filterForPlugin.get(plugin)
  if (filters && hookName in filters) {
    return filters[hookName]
  }

  if (!filters) {
    filters = {}
    filterForPlugin.set(plugin, filters)
  }

  let filter: PluginFilter | TransformHookFilter | undefined
  switch (hookName) {
    case 'resolveId': {
      const rawFilter = extractFilter(plugin.resolveId)?.id
      filters.resolveId = createIdFilter(rawFilter)
      filter = filters.resolveId
      break
    }
    case 'load': {
      const rawFilter = extractFilter(plugin.load)?.id
      filters.load = createIdFilter(rawFilter)
      filter = filters.load
      break
    }
    case 'transform': {
      const rawFilters = extractFilter(plugin.transform)
      filters.transform = createFilterForTransform(
        rawFilters?.id,
        rawFilters?.code,
        rawFilters?.moduleType,
      )
      filter = filters.transform
      break
    }
  }
  return filter as FilterForPluginValue[H] | undefined
}

function extractFilter<T extends Function, F>(
  hook: ObjectHook<T, { filter?: F }> | undefined,
) {
  return hook && 'filter' in hook && hook.filter ? hook.filter : undefined
}

// Same as `@rollup/plugin-alias` default resolver, but we attach additional meta
// if we can't resolve to something, which will error in `importAnalysis`
export const viteAliasCustomResolver: ResolverFunction = async function (
  id,
  importer,
  options,
) {
  const resolved = await this.resolve(id, importer, options)
  return resolved || { id, meta: { 'vite:alias': { noResolved: true } } }
}

/**
 * Matches exact string aliases before `?query` / `#hash` suffixes so a shorter
 * parent prefix alias does not intercept `subpath?url` before `subpath`.
 */
export function aliasQueryPlugin(
  entries: readonly Alias[],
  customResolver?: ResolverFunction,
): Plugin {
  const hasStringEntry = entries.some(
    (entry) =>
      typeof entry.find === 'string' &&
      !entry.find.includes('?') &&
      !entry.find.includes('#'),
  )
  return {
    name: 'vite:alias-query',
    resolveId(id, importer, options) {
      if (!hasStringEntry) return
      const cleanId = cleanUrl(id)
      if (cleanId === id) return
      const suffix = id.slice(cleanId.length)
      for (const entry of entries) {
        if (entry.find instanceof RegExp) {
          if (entry.find.test(id)) return
          continue
        }
        if (entry.find.includes('?') || entry.find.includes('#')) {
          if (id === entry.find || id.startsWith(withTrailingSlash(entry.find)))
            return
          continue
        }
        if (cleanId === entry.find) {
          const updatedId = entry.replacement + suffix
          const resolveOptions = { ...options, skipSelf: true }
          const resolver = entry.customResolver ?? customResolver
          if (resolver) {
            return (resolver as Function).call(
              this,
              updatedId,
              importer,
              resolveOptions,
            )
          }
          return this.resolve(updatedId, importer, resolveOptions).then(
            (resolved) => resolved || { id: updatedId },
          )
        }
        if (id.startsWith(withTrailingSlash(entry.find))) {
          return
        }
      }
    },
  }
}
