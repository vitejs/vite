import { nanoid } from 'nanoid/non-secure'
import { DevRuntime } from 'rolldown/experimental/runtime'
import type { Update } from '#types/hmrPayload'
import type { ModuleNamespace } from '#types/hot'
import { createIsBuiltin } from '../shared/builtin'
import {
  BundledDevHMRClient,
  BundledDevHMRContext,
} from '../shared/bundledDevHmr'
import { BUNDLED_DEV_HMR_PATCH_FILENAME } from '../shared/constants'
import { HMRClient, HMRContext, type HMRLogger } from '../shared/hmr'
import {
  type NormalizedModuleRunnerTransport,
  normalizeModuleRunnerTransport,
} from '../shared/moduleRunnerTransport'
import { analyzeImportedModDifference } from '../shared/ssrTransform'
import { cleanUrl, isPrimitive } from '../shared/utils'
import {
  ssrDynamicImportKey,
  ssrExportAllKey,
  ssrExportNameKey,
  ssrImportKey,
  ssrImportMetaKey,
  ssrModuleExportsKey,
  ssrRolldownRuntimeKey,
} from './constants'
import { createDefaultImportMeta } from './createImportMeta'
import { ESModulesEvaluator } from './esmEvaluator'
import type { EvaluatedModuleNode } from './evaluatedModules'
import { EvaluatedModules } from './evaluatedModules'
import { createHMRHandlerForRunner } from './hmrHandler'
import { hmrLogger, silentConsole } from './hmrLogger'
import { enableSourceMapSupport } from './sourcemap/index'
import type {
  ModuleEvaluator,
  ModuleRunnerContext,
  ModuleRunnerOptions,
  ResolvedResult,
  SSRImportMetadata,
} from './types'
import { posixDirname, posixJoin } from './utils'

interface ModuleRunnerDebugger {
  (formatter: unknown, ...args: unknown[]): void
}

export class ModuleRunner {
  public evaluatedModules: EvaluatedModules
  public hmrClient?: HMRClient
  /**
   * Set instead of a plain `hmrClient` when `rolldownRuntime` is enabled.
   * @internal
   */
  public _bundledDevHmrClient?: BundledDevHMRClient

  private readonly transport: NormalizedModuleRunnerTransport
  private readonly resetSourceMapSupport?: () => void
  private readonly concurrentModuleNodePromises = new Map<
    string,
    Promise<EvaluatedModuleNode>
  >()
  private isBuiltin?: (id: string) => boolean
  private builtinsPromise?: Promise<void>
  // Owned by the runner rather than bootstrapped from the bundle: the modules
  // receive it as the `__rolldown_runtime__` argument, so it has to exist
  // before the first one runs. It is per-runner on purpose — `ssrLoadModule`
  // has its own compat runner, and a global would collide.
  private rolldownDevRuntime?: DevRuntime
  /**
   * Set when the runtime needs a full reload but the runner has no HMR client
   * to receive one. The next `import()` then starts again from the current
   * output.
   */
  private rolldownDevRuntimeNeedsReset = false
  // Set while a full reload replaces the runtime: from the start, while the
  // queued updates still run on the old runtime, until the server serves the
  // new one. `import()` waits for it, so no module runs on a runtime that is
  // being replaced, or from the output the server is about to rebuild.
  private rolldownDevRuntimeReset?: Promise<void>
  // the generation of the output that the runtime started from
  private rolldownOutputGen?: number
  /**
   * The runtime that asked for each payload. A full reload can replace the
   * runtime while a request runs, and the payload must still run against the
   * runtime that asked for it: a Reload answer to an old request must not mark
   * the new runtime. Keyed by the payload's own module node, which is not in
   * the module graph, so the entry goes away with the node.
   */
  private payloadRuntimes = new WeakMap<EvaluatedModuleNode, DevRuntime>()
  /**
   * The module id of each payload URL whose sourcemap `cachedModule` kept,
   * until the runtime releases the payload (`onPayloadReleased`)
   */
  private payloadModuleIds = new Map<string, string>()

  private closed = false

  constructor(
    public options: ModuleRunnerOptions,
    public evaluator: ModuleEvaluator = new ESModulesEvaluator(),
    private debug?: ModuleRunnerDebugger | undefined,
  ) {
    this.evaluatedModules = options.evaluatedModules ?? new EvaluatedModules()
    this.transport = normalizeModuleRunnerTransport(options.transport)
    // independent of HMR: the bundle needs `__rolldown_runtime__` to execute
    // at all, so the runtime exists even when HMR is disabled
    let runtime: DevRuntime | undefined
    if (options.rolldownRuntime) {
      runtime = this.rolldownDevRuntime = this.createRolldownDevRuntime()
    }
    if (options.hmr !== false) {
      const optionsHmr = options.hmr ?? true
      const resolvedHmrLogger: HMRLogger =
        optionsHmr === true || optionsHmr.logger === undefined
          ? hmrLogger
          : optionsHmr.logger === false
            ? silentConsole
            : optionsHmr.logger
      const importUpdatedModule = ({ acceptedPath }: Update) =>
        this.import<ModuleNamespace>(acceptedPath)
      if (runtime) {
        this.hmrClient = this._bundledDevHmrClient = new BundledDevHMRClient(
          resolvedHmrLogger,
          this.transport,
          runtime,
          {
            partialAccept:
              optionsHmr !== true && optionsHmr.partialAccept === true,
            isFallbackPage: false,
            beforeApply: () => 'continue',
            importUpdatedModule,
          },
        )
      } else {
        this.hmrClient = new HMRClient(
          resolvedHmrLogger,
          this.transport,
          importUpdatedModule,
        )
      }
      if (!this.transport.connect) {
        throw new Error(
          'HMR is not supported by this runner transport, but `hmr` option was set to true',
        )
      }
      this.transport.connect(createHMRHandlerForRunner(this))
    } else {
      this.transport.connect?.()
    }
    if (runtime) {
      // registers this runner: the server sends HMR pushes (with a `seq` per
      // connection), build errors and the reloads it asks for only to
      // registered clients
      this.transport.send({
        type: 'custom',
        event: 'vite:client-connected',
        data: { clientId: runtime.clientId },
      })
    }
    if (options.sourcemapInterceptor !== false) {
      this.resetSourceMapSupport = enableSourceMapSupport(this)
    }
  }

  /**
   * URL to execute. Accepts file path, server path or id relative to the root.
   */
  public async import<T = any>(url: string): Promise<T> {
    if (this.rolldownDevRuntimeNeedsReset) {
      this.rolldownDevRuntimeNeedsReset = false
      await this._resetBundledDevRuntime()
    }
    const fetchedModule = await this.fetchEntry(url)
    const exportsObject = await this.cachedRequest(
      fetchedModule.url,
      fetchedModule,
    )
    // A push can come before the entry is fetched, and the entry then runs the
    // code from before the push.
    if (this.rolldownDevRuntime?.missedUpdate()) {
      await this._bundledDevHmrClient?.catchUpMissedUpdates()
    }
    if (
      this.rolldownDevRuntime &&
      fetchedModule.meta &&
      'rolldownModuleId' in fetchedModule.meta &&
      fetchedModule.meta.rolldownModuleId &&
      this.rolldownDevRuntime.isExecuted(fetchedModule.meta.rolldownModuleId)
    ) {
      const loadedExports = this.rolldownDevRuntime.loadExports(
        fetchedModule.meta.rolldownModuleId,
      )
      fetchedModule.exports = loadedExports
      return loadedExports
    }
    return exportsObject
  }

  private async fetchEntry(url: string): Promise<EvaluatedModuleNode> {
    for (let resets = 0; ; resets++) {
      while (this.rolldownDevRuntimeReset) {
        await this.rolldownDevRuntimeReset.catch(() => {})
      }
      const mod = await this.cachedModule(url)
      if (resets > 0 || !this.isEntryFromAnotherOutput(mod)) return mod
      // The runtime starts again from the current output. Two imports that
      // need it share one reset.
      await (
        this.rolldownDevRuntimeReset ?? this._resetBundledDevRuntime()
      ).catch(() => {})
    }
  }

  // Whether `mod` is an entry that did not run yet and that cannot run next to
  // the modules that already run. Its chunks link to the chunks of its own
  // output. When that output is newer than the one the runtime started from,
  // a chunk that changed has a new name, and its modules would run a second
  // time. When an update replaced modules since the start, its chunks link to
  // the old instances.
  private isEntryFromAnotherOutput(mod: EvaluatedModuleNode): boolean {
    const runtime = this.rolldownDevRuntime
    const startGen = this.rolldownOutputGen
    const gen =
      mod.meta && 'rolldownGeneration' in mod.meta
        ? mod.meta.rolldownGeneration
        : undefined
    if (
      !runtime ||
      mod.promise ||
      startGen === undefined ||
      gen === undefined
    ) {
      return false
    }
    return gen !== startGen || runtime.appliedGen !== startGen
  }

  /**
   * Clear all caches including HMR listeners.
   */
  public clearCache(): void {
    this.evaluatedModules.clear()
    this.payloadModuleIds.clear()
    this.hmrClient?.clear()
  }

  /** @internal */
  public async _importPayload(
    runtime: DevRuntime,
    url: string,
  ): Promise<unknown> {
    try {
      // Not through `import()`: it can reset the runtime or wait for a
      // catch-up, and a catch-up can wait for this very pull. Not through
      // `cachedModule` either, so two runtimes never share one node.
      const mod = await this.getModuleInformation(url, undefined, undefined)
      this.payloadRuntimes.set(mod, runtime)
      return await this.cachedRequest(url, mod)
    } finally {
      // A full reload replaced the runtime while the request ran. The old
      // runtime gets no more updates, so it would never release this payload.
      if (runtime !== this.rolldownDevRuntime) {
        this.releasePayload(url)
      }
    }
  }

  private releasePayload(url: string): void {
    const moduleId = this.payloadModuleIds.get(url)
    if (moduleId === undefined) return
    this.payloadModuleIds.delete(url)
    this.evaluatedModules.releaseSourceMap(moduleId)
  }

  /** @internal */
  public async _resetBundledDevRuntime(): Promise<void> {
    const reset = this.resetBundledDevRuntime()
    this.rolldownDevRuntimeReset = reset
    try {
      await reset
    } finally {
      if (this.rolldownDevRuntimeReset === reset) {
        this.rolldownDevRuntimeReset = undefined
      }
    }
  }

  private async resetBundledDevRuntime(): Promise<void> {
    const runtime = this.createRolldownDevRuntime()
    // the updates in the queue still run on the old runtime and modules
    await this._bundledDevHmrClient?.resetForFullReload(runtime)
    if (this.closed) return
    // read after the queue: a reset that ran meanwhile replaced the runtime
    const oldClientId = this.rolldownDevRuntime!.clientId
    this.evaluatedModules.clear()
    this.payloadModuleIds.clear()
    this.moduleHotContexts.clear()
    this.rolldownDevRuntime = runtime
    this.rolldownOutputGen = undefined
    await this.transport.invoke('resetBundledDevClient', [
      oldClientId,
      runtime.clientId,
    ])
  }

  /**
   * Clears all caches, removes all HMR listeners, drops the bundled dev
   * runtime, and resets source map support.
   * This method doesn't stop the HMR connection.
   */
  public async close(): Promise<void> {
    this.resetSourceMapSupport?.()
    this.clearCache()
    this.moduleHotContexts.clear()
    this.rolldownDevRuntime = undefined
    this.rolldownDevRuntimeNeedsReset = false
    this.hmrClient = undefined
    this._bundledDevHmrClient = undefined
    this.closed = true
    await this.transport.disconnect?.()
  }

  /**
   * Returns `true` if the runtime has been closed by calling `close()` method.
   */
  public isClosed(): boolean {
    return this.closed
  }

  private processImport(
    exports: Record<string, any>,
    fetchResult: ResolvedResult,
    metadata?: SSRImportMetadata,
  ) {
    if (!('externalize' in fetchResult)) {
      return exports
    }
    const { url, type } = fetchResult
    if (type !== 'module' && type !== 'commonjs') return exports
    analyzeImportedModDifference(exports, url, type, metadata)
    return exports
  }

  private isCircularRequest(
    mod: EvaluatedModuleNode,
    callstack: string[],
    visited = new Set<string>(),
  ): boolean {
    if (visited.has(mod.id)) {
      return false
    }
    visited.add(mod.id)

    for (const importedModuleId of mod.imports) {
      const importedModule =
        this.evaluatedModules.getModuleById(importedModuleId)
      if (!importedModule?.promise || importedModule.evaluated) {
        continue
      }

      if (callstack.includes(importedModuleId)) {
        return true
      }

      if (this.isCircularRequest(importedModule, callstack, visited)) {
        return true
      }
    }

    return false
  }

  private async cachedRequest(
    url: string,
    mod: EvaluatedModuleNode,
    callstack: string[] = [],
    metadata?: SSRImportMetadata,
  ): Promise<any> {
    const meta = mod.meta!
    const moduleId = meta.id

    const importee = callstack.at(-1)

    if (importee) mod.importers.add(importee)

    // fast path: already evaluated modules can't deadlock
    if (mod.evaluated && mod.promise) {
      return this.processImport(await mod.promise, meta, metadata)
    }

    if (mod.promise) {
      if (
        mod.exports &&
        (callstack.includes(moduleId) || this.isCircularRequest(mod, callstack))
      ) {
        return this.processImport(mod.exports, meta, metadata)
      }
      return this.processImport(await mod.promise, meta, metadata)
    }

    let debugTimer: any
    if (this.debug) {
      debugTimer = setTimeout(() => {
        const getStack = () =>
          `stack:\n${[...callstack, moduleId]
            .reverse()
            .map((p) => `  - ${p}`)
            .join('\n')}`

        this.debug!(
          `[module runner] module ${moduleId} takes over 2s to load.\n${getStack()}`,
        )
      }, 2000)
    }

    try {
      const promise = this.directRequest(url, mod, callstack)
      mod.promise = promise
      mod.evaluated = false
      return this.processImport(await promise, meta, metadata)
    } finally {
      mod.evaluated = true
      if (debugTimer) clearTimeout(debugTimer)
    }
  }

  private async cachedModule(
    url: string,
    importer?: string,
  ): Promise<EvaluatedModuleNode> {
    let cached = this.concurrentModuleNodePromises.get(url)
    if (!cached) {
      const cachedModule = this.evaluatedModules.getModuleByUrl(url)
      cached = this.getModuleInformation(url, importer, cachedModule).finally(
        () => {
          this.concurrentModuleNodePromises.delete(url)
        },
      )
      this.concurrentModuleNodePromises.set(url, cached)
    } else {
      this.debug?.('[module runner] using cached module info for', url)
    }

    return cached
  }

  private ensureBuiltins(): Promise<void> | undefined {
    if (this.isBuiltin) return

    this.builtinsPromise ??= (async () => {
      try {
        this.debug?.('[module runner] fetching builtins from server')
        const serializedBuiltins = await this.transport.invoke(
          'getBuiltins',
          [],
        )
        const builtins = serializedBuiltins.map((builtin) =>
          typeof builtin === 'object' && builtin && 'type' in builtin
            ? builtin.type === 'string'
              ? builtin.value
              : new RegExp(builtin.source, builtin.flags)
            : // NOTE: Vitest returns raw values instead of serialized ones
              builtin,
        )
        this.isBuiltin = createIsBuiltin(builtins)
        this.debug?.('[module runner] builtins loaded:', builtins)
      } finally {
        this.builtinsPromise = undefined
      }
    })()

    return this.builtinsPromise
  }

  private async getModuleInformation(
    url: string,
    importer: string | undefined,
    cachedModule: EvaluatedModuleNode | undefined,
  ): Promise<EvaluatedModuleNode> {
    if (this.closed) {
      throw new Error(`Vite module runner has been closed.`)
    }

    await this.ensureBuiltins()

    this.debug?.('[module runner] fetching', url)

    const isCached = !!(typeof cachedModule === 'object' && cachedModule.meta)

    const fetchedModule = // fast return for established externalized pattern
      (
        url.startsWith('data:') || this.isBuiltin?.(url)
          ? { externalize: url, type: 'builtin' }
          : await this.transport.invoke('fetchModule', [
              url,
              importer,
              {
                cached: isCached,
                startOffset: this.evaluator.startOffset,
              },
            ])
      ) as ResolvedResult

    // `close()` can run while the fetch is pending
    if (this.closed) {
      throw new Error(`Vite module runner has been closed.`)
    }

    if ('cache' in fetchedModule) {
      if (!cachedModule || !cachedModule.meta) {
        throw new Error(
          `Module "${url}" was mistakenly invalidated during fetch phase.`,
        )
      }
      return cachedModule
    }

    const moduleId =
      'externalize' in fetchedModule
        ? fetchedModule.externalize
        : fetchedModule.id
    const moduleUrl = 'url' in fetchedModule ? fetchedModule.url : url
    const module = this.evaluatedModules.ensureModule(moduleId, moduleUrl)

    if ('invalidate' in fetchedModule && fetchedModule.invalidate) {
      this.evaluatedModules.invalidateModule(module)
      this.moduleHotContexts.delete(module.url)
    }

    fetchedModule.url = moduleUrl
    fetchedModule.id = moduleId
    module.meta = fetchedModule

    // The first chunk of the output is the entry. A later chunk can be from a
    // newer output, but the runner heard of every update since the entry.
    if (
      this.rolldownDevRuntime &&
      this.rolldownDevRuntime.knownGen < 0 &&
      'rolldownGeneration' in fetchedModule &&
      fetchedModule.rolldownGeneration !== undefined
    ) {
      this.rolldownDevRuntime.setOutputGeneration(
        fetchedModule.rolldownGeneration,
      )
      this.rolldownOutputGen = fetchedModule.rolldownGeneration
    }

    // Do not keep payloads in memory. Each payload has a unique id, so its
    // sourcemap is kept only until the runtime releases the payload.
    if (module.url.startsWith(`/${BUNDLED_DEV_HMR_PATCH_FILENAME}?`)) {
      this.evaluatedModules.removeModule(module, { retainSourceMap: true })
      this.payloadModuleIds.set(module.url, module.id)
    }

    return module
  }

  // override is allowed, consider this a public API
  protected async directRequest(
    url: string,
    mod: EvaluatedModuleNode,
    _callstack: string[],
  ): Promise<any> {
    const fetchResult = mod.meta!
    const moduleId = fetchResult.id
    const callstack = [..._callstack, moduleId]

    const request = async (dep: string, metadata?: SSRImportMetadata) => {
      const importer = ('file' in fetchResult && fetchResult.file) || moduleId
      const depMod = await this.cachedModule(dep, importer)
      depMod.importers.add(moduleId)
      mod.imports.add(depMod.id)

      return this.cachedRequest(dep, depMod, callstack, metadata)
    }

    const dynamicRequest = async (dep: string) => {
      // it's possible to provide an object with toString() method inside import()
      dep = String(dep)
      if (dep[0] === '.') {
        dep = posixJoin(posixDirname(url), dep)
      }
      return request(dep, { isDynamicImport: true })
    }

    if ('externalize' in fetchResult) {
      const { externalize } = fetchResult
      this.debug?.('[module runner] externalizing', externalize)
      const exports = await this.evaluator.runExternalModule(externalize)
      mod.exports = exports
      this.rolldownDevRuntime?.registerModule(externalize, { exports })
      return exports
    }

    const { code, file } = fetchResult

    if (code == null) {
      const importer = callstack[callstack.length - 2]
      throw new Error(
        `[module runner] Failed to load "${url}"${
          importer ? ` imported from ${importer}` : ''
        }`,
      )
    }

    const createImportMeta =
      this.options.createImportMeta ?? createDefaultImportMeta

    const modulePath = cleanUrl(file || moduleId)
    // disambiguate the `<UNIT>:/` on windows: see nodejs/node#31710
    const meta = await createImportMeta(modulePath)
    const exports = Object.create(null)
    Object.defineProperty(exports, Symbol.toStringTag, {
      value: 'Module',
      enumerable: false,
      configurable: false,
    })

    mod.exports = exports

    if (this.hmrClient) {
      Object.defineProperty(meta, 'hot', {
        enumerable: true,
        get: () => {
          return this.ensureModuleHotContext(mod.url)
        },
        set: (value) => {
          this.moduleHotContexts.set(mod.url, value)
        },
      })
    }

    const context: ModuleRunnerContext = {
      [ssrImportKey]: request,
      [ssrDynamicImportKey]: dynamicRequest,
      [ssrModuleExportsKey]: exports,
      [ssrExportAllKey]: (obj: any) => exportAll(exports, obj),
      [ssrExportNameKey]: (name, getter) =>
        Object.defineProperty(exports, name, {
          enumerable: true,
          configurable: true,
          get: getter,
        }),
      [ssrImportMetaKey]: meta,
      [ssrRolldownRuntimeKey]:
        this.payloadRuntimes.get(mod) ?? this.rolldownDevRuntime,
    }

    this.debug?.('[module runner] executing', meta.href)

    await this.evaluator.runInlinedModule(context, code, mod)

    return exports
  }

  private moduleHotContexts = new Map<string, HMRContext>()

  private createRolldownDevRuntime(): DevRuntime {
    class ViteDevRuntime extends DevRuntime {
      constructor(private readonly runner: ModuleRunner) {
        super(nanoid())
      }

      // the runner has no request header limit, so it never sends a query in a POST body
      override maxQueryLength = Infinity
      // unknown until the runner fetches the entry chunk
      override knownGen = -1

      // Rolldown's runtime uses `import` that will not be rewritten by the module runner transform
      override importPatch(url: string): Promise<unknown> {
        return this.runner._importPayload(this, url)
      }

      override hooks: DevRuntime['hooks'] = {
        createModuleHotContext: (id) =>
          this.runner.createBundledModuleHotContext(this, id),
        onModuleCacheRemoval: (id) =>
          this.runner._bundledDevHmrClient?.handleModuleCacheRemoval(id),
        // A replaced runtime can still finish a request it started. The
        // shared client serves the new runtime then, so it must not reload.
        onMissingFactory: (id) => {
          if (this.runner.rolldownDevRuntime !== this) return
          if (this.runner._bundledDevHmrClient) {
            this.runner._bundledDevHmrClient.handleMissingFactory(id)
          } else {
            this.runner.rolldownDevRuntimeNeedsReset = true
          }
        },
        onReloadNeeded: (reason) => {
          if (this.runner.rolldownDevRuntime !== this) return
          if (this.runner._bundledDevHmrClient) {
            this.runner._bundledDevHmrClient.handleReloadNeeded(reason)
          } else {
            this.runner.rolldownDevRuntimeNeedsReset = true
          }
        },
        onPayloadReleased: (url) => {
          if (this.runner.rolldownDevRuntime !== this) return
          this.runner.releasePayload(url)
        },
        onCaughtUp: () => {
          if (this.runner.rolldownDevRuntime !== this) return
          this.runner._bundledDevHmrClient?.catchUpMissedUpdates()
        },
      }
    }
    return new ViteDevRuntime(this)
  }

  /**
   * A module of the bundle asks for its hot context each time it runs. Like
   * the browser client, it gets a new context, which drops the accept
   * callbacks of the version that ran before. `hot.data` is kept.
   */
  // oxlint-disable-next-line no-unused-private-class-members used in hooks above
  private createBundledModuleHotContext(runtime: DevRuntime, id: string) {
    const client = this._bundledDevHmrClient
    if (!client) {
      return
    }
    // A replaced runtime can still run a module it requested. The shared
    // client serves the new runtime, so that module gets a context of its own
    // that no update reaches.
    if (runtime !== this.rolldownDevRuntime) {
      return new HMRContext(
        new HMRClient(client.logger, this.transport, () =>
          Promise.reject(new Error('a replaced runtime gets no updates')),
        ),
        id,
      )
    }
    const hotContext = new BundledDevHMRContext(client, id)
    this.moduleHotContexts.set(id, hotContext)
    return hotContext
  }

  private ensureModuleHotContext(url: string) {
    if (!this.hmrClient) {
      return
    }

    if (!this.moduleHotContexts.has(url)) {
      this.debug?.('[module runner] creating hmr context for', url)
      // in full-bundle mode `invalidate()` is resolved locally against the
      // rolldown runtime graph instead of being sent to the server
      const hotContext = this._bundledDevHmrClient
        ? new BundledDevHMRContext(this._bundledDevHmrClient, url)
        : new HMRContext(this.hmrClient, url)
      this.moduleHotContexts.set(url, hotContext)
    }
    return this.moduleHotContexts.get(url)
  }
}

function exportAll(exports: any, sourceModule: any) {
  // when a module exports itself it causes
  // call stack error
  if (exports === sourceModule) return

  if (
    isPrimitive(sourceModule) ||
    Array.isArray(sourceModule) ||
    sourceModule instanceof Promise
  )
    return

  for (const key in sourceModule) {
    if (key !== 'default' && key !== '__esModule' && !(key in exports)) {
      try {
        Object.defineProperty(exports, key, {
          enumerable: true,
          configurable: true,
          get: () => sourceModule[key],
        })
      } catch {}
    }
  }
}
