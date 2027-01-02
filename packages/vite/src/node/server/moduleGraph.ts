import { extname } from 'node:path'
import type { ModuleInfo, PartialResolvedId } from 'rolldown'
import { stringifyModuleId } from 'rolldown/utils'
import { cleanUrl } from '../../shared/utils'
import { FS_PREFIX } from '../constants'
import { resolvePnpVirtualPath } from '../packages'
import { isDirectCSSRequest } from '../plugins/css'
import {
  monotonicDateNow,
  normalizePath,
  removeImportQuery,
  removeTimestampQuery,
} from '../utils'
import { parseModuleUrl, withModuleUrlAttributes } from './moduleUrl'
import type { TransformResult } from './transformRequest'

export class EnvironmentModuleNode {
  environment: string
  /**
   * Public served url path, starts with /
   */
  url: string
  /**
   * Resolved module identity, including import attributes when enabled.
   */
  id: string | null = null
  /** Resolved ID with the original query. */
  rawId: string | null = null
  attributes: Record<string, string> = {}
  file: string | null = null
  type: 'js' | 'css' | 'asset'
  info?: ModuleInfo
  meta?: Record<string, any>
  importers: Set<EnvironmentModuleNode> = new Set()

  importedModules: Set<EnvironmentModuleNode> = new Set()

  acceptedHmrDeps: Set<EnvironmentModuleNode> = new Set()
  acceptedHmrExports: Set<string> | null = null
  importedBindings: Map<string, Set<string>> | null = null
  isSelfAccepting?: boolean
  transformResult: TransformResult | null = null

  // ssrModule and ssrError are no longer needed. They are on the module runner module cache.
  // Once `ssrLoadModule` is re-implemented on top of the new APIs, we can delete these.
  ssrModule: Record<string, any> | null = null
  ssrError: Error | null = null

  lastHMRTimestamp = 0
  /**
   * `import.meta.hot.invalidate` is called by the client.
   * If there's multiple clients, multiple `invalidate` request is received.
   * This property is used to dedupe those request to avoid multiple updates happening.
   * @internal
   */
  lastHMRInvalidationReceived = false
  lastInvalidationTimestamp = 0
  /**
   * If the module only needs to update its imports timestamp (e.g. within an HMR chain),
   * it is considered soft-invalidated. In this state, its `transformResult` should exist,
   * and the next `transformRequest` for this module will replace the timestamps.
   *
   * By default the value is `undefined` if it's not soft/hard-invalidated. If it gets
   * soft-invalidated, this will contain the previous `transformResult` value. If it gets
   * hard-invalidated, this will be set to `'HARD_INVALIDATED'`.
   * @internal
   */
  invalidationState: TransformResult | 'HARD_INVALIDATED' | undefined
  /**
   * The module urls that are statically imported in the code. This information is separated
   * out from `importedModules` as only importers that statically import the module can be
   * soft invalidated. Other imports (e.g. watched files) needs the importer to be hard invalidated.
   * @internal
   */
  staticImportedUrls?: Set<string>

  /**
   * @param setIsSelfAccepting - set `false` to set `isSelfAccepting` later. e.g. #7870
   */
  constructor(url: string, environment: string, setIsSelfAccepting = true) {
    this.environment = environment
    this.url = url
    this.type = isDirectCSSRequest(url) ? 'css' : 'js'
    if (setIsSelfAccepting) {
      this.isSelfAccepting = false
    }
  }
}

export type ResolvedUrl = [
  url: string,
  resolvedId: string,
  meta: object | null | undefined,
]

export interface ResolvedModuleUrl {
  moduleUrl: string
  id: string
  rawId: string
  attributes: Record<string, string>
  meta?: object | null
}

type ResolveModuleUrl = (
  url: string,
  attributes?: Record<string, string>,
) => Promise<PartialResolvedId | null>

export class EnvironmentModuleGraph {
  environment: string

  urlToModuleMap: Map<string, EnvironmentModuleNode> = new Map()
  idToModuleMap: Map<string, EnvironmentModuleNode> = new Map()
  etagToModuleMap: Map<string, EnvironmentModuleNode> = new Map()
  // A file can correspond to multiple modules with queries, attributes, or
  // virtual peer contexts. Keep virtual paths too for exact module lookups.
  fileToModulesMap: Map<string, Set<EnvironmentModuleNode>> = new Map()
  private _hasFileAliases = false
  private _prunedModules?: WeakSet<EnvironmentModuleNode>

  /**
   * Unresolved URLs grouped by serialized request attributes.
   * @internal
   */
  private _unresolvedUrlToModuleMap: Map<
    string,
    Record<string, EnvironmentModuleNode | Promise<EnvironmentModuleNode>>
  > = new Map()

  /**
   * @internal
   */
  _resolveId: ResolveModuleUrl

  /** @internal */
  _hasResolveFailedErrorModules: Set<EnvironmentModuleNode> = new Set()

  constructor(
    environment: string,
    resolveId: ResolveModuleUrl,
    private importAttributes = false,
  ) {
    this.environment = environment
    this._resolveId = resolveId
  }

  async getModuleByUrl(
    rawModuleUrl: string,
  ): Promise<EnvironmentModuleNode | undefined> {
    // Quick path for a known URL, including one without an extension.
    rawModuleUrl = removeImportQuery(removeTimestampQuery(rawModuleUrl))
    const mod = this._getUnresolvedUrlToModule(rawModuleUrl)
    if (mod) {
      return mod
    }

    const { moduleUrl, id } = await this._resolveUrl(rawModuleUrl)
    return this.urlToModuleMap.get(moduleUrl) ?? this.getModuleById(id)
  }

  getModuleById(id: string): EnvironmentModuleNode | undefined {
    return this.idToModuleMap.get(removeTimestampQuery(id))
  }

  getModulesByFile(file: string): Set<EnvironmentModuleNode> | undefined {
    return this._getModulesByFile(file)
  }

  /** @internal */
  _getModulesByFileForHmr(
    file: string,
    timestamp: number,
  ): Set<EnvironmentModuleNode> | undefined {
    return this._getModulesByFile(file, timestamp)
  }

  private _getModulesByFile(
    file: string,
    hmrTimestamp?: number,
  ): Set<EnvironmentModuleNode> | undefined {
    const modules = this.fileToModulesMap.get(file)
    if (!modules || !this._prunedModules) return modules

    let active: Set<EnvironmentModuleNode> | undefined
    let invalidated: Set<EnvironmentModuleNode> | undefined
    for (const mod of modules) {
      if (mod.file === file || !this._hasOnlyPrunedImporters(mod)) continue
      ;(active ??= new Set(modules)).delete(mod)
      if (hmrTimestamp !== undefined) {
        // A re-imported facade must request edited descendants with a fresh URL.
        this.invalidateModule(
          mod,
          (invalidated ??= new Set()),
          hmrTimestamp,
          true,
        )
      }
    }
    return active ? (active.size ? active : undefined) : modules
  }

  private _hasOnlyPrunedImporters(mod: EnvironmentModuleNode): boolean {
    const prunedModules = this._prunedModules!
    // Follow only this alias's importers. A shared descendant can be reached
    // through both pruned and active import branches.
    const seen = new Set<EnvironmentModuleNode>()
    const pending = [mod]
    let foundPruned = false
    while (pending.length) {
      const importer = pending.pop()!
      if (seen.has(importer)) continue
      seen.add(importer)

      if (importer.importers.size) {
        for (const parent of importer.importers) pending.push(parent)
      } else {
        if (!prunedModules.has(importer)) return false
        foundPruned = true
      }
    }
    return foundPruned
  }

  /** @internal */
  _getFileUpdatePropagationFilter(
    file: string,
  ): ((mod: EnvironmentModuleNode) => boolean) | undefined {
    const prunedModules = this._prunedModules
    if (!prunedModules) return
    const modules = this.fileToModulesMap.get(file)
    if (!modules) return
    for (const mod of modules) {
      if (mod.file !== file) {
        return (mod) => mod.importers.size > 0 || !prunedModules.has(mod)
      }
    }
  }

  onFileChange(file: string): void {
    const mods = this.fileToModulesMap.get(file)
    if (mods) {
      const seen = new Set<EnvironmentModuleNode>()
      mods.forEach((mod) => this.invalidateModule(mod, seen))
    }
  }

  /** @internal */
  _invalidateFileAliases(file: string): void {
    const mods = this.fileToModulesMap.get(file)
    if (mods) {
      const seen = new Set<EnvironmentModuleNode>()
      for (const mod of mods) {
        if (mod.file !== file) this.invalidateModule(mod, seen)
      }
    }
  }

  onFileDelete(file: string): void {
    const mods = this.fileToModulesMap.get(file)
    if (mods) {
      mods.forEach((mod) => {
        mod.importedModules.forEach((importedMod) => {
          importedMod.importers.delete(mod)
        })
      })
    }
  }

  invalidateModule(
    mod: EnvironmentModuleNode,
    seen: Set<EnvironmentModuleNode> = new Set(),
    timestamp: number = monotonicDateNow(),
    isHmr: boolean = false,
    /** @internal */
    softInvalidate = false,
  ): void {
    const prevInvalidationState = mod.invalidationState

    // Handle soft invalidation before the `seen` check, as consecutive soft/hard invalidations can
    // cause the final soft invalidation state to be different.
    // If soft invalidated, save the previous `transformResult` so that we can reuse and transform the
    // import timestamps only in `transformRequest`. If there's no previous `transformResult`, hard invalidate it.
    if (softInvalidate) {
      mod.invalidationState ??= mod.transformResult ?? 'HARD_INVALIDATED'
    }
    // If hard invalidated, further soft invalidations have no effect until it's reset to `undefined`
    else {
      mod.invalidationState = 'HARD_INVALIDATED'
    }

    // Skip updating the module if it was already invalidated before and the invalidation state has not changed
    if (seen.has(mod) && prevInvalidationState === mod.invalidationState) {
      return
    }
    seen.add(mod)

    if (isHmr) {
      mod.lastHMRTimestamp = timestamp
      mod.lastHMRInvalidationReceived = false
    } else {
      // Save the timestamp for this invalidation, so we can avoid caching the result of possible already started
      // processing being done for this module
      mod.lastInvalidationTimestamp = timestamp
    }

    // Don't invalidate mod.info and mod.meta, as they are part of the processing pipeline
    // Invalidating the transform result is enough to ensure this module is re-processed next time it is requested
    const etag = mod.transformResult?.etag
    if (etag) this.etagToModuleMap.delete(etag)

    mod.transformResult = null

    mod.ssrModule = null
    mod.ssrError = null

    mod.importers.forEach((importer) => {
      if (!importer.acceptedHmrDeps.has(mod)) {
        // If the importer statically imports the current module, we can soft-invalidate the importer
        // to only update the import timestamps. If it's not statically imported, e.g. watched/glob file,
        // we can only soft invalidate if the current module was also soft-invalidated. A soft-invalidation
        // doesn't need to trigger a re-load and re-transform of the importer.
        // But we exclude direct CSS files as those cannot be soft invalidated.
        const shouldSoftInvalidateImporter =
          (importer.staticImportedUrls?.has(mod.url) || softInvalidate) &&
          importer.type === 'js'
        this.invalidateModule(
          importer,
          seen,
          timestamp,
          isHmr,
          shouldSoftInvalidateImporter,
        )
      }
    })

    this._hasResolveFailedErrorModules.delete(mod)
  }

  invalidateAll(): void {
    const timestamp = monotonicDateNow()
    const seen = new Set<EnvironmentModuleNode>()
    this.idToModuleMap.forEach((mod) => {
      this.invalidateModule(mod, seen, timestamp)
    })
  }

  /**
   * Update the module graph based on a module's updated imports information
   * If there are dependencies that no longer have any importers, they are
   * returned as a Set.
   *
   * @param staticImportedUrls Subset of `importedModules` where they're statically imported in code.
   *   This is only used for soft invalidations so `undefined` is fine but may cause more runtime processing.
   */
  async updateModuleInfo(
    mod: EnvironmentModuleNode,
    importedModules: Set<string | EnvironmentModuleNode>,
    importedBindings: Map<string, Set<string>> | null,
    acceptedModules: Set<string | EnvironmentModuleNode>,
    acceptedExports: Set<string> | null,
    isSelfAccepting: boolean,
    /** @internal */
    staticImportedUrls?: Set<string>,
  ): Promise<Set<EnvironmentModuleNode> | undefined> {
    this._prunedModules?.delete(mod)
    mod.isSelfAccepting = isSelfAccepting
    const prevImports = mod.importedModules
    let noLongerImported: Set<EnvironmentModuleNode> | undefined

    let resolvePromises = []
    let resolveResults: Array<EnvironmentModuleNode> = Array.from({
      length: importedModules.size,
    })
    let index = 0
    // update import graph
    for (const imported of importedModules) {
      const nextIndex = index++
      if (typeof imported === 'string') {
        resolvePromises.push(
          this.ensureEntryFromUrl(imported).then((dep) => {
            dep.importers.add(mod)
            resolveResults[nextIndex] = dep
          }),
        )
      } else {
        imported.importers.add(mod)
        resolveResults[nextIndex] = imported
      }
    }

    if (resolvePromises.length) {
      await Promise.all(resolvePromises)
    }

    const nextImports = new Set(resolveResults)
    mod.importedModules = nextImports

    // remove the importer from deps that were imported but no longer are.
    prevImports.forEach((dep) => {
      if (!mod.importedModules.has(dep)) {
        dep.importers.delete(mod)
        if (!dep.importers.size) {
          if (this._hasFileAliases) {
            ;(this._prunedModules ??= new WeakSet()).add(dep)
          }
          // dependency no longer imported
          ;(noLongerImported || (noLongerImported = new Set())).add(dep)
        }
      }
    })

    // update accepted hmr deps
    resolvePromises = []
    resolveResults = Array.from({ length: acceptedModules.size })
    index = 0
    for (const accepted of acceptedModules) {
      const nextIndex = index++
      if (typeof accepted === 'string') {
        resolvePromises.push(
          this.ensureEntryFromUrl(accepted).then((dep) => {
            resolveResults[nextIndex] = dep
          }),
        )
      } else {
        resolveResults[nextIndex] = accepted
      }
    }

    if (resolvePromises.length) {
      await Promise.all(resolvePromises)
    }

    mod.acceptedHmrDeps = new Set(resolveResults)
    mod.staticImportedUrls = staticImportedUrls

    // update accepted hmr exports
    mod.acceptedHmrExports = acceptedExports
    mod.importedBindings = importedBindings
    return noLongerImported
  }

  async ensureEntryFromUrl(
    rawUrl: string,
    setIsSelfAccepting = true,
  ): Promise<EnvironmentModuleNode> {
    return this._ensureEntryFromUrl(rawUrl, setIsSelfAccepting)
  }

  /**
   * @internal
   */
  async _ensureEntryFromUrl(
    rawUrl: string,
    setIsSelfAccepting = true,
    // Optimization, avoid resolving the same url twice if the caller already did it
    resolved?: PartialResolvedId,
  ): Promise<EnvironmentModuleNode> {
    // Quick path, if we already have a module for this rawUrl (even without extension)
    rawUrl = removeImportQuery(removeTimestampQuery(rawUrl))
    if (this.importAttributes && resolved) {
      return this._ensureEntryFromResolvedUrl(
        rawUrl,
        await this._resolveUrl(rawUrl, resolved),
        setIsSelfAccepting,
      )
    }
    const mod = this._getUnresolvedUrlToModule(rawUrl)
    if (mod) {
      return mod
    }
    const modPromise = (async () => {
      const entry = await this._resolveUrl(rawUrl, resolved)
      return this._ensureEntryFromResolvedUrl(rawUrl, entry, setIsSelfAccepting)
    })()

    // Also register the clean url to the module, so that we can short-circuit
    // resolving the same url twice
    this._setUnresolvedUrlToModule(rawUrl, modPromise)
    return modPromise
  }

  /** @internal */
  _ensureEntryFromResolvedUrl(
    rawModuleUrl: string,
    { moduleUrl, id, rawId, attributes, meta }: ResolvedModuleUrl,
    setIsSelfAccepting = true,
  ): EnvironmentModuleNode {
    let mod = this.idToModuleMap.get(id)
    if (!mod) {
      mod = new EnvironmentModuleNode(
        moduleUrl,
        this.environment,
        setIsSelfAccepting,
      )
      mod.id = id
      mod.rawId = rawId
      mod.attributes = attributes
      if (meta) mod.meta = meta
      this.idToModuleMap.set(id, mod)
      const file = (mod.file = cleanUrl(rawId))
      this._addFileModule(file, mod)
    }
    this.urlToModuleMap.set(moduleUrl, mod)
    this._setUnresolvedUrlToModule(rawModuleUrl, mod)
    return mod
  }

  // some deps, like a css file referenced via @import, don't have its own
  // url because they are inlined into the main css import. But they still
  // need to be represented in the module graph so that they can trigger
  // hmr in the importing css file.
  createFileOnlyEntry(file: string): EnvironmentModuleNode {
    file = normalizePath(file)
    const url = `${FS_PREFIX}${file}`
    const fileMappedModules = this.fileToModulesMap.get(file)
    if (fileMappedModules) {
      for (const m of fileMappedModules) {
        if ((m.url === url || m.rawId === file) && m.type === 'asset') {
          return m
        }
      }
    }

    const mod = new EnvironmentModuleNode(url, this.environment)
    mod.type = 'asset'
    mod.file = file
    this._addFileModule(file, mod)
    return mod
  }

  private _addFileModule(file: string, mod: EnvironmentModuleNode): void {
    this._indexFileModule(file, mod)
    const physicalFile = resolvePnpVirtualPath(file)
    if (physicalFile && physicalFile !== file) {
      this._hasFileAliases = true
      this._indexFileModule(physicalFile, mod)
    }
  }

  private _indexFileModule(file: string, mod: EnvironmentModuleNode): void {
    let modules = this.fileToModulesMap.get(file)
    if (!modules) {
      modules = new Set()
      this.fileToModulesMap.set(file, modules)
    }
    modules.add(mod)
  }

  // for incoming urls, it is important to:
  // 1. remove the HMR timestamp query (?t=xxxx) and the ?import query
  // 2. resolve its extension so that urls with or without extension all map to
  // the same module
  async resolveUrl(url: string): Promise<ResolvedUrl> {
    url = removeImportQuery(removeTimestampQuery(url))
    const mod = await this._getUnresolvedUrlToModule(url)
    if (mod?.id) {
      return [mod.url, mod.id, mod.meta]
    }
    const resolved = await this._resolveUrl(url)
    return [resolved.moduleUrl, resolved.id, resolved.meta]
  }

  updateModuleTransformResult(
    mod: EnvironmentModuleNode,
    result: TransformResult | null,
  ): void {
    if (this.environment === 'client') {
      const prevEtag = mod.transformResult?.etag
      if (prevEtag) this.etagToModuleMap.delete(prevEtag)
      if (result?.etag) this.etagToModuleMap.set(result.etag, mod)
    }

    mod.transformResult = result
  }

  getModuleByEtag(etag: string): EnvironmentModuleNode | undefined {
    return this.etagToModuleMap.get(etag)
  }

  /**
   * @internal
   */
  _getUnresolvedUrlToModule(
    moduleUrl: string,
  ): Promise<EnvironmentModuleNode> | EnvironmentModuleNode | undefined {
    const { unresolvedUrl, serializedAttributes } =
      this._getUnresolvedUrlKey(moduleUrl)
    return this._unresolvedUrlToModuleMap.get(unresolvedUrl)?.[
      serializedAttributes
    ]
  }

  /**
   * @internal
   */
  private _setUnresolvedUrlToModule(
    moduleUrl: string,
    module: EnvironmentModuleNode | Promise<EnvironmentModuleNode>,
  ): void {
    const { unresolvedUrl, serializedAttributes } =
      this._getUnresolvedUrlKey(moduleUrl)
    const variants = this._unresolvedUrlToModuleMap.get(unresolvedUrl) ?? {}
    variants[serializedAttributes] = module
    this._unresolvedUrlToModuleMap.set(unresolvedUrl, variants)
  }

  /**
   * @internal
   */
  async _resolveUrl(
    rawModuleUrl: string,
    alreadyResolved?: PartialResolvedId,
  ): Promise<ResolvedModuleUrl> {
    rawModuleUrl = removeImportQuery(rawModuleUrl)
    const { url: rawUrl, attributes: urlAttributes } = this.importAttributes
      ? parseModuleUrl(rawModuleUrl)
      : { url: rawModuleUrl, attributes: undefined }
    const resolved =
      alreadyResolved ?? (await this._resolveId(rawUrl, urlAttributes))
    const moduleRawId = resolved?.id || rawUrl
    // The attributes in a generated URL are already the effective attributes.
    const attributes = this.importAttributes
      ? (urlAttributes ?? resolved?.attributes ?? {})
      : {}
    const id = stringifyModuleId(moduleRawId, attributes)
    let url = rawUrl
    if (
      url !== moduleRawId &&
      !url.includes('\0') &&
      !url.startsWith(`virtual:`)
    ) {
      const ext = extname(cleanUrl(moduleRawId))
      if (ext) {
        const pathname = cleanUrl(url)
        if (!pathname.endsWith(ext)) {
          url = pathname + ext + url.slice(pathname.length)
        }
      }
    }
    return {
      moduleUrl: withModuleUrlAttributes(url, attributes),
      id,
      rawId: moduleRawId,
      attributes,
      meta: resolved?.meta,
    }
  }

  private _getUnresolvedUrlKey(moduleUrl: string) {
    const { url: unresolvedUrl, attributes } = this.importAttributes
      ? parseModuleUrl(moduleUrl)
      : { url: moduleUrl, attributes: undefined }
    return {
      unresolvedUrl,
      serializedAttributes: stringifyModuleId('', attributes),
    }
  }
}
