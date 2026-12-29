import { Buffer } from 'node:buffer'
import { randomBytes } from 'node:crypto'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import MagicString from 'magic-string'
import * as mrmime from 'mrmime'
import colors from 'picocolors'
import picomatch from 'picomatch'
import type {
  NormalizedOutputOptions,
  PluginContext,
  RenderedChunk,
} from 'rolldown'
import { makeIdFiltersToMatchWithQuery } from 'rolldown/filter'
import { stringifyModuleId } from 'rolldown/utils'
import {
  cleanUrl,
  joinUrlSegments,
  moduleUrlToBrowserUrl,
  splitFileAndPostfix,
} from '../../shared/utils'
import type { PartialEnvironment } from '../baseEnvironment'
import {
  createToImportMetaURLBasedRelativeRuntime,
  renderAssetOutputUrlInJS,
  toOutputFilePathInJS,
} from '../build'
import { encodeBuiltUrlPath, getRenderBuiltUrlPlugins } from '../builtUrl'
import type { ResolvedConfig } from '../config'
import { DEFAULT_ASSETS_INLINE_LIMIT, DEFAULT_ASSETS_RE } from '../constants'
import type { Environment } from '../environment'
import type { Plugin } from '../plugin'
import { checkPublicFile } from '../publicDir'
import { fileToModuleUrl } from '../server/moduleUrl'
import {
  encodeURIPath,
  getHash,
  injectQuery,
  isCSSRequest,
  normalizePath,
  rawRE,
  removeUrlQuery,
  urlRE,
} from '../utils'
import { isDirectRequest } from './css'
import { getImportMap, getImportMapFilename } from './html'

// referenceId is a 22-character base64url string but replaces - with $
export const assetUrlRE: RegExp =
  /__VITE_ASSET__([\w$]{22})(?:_([a-f\d]{24}))?__/g

const ASSET_IMPORT_MAP_KEY_PREFIX = '__vite_asset__/'
const assetHashPlaceholderRE = /!~\{[\w$]{1,17}\}~/

interface AssetImportMapEntry {
  referenceId: string
  key: string
  postfix: string
  used: boolean
}

// Emitted files with the same content share a reference id, so entries are
// keyed by the reference id and the postfix.
const assetImportMapEntries = new WeakMap<
  Environment,
  Map<string, AssetImportMapEntry>
>()

function canUseAssetImportMap(environment: Environment): boolean {
  const config = environment.config
  return !(
    config.command !== 'build' ||
    !config.build.chunkImportMap ||
    config.consumer !== 'client' ||
    config.isWorker ||
    !config.build.emitAssets ||
    config.experimental.renderBuiltUrl ||
    getRenderBuiltUrlPlugins(environment, 'asset').length > 0
  )
}

function canUseAssetImportMapInChunk(
  environment: Environment,
  format: string,
  chunkFileName: string,
): boolean {
  if (
    format !== 'es' ||
    !canUseAssetImportMap(environment) ||
    // Unhashed chunks have no import map. Legacy chunks run as SystemJS.
    !assetHashPlaceholderRE.test(chunkFileName) ||
    chunkFileName.includes('-legacy')
  ) {
    return false
  }
  return true
}

function getAssetImportMapEntry(
  environment: Environment,
  referenceId: string,
  postfix: string,
): AssetImportMapEntry | undefined {
  return assetImportMapEntries
    .get(environment)
    ?.get(`${referenceId}\0${postfix}`)
}

function setAssetImportMapEntry(
  environment: Environment,
  referenceId: string,
  originalFileName: string,
  postfix: string,
  used: boolean,
): AssetImportMapEntry {
  let entries = assetImportMapEntries.get(environment)
  if (!entries) {
    entries = new Map()
    assetImportMapEntries.set(environment, entries)
  }
  const entry: AssetImportMapEntry = {
    referenceId,
    key: `${ASSET_IMPORT_MAP_KEY_PREFIX}${originalFileName}${postfix}`,
    postfix,
    used,
  }
  entries.set(`${referenceId}\0${postfix}`, entry)
  return entry
}

/**
 * Return the `import.meta.resolve()` expression for an emitted asset referenced
 * from JavaScript, or `undefined` when the asset URL should stay literal.
 */
export function getAssetImportMapUrlExpression(
  context: PluginContext,
  referenceId: string,
  originalFileName: string,
  postfix: string,
  chunkFileName: string,
  format: string,
): string | undefined {
  const environment = context.environment
  if (!canUseAssetImportMapInChunk(environment, format, chunkFileName)) return
  const entry = setAssetImportMapEntry(
    environment,
    referenceId,
    originalFileName,
    postfix,
    true,
  )
  return `import.meta.resolve(${JSON.stringify(entry.key)})`
}

const encodedHashPlaceholderRE = /!~%7[bB](?:[\w$]|%24){1,17}%7[dD]~/g
export function unescapeHashPlaceholders(
  uri: string,
  shouldUnescape?: (placeholder: string) => boolean,
): string {
  return uri.replace(encodedHashPlaceholderRE, (encoded) => {
    const placeholder = decodeURIComponent(encoded)
    return !shouldUnescape || shouldUnescape(placeholder)
      ? placeholder
      : encoded
  })
}

interface FileUrlMetadata {
  asFileUrl: boolean
  postfix: string
}

const fileUrlMetadata = new WeakMap<Environment, Map<string, FileUrlMetadata>>()

const jsSourceMapRE = /\.[cm]?js\.map$/

export const noInlineRE: RegExp = /[?&]no-inline\b/
export const inlineRE: RegExp = /[?&]inline\b/

/**
 * The resolved form of an asset request during build.
 * - `string`: a URL usable as-is (an inlined `data:` URL, a
 *   `__VITE_PUBLIC_ASSET__` token, or a bundled-dev output URL).
 * - `reference`: an emitted file referenced by its `referenceId`, to be turned
 *   into `import.meta.ROLLDOWN_FILE_URL_<referenceId>` (JS) or a `__VITE_ASSET__`
 *   token (CSS/HTML). The `postfix` is the query/hash appended after the URL.
 */
type FileToBuiltUrlResult =
  | { type: 'string'; value: string }
  | { type: 'reference'; referenceId: string; postfix: string }

/**
 * How an asset URL should be embedded by the caller:
 * - `'string'`: plain text (CSS/HTML and other text consumers)
 * - `'js'`: a JavaScript expression (embedded in generated JS)
 */
type AssetUrlFormat = 'string' | 'js'

type CachedBuiltAsset = FileToBuiltUrlResult | Promise<FileToBuiltUrlResult>
type AssetCacheEntry = Record<
  'inline' | 'noInline',
  CachedBuiltAsset | undefined
> & {
  automatic?: CachedBuiltAsset
}

const assetCache = new WeakMap<Environment, Map<string, AssetCacheEntry>>()

/**
 * Emitted asset file names referenced from each chunk (keyed by preliminary
 * chunk name) via `import.meta.ROLLDOWN_FILE_URL_<referenceId>`.
 */
const importedAssetsFromFileUrl = new WeakMap<
  Environment,
  Map<string, Set<string>>
>()

/** a set of referenceId for entry CSS assets for each environment */
export const cssEntriesMap: WeakMap<
  Environment,
  Map<string, { referenceId: string; name: string }>
> = new WeakMap()

// add own dictionary entry by directly assigning mrmime
export function registerCustomMime(): void {
  // https://github.com/lukeed/mrmime/issues/3
  // instead of `image/vnd.microsoft.icon` which is registered on IANA Media Types DB
  // image/x-icon should be used instead for better compatibility (https://github.com/h5bp/html5-boilerplate/issues/219)
  mrmime.mimes.ico = 'image/x-icon'
  // https://mimesniff.spec.whatwg.org/#matching-an-image-type-pattern
  mrmime.mimes.cur = 'image/x-icon'
  // https://developer.mozilla.org/en-US/docs/Web/Media/Formats/Containers#flac
  mrmime.mimes.flac = 'audio/flac'
  // https://developer.mozilla.org/en-US/docs/Web/HTTP/Basics_of_HTTP/MIME_types/Common_types
  mrmime.mimes.eot = 'application/vnd.ms-fontobject'
}

export function renderAssetUrlInJS(
  pluginContext: PluginContext,
  chunk: RenderedChunk,
  opts: NormalizedOutputOptions,
  code: string,
): MagicString | undefined {
  const { environment } = pluginContext

  let match: RegExpExecArray | null
  let s: MagicString | undefined

  // Urls added with JS using e.g.
  // imgElement.src = "__VITE_ASSET__5aA0Ddc0__" are using quotes

  // Urls added in CSS that is imported in JS end up like
  // var inlined = ".inlined{color:green;background:url(__VITE_ASSET__5aA0Ddc0__)}\n";

  // In both cases, the wrapping should already be fine

  assetUrlRE.lastIndex = 0
  while ((match = assetUrlRE.exec(code))) {
    s ||= new MagicString(code)
    const [full, referenceId, urlId] = match
    const file = pluginContext.getFileName(referenceId)
    chunk.viteMetadata!.importedAssets.add(cleanUrl(file))
    const postfix = getAssetUrlPostfix(environment, urlId)
    const importMapEntry = canUseAssetImportMapInChunk(
      environment,
      opts.format,
      chunk.fileName,
    )
      ? getAssetImportMapEntry(environment, referenceId, postfix)
      : undefined
    if (importMapEntry) {
      importMapEntry.used = true
      s.update(
        match.index,
        match.index + full.length,
        `"+import.meta.resolve(${JSON.stringify(importMapEntry.key)})+"`,
      )
      continue
    }
    const replacement = renderAssetOutputUrlInJS(
      pluginContext,
      file,
      postfix,
      'asset',
      chunk.fileName,
      opts.format,
    )
    const replacementString =
      typeof replacement === 'string'
        ? JSON.stringify(replacement).slice(1, -1)
        : `"+${replacement.runtime}+"`
    s.update(match.index, match.index + full.length, replacementString)
  }

  // Replace __VITE_PUBLIC_ASSET__5aA0Ddc0__ with absolute paths

  const publicAssetUrlMap = publicAssetUrlCache.get(
    environment.getTopLevelConfig(),
  )!
  publicAssetUrlRE.lastIndex = 0
  while ((match = publicAssetUrlRE.exec(code))) {
    s ||= new MagicString(code)
    const [full, hash] = match
    const publicUrl = publicAssetUrlMap.get(hash)!.slice(1)
    const { file, postfix } = splitFileAndPostfix(publicUrl)
    const replacement = renderAssetOutputUrlInJS(
      pluginContext,
      file,
      postfix,
      'public',
      chunk.fileName,
      opts.format,
    )
    const replacementString =
      typeof replacement === 'string'
        ? JSON.stringify(replacement).slice(1, -1)
        : `"+${replacement.runtime}+"`
    s.update(match.index, match.index + full.length, replacementString)
  }

  return s
}

/**
 * Also supports loading plain strings with import text from './foo.txt?raw'
 */
export function assetPlugin(config: ResolvedConfig): Plugin {
  registerCustomMime()

  return {
    name: 'vite:asset',

    perEnvironmentStartEndDuringDev: true,

    buildStart() {
      assetCache.set(this.environment, new Map())
      cssEntriesMap.set(this.environment, new Map())
      assetImportMapEntries.delete(this.environment)
    },

    resolveId: {
      filter: {
        id: [
          urlRE,
          DEFAULT_ASSETS_RE,
          ...makeIdFiltersToMatchWithQuery(config.rawAssetsInclude).map((v) =>
            typeof v === 'string' ? picomatch.makeRe(v, { dot: true }) : v,
          ),
        ],
      },
      handler(id, _importer, { attributes }) {
        if (attributes.type !== undefined) return
        if (!config.assetsInclude(cleanUrl(id)) && !urlRE.test(id)) {
          return
        }
        // imports to absolute urls pointing to files in /public
        // will fail to resolve in the main resolver. handle them here.
        const publicFile = checkPublicFile(id, config)
        if (publicFile) {
          return id
        }
      },
    },

    load: {
      filter: {
        id: {
          include: [
            rawRE,
            urlRE,
            DEFAULT_ASSETS_RE,
            ...makeIdFiltersToMatchWithQuery(config.rawAssetsInclude),
          ],
          // Rollup convention, this id should be handled by the
          // plugin that marked it with \0
          exclude: /^\0/,
        },
      },
      async handler(id, { rawId, attributes }) {
        if (attributes.type !== undefined) return
        // raw requests, read from disk
        if (rawRE.test(rawId)) {
          const file = checkPublicFile(rawId, config) || cleanUrl(rawId)
          this.addWatchFile(file)
          // raw query, read file and return as string
          return {
            code: `export default ${JSON.stringify(
              await fsp.readFile(file, 'utf-8'),
            )}`,
            map: { mappings: '' },
            moduleType: 'js', // NOTE: needs to be set to avoid double `export default` in `?raw&.txt`s
          }
        }

        if (!urlRE.test(rawId) && !config.assetsInclude(cleanUrl(rawId))) {
          return
        }

        const assetId = removeUrlQuery(rawId)
        const assetModuleId =
          assetId === rawId ? id : stringifyModuleId(assetId, attributes)
        const file = checkPublicFile(assetId, config) || cleanUrl(assetId)
        this.addWatchFile(file)
        let resolved: FileToBuiltUrlResult
        if (!this.environment.config.isBundled) {
          resolved = {
            type: 'string',
            value: await fileToDevUrl(this.environment, assetId),
          }
        } else {
          resolved = await resolveBuiltAsset(this, assetId, { moduleId: id })
        }

        // Inherit HMR timestamp if this asset was invalidated
        if (
          resolved.type === 'string' &&
          !resolved.value.startsWith('data:') &&
          this.environment.mode === 'dev'
        ) {
          const mod = this.environment.moduleGraph.getModuleById(assetModuleId)
          if (mod && mod.lastHMRTimestamp > 0) {
            resolved = {
              type: 'string',
              value: injectQuery(resolved.value, `t=${mod.lastHMRTimestamp}`),
            }
          }
        }

        return {
          code: `export default ${formatBuiltAsset(
            resolved,
            'js',
            addFileUrlMetadataForAsset(this.environment, resolved, 'js'),
          )}`,
          // Force rollup to keep this module from being shared between other entry points if it's an entrypoint.
          // If the resulting chunk is empty, it will be removed in generateBundle.
          moduleSideEffects:
            config.command === 'build' &&
            this.getModuleInfo(assetModuleId)?.isEntry
              ? 'no-treeshake'
              : false,
          meta: config.command === 'build' ? { 'vite:asset': true } : undefined,
          moduleType: 'js', // NOTE: needs to be set to avoid double `export default` in `.txt`s
        }
      },
    },

    ...(config.command === 'build'
      ? {
          resolveFileUrl({ fileName, chunkId, format, urlId, referenceId }) {
            const { environment } = this

            const metadata = urlId
              ? fileUrlMetadata.get(environment)?.get(urlId)
              : undefined
            if (canUseAssetImportMapInChunk(environment, format, chunkId)) {
              const importMapEntry = getAssetImportMapEntry(
                environment,
                referenceId,
                metadata?.postfix ?? '',
              )
              if (importMapEntry) {
                importMapEntry.used = true
                return `import.meta.resolve(${JSON.stringify(importMapEntry.key)})`
              }
            }

            let importedByChunk = importedAssetsFromFileUrl.get(environment)
            if (!importedByChunk) {
              importedByChunk = new Map()
              importedAssetsFromFileUrl.set(environment, importedByChunk)
            }
            let files = importedByChunk.get(chunkId)
            if (!files) {
              files = new Set()
              importedByChunk.set(chunkId, files)
            }
            files.add(cleanUrl(fileName))

            if (metadata?.asFileUrl) {
              return createToImportMetaURLBasedRelativeRuntime(
                format,
                environment.config.isWorker,
              )(fileName, chunkId).runtime
            }
            const replacement = renderAssetOutputUrlInJS(
              this,
              fileName,
              metadata?.postfix ?? '',
              'asset',
              chunkId,
              format,
            )
            return typeof replacement === 'string'
              ? JSON.stringify(
                  unescapeHashPlaceholders(
                    replacement,
                    (placeholder) =>
                      fileName.includes(placeholder) ||
                      chunkId.includes(placeholder),
                  ),
                )
              : replacement.runtime
          },

          renderChunk(code, chunk, opts) {
            const importedFromFileUrl = importedAssetsFromFileUrl
              .get(this.environment)
              ?.get(chunk.fileName)
            if (importedFromFileUrl) {
              for (const file of importedFromFileUrl) {
                chunk.viteMetadata!.importedAssets.add(file)
              }
            }

            const s = renderAssetUrlInJS(this, chunk, opts, code)

            if (s) {
              return {
                code: s.toString(),
                map: this.environment.config.build.sourcemap
                  ? s.generateMap({ hires: 'boundary' })
                  : null,
              }
            } else {
              return null
            }
          },
        }
      : {}),

    generateBundle(_, bundle) {
      // Remove empty entry point file
      let importedFiles: Set<string> | undefined
      for (const file in bundle) {
        const chunk = bundle[file]
        if (
          chunk.type === 'chunk' &&
          chunk.isEntry &&
          chunk.moduleIds.length === 1 &&
          config.assetsInclude(chunk.moduleIds[0]) &&
          this.getModuleInfo(chunk.moduleIds[0])?.meta['vite:asset']
        ) {
          if (!importedFiles) {
            importedFiles = new Set()
            for (const file in bundle) {
              const chunk = bundle[file]
              if (chunk.type === 'chunk') {
                for (const importedFile of chunk.imports) {
                  importedFiles.add(importedFile)
                }
                for (const importedFile of chunk.dynamicImports) {
                  importedFiles.add(importedFile)
                }
              }
            }
          }
          if (!importedFiles.has(file)) {
            delete bundle[file]
          }
        }
      }

      // do not emit assets for SSR build
      if (
        config.command === 'build' &&
        !this.environment.config.build.emitAssets
      ) {
        const chunkImportMapEnabled =
          this.environment.config.build.chunkImportMap
        for (const file in bundle) {
          if (
            bundle[file].type === 'asset' &&
            !file.endsWith('ssr-manifest.json') &&
            !jsSourceMapRE.test(file) &&
            !(
              chunkImportMapEnabled &&
              file === getImportMapFilename(this.environment.config)
            )
          ) {
            delete bundle[file]
          }
        }
      }

      const usedEntries = [
        ...(assetImportMapEntries.get(this.environment) ?? []),
      ].filter(([, entry]) => entry.used)
      if (usedEntries.length) {
        const importMap = getImportMap(bundle, this.environment.config)
        const { base } = this.environment.config
        const assetImports = usedEntries.map(([, entry]) => [
          entry.key,
          base +
            encodeBuiltUrlPath(this.getFileName(entry.referenceId)) +
            entry.postfix,
        ])
        if (importMap) {
          for (const [key, value] of assetImports) {
            importMap.addAlias(key, value)
          }
          importMap.asset.source = JSON.stringify(importMap.content)
        } else {
          // Rolldown emits no import map for some outputs (e.g. when
          // `chunkImportMap.include` matches no chunk). Emit one for the assets.
          this.emitFile({
            type: 'asset',
            fileName: getImportMapFilename(this.environment.config),
            source: JSON.stringify({
              imports: Object.fromEntries(assetImports),
            }),
          })
        }
      }
    },

    watchChange(id) {
      assetCache.get(this.environment)?.delete(normalizePath(id))
    },
  }
}

export async function fileToUrl(
  pluginContext: PluginContext,
  id: string,
  format: AssetUrlFormat,
  asFileUrl = false,
): Promise<string> {
  const { environment } = pluginContext
  if (!environment.config.isBundled) {
    const value = await fileToDevUrl(environment, id, asFileUrl)
    return formatBuiltAsset({ type: 'string', value }, format)
  } else {
    return fileToBuiltUrl(
      pluginContext,
      id,
      format,
      false,
      undefined,
      asFileUrl,
    )
  }
}

export async function fileToDevUrl(
  environment: Environment,
  id: string,
  asFileUrl = false,
): Promise<string> {
  const config = environment.getTopLevelConfig()
  const publicFile = checkPublicFile(id, config)

  // If has inline query, unconditionally inline the asset
  if (inlineRE.test(id)) {
    const file = publicFile || cleanUrl(id)
    const content = await fsp.readFile(file)
    return assetToDataURL(environment, file, content)
  }

  // If is svg and it's inlined in build, also inline it in dev to match
  // the behaviour in build due to quote handling differences.
  const cleanedId = cleanUrl(id)
  if (cleanedId.endsWith('.svg')) {
    const file = publicFile || cleanedId
    const content = await fsp.readFile(file)
    if (
      !noInlineRE.test(id) &&
      shouldInlineByDefault(environment, file, id, content)
    ) {
      return assetToDataURL(environment, file, content)
    }
  }

  if (asFileUrl) {
    return pathToFileURL(cleanedId).href
  }

  if (
    !publicFile &&
    environment.mode === 'dev' &&
    // `fileToUrl` may be called for modules that are not checked by the `server.fs` check for `server.fs.strict: true`
    // for example, `/@fs/<absolute-path>?worker&import`
    config.server.fs.strict === 'extended'
  ) {
    // Asset URLs are fetched by the browser even when emitted by SSR.
    const { safeModulePaths } = config.environments.client
    const requestId = id.split('#', 1)[0]
    safeModulePaths.addId(requestId)
    if (isCSSRequest(requestId) && !isDirectRequest(requestId)) {
      // The transform middleware adds this query to stylesheet requests.
      safeModulePaths.addId(injectQuery(requestId, 'direct'))
    }
  }

  const moduleUrl = publicFile ? id : fileToModuleUrl(id, config.root)
  const base = joinUrlSegments(config.server.origin ?? '', config.decodedBase)
  return moduleUrlToBrowserUrl(moduleUrl, base)
}

export function getPublicAssetFilename(
  hash: string,
  config: ResolvedConfig,
): string | undefined {
  return publicAssetUrlCache.get(config)?.get(hash)
}

// inner map: hash -> url
export const publicAssetUrlCache: WeakMap<
  ResolvedConfig,
  Map<string, string>
> = new WeakMap()

export const publicAssetUrlRE: RegExp = /__VITE_PUBLIC_ASSET__([a-z\d]{8})__/g

export function publicFileToBuiltUrl(
  url: string,
  config: ResolvedConfig,
): string {
  if (config.command !== 'build') {
    // We don't need relative base or renderBuiltUrl support during dev
    const base = joinUrlSegments(config.server.origin ?? '', config.decodedBase)
    return joinUrlSegments(base, url)
  }
  const hash = getHash(url)
  let cache = publicAssetUrlCache.get(config)
  if (!cache) {
    cache = new Map<string, string>()
    publicAssetUrlCache.set(config, cache)
  }
  if (!cache.get(hash)) {
    cache.set(hash, url)
  }
  return `__VITE_PUBLIC_ASSET__${hash}__`
}

const GIT_LFS_PREFIX = Buffer.from('version https://git-lfs.github.com')
function isGitLfsPlaceholder(content: Buffer): boolean {
  if (content.length < GIT_LFS_PREFIX.length) return false
  // Check whether the content begins with the characteristic string of Git LFS placeholders
  return GIT_LFS_PREFIX.compare(content, 0, GIT_LFS_PREFIX.length) === 0
}

/**
 * Register an asset to be emitted as part of the bundle (if necessary) and
 * return its resolved URL in the requested `format`.
 */
async function fileToBuiltUrl(
  pluginContext: PluginContext,
  id: string,
  format: AssetUrlFormat,
  skipPublicCheck = false,
  forceInline?: boolean,
  asFileUrl = false,
): Promise<string> {
  const resolved = await resolveBuiltAsset(pluginContext, id, {
    skipPublicCheck,
    forceInline,
  })
  const urlId = addFileUrlMetadataForAsset(
    pluginContext.environment,
    resolved,
    format,
    asFileUrl,
  )
  return formatBuiltAsset(resolved, format, urlId)
}

function addFileUrlMetadataForAsset(
  environment: Environment,
  resolved: FileToBuiltUrlResult,
  format: AssetUrlFormat,
  useFileUrl = false,
): string | undefined {
  if (resolved.type !== 'reference') return

  const asFileUrl = format === 'js' && useFileUrl
  const { postfix } = resolved
  if (!asFileUrl && !postfix) return

  return addFileUrlMetadata(environment, { asFileUrl, postfix })
}

function addFileUrlMetadata(
  environment: Environment,
  metadata: FileUrlMetadata,
): string {
  let metadataMap = fileUrlMetadata.get(environment)
  if (!metadataMap) {
    metadataMap = new Map()
    fileUrlMetadata.set(environment, metadataMap)
  }

  let urlId: string
  do {
    urlId = randomBytes(12).toString('hex')
  } while (metadataMap.has(urlId))
  metadataMap.set(urlId, metadata)
  return urlId
}

export function getAssetUrlPostfix(
  environment: Environment,
  urlId: string | undefined,
): string {
  return urlId
    ? (fileUrlMetadata.get(environment)?.get(urlId)?.postfix ?? '')
    : ''
}

/** Format a resolved asset as either a JS expression or a plain-text string. */
function formatBuiltAsset(
  resolved: FileToBuiltUrlResult,
  format: AssetUrlFormat,
  urlId?: string,
): string {
  if (resolved.type === 'reference') {
    if (format === 'js') {
      const base = urlId
        ? `import.meta.ROLLDOWN_FILE_URL_${resolved.referenceId}_${urlId}`
        : `import.meta.ROLLDOWN_FILE_URL_${resolved.referenceId}`
      return base
    }
    return `__VITE_ASSET__${resolved.referenceId}${urlId ? `_${urlId}` : ''}__`
  }
  return format === 'js'
    ? JSON.stringify(encodeURIPath(resolved.value))
    : resolved.value
}

/**
 * Register an asset to be emitted (if necessary) and return the structured result,
 * cached per ID and inlining outcome so equivalent requests share the result.
 */
async function resolveBuiltAsset(
  pluginContext: PluginContext,
  id: string,
  {
    skipPublicCheck = false,
    forceInline,
    moduleId,
  }: {
    skipPublicCheck?: boolean
    forceInline?: boolean
    moduleId?: string
  },
): Promise<FileToBuiltUrlResult> {
  const environment = pluginContext.environment
  const topLevelConfig = environment.getTopLevelConfig()
  if (!skipPublicCheck) {
    const publicFile = checkPublicFile(id, topLevelConfig)
    if (publicFile) {
      if (inlineRE.test(id)) {
        // If inline via query, re-assign the id so it can be read by the fs and inlined
        id = publicFile
      } else {
        return {
          type: 'string',
          value: publicFileToBuiltUrl(id, topLevelConfig),
        }
      }
    }
  }

  const inline =
    getAssetInlineOverride(pluginContext, id, moduleId) ?? forceInline
  const cache = assetCache.get(environment)!
  let results = cache.get(id)
  if (!results) {
    results = { inline: undefined, noInline: undefined }
    cache.set(id, results)
  }
  if (inline !== undefined) {
    return resolveCachedBuiltAsset(pluginContext, id, results, inline)
  }

  const automatic = results.automatic
  if (automatic) {
    return automatic
  }
  const file = cleanUrl(id)
  const pending = fsp
    .readFile(file)
    .then((content) =>
      resolveCachedBuiltAsset(
        pluginContext,
        id,
        results,
        shouldInlineByDefault(environment, file, id, content),
        content,
      ),
    )
  results.automatic = pending
  try {
    const result = await pending
    results.automatic = result
    return result
  } catch (error) {
    results.automatic = undefined
    throw error
  }
}

function resolveCachedBuiltAsset(
  pluginContext: PluginContext,
  id: string,
  results: AssetCacheEntry,
  inline: boolean,
  content?: Buffer,
): CachedBuiltAsset {
  const cacheKey = inline ? 'inline' : 'noInline'
  return (results[cacheKey] ??= resolveUncachedBuiltAsset(
    pluginContext,
    id,
    inline,
    content,
  ).then(
    (result) => {
      results[cacheKey] = result
      return result
    },
    (error) => {
      results[cacheKey] = undefined
      throw error
    },
  ))
}

async function resolveUncachedBuiltAsset(
  pluginContext: PluginContext,
  id: string,
  inline: boolean,
  content?: Buffer,
): Promise<FileToBuiltUrlResult> {
  const { environment } = pluginContext
  let { file, postfix } = splitFileAndPostfix(id)
  content ??= await fsp.readFile(file)

  let result: FileToBuiltUrlResult
  if (inline) {
    result = {
      type: 'string',
      value: assetToDataURL(environment, file, content),
    }
  } else {
    // emit as asset
    const originalFileName = normalizePath(
      path.relative(environment.config.root, file),
    )
    const referenceId = pluginContext.emitFile({
      type: 'asset',
      // Ignore directory structure for asset file names
      name: path.basename(file),
      originalFileName,
      source: content,
    })

    if (noInlineRE.test(postfix)) {
      postfix = postfix.replace(noInlineRE, '').replace(/^&/, '?')
    }

    if (canUseAssetImportMap(environment)) {
      setAssetImportMapEntry(
        environment,
        referenceId,
        originalFileName,
        postfix,
        false,
      )
    }

    if (
      environment.config.command === 'serve' &&
      environment.config.isBundled
    ) {
      const outputFilename = pluginContext.getFileName(referenceId)
      result = {
        type: 'string',
        value: toOutputFilePathInJSForBundledDev(
          environment,
          outputFilename + postfix,
        ),
      }
    } else {
      result = { type: 'reference', referenceId, postfix }
    }
  }

  return result
}

export function toOutputFilePathInJSForBundledDev(
  environment: PartialEnvironment,
  filename: string,
): string {
  const outputUrl = toOutputFilePathInJS(
    environment,
    filename,
    'asset',
    // in bundled dev, the chunks are always emitted to `assets` directory
    'assets/dummy.js',
    'js',
    // relative base is not supported in bundled dev
    () => {
      throw new Error('unreachable')
    },
  )
  // renderBuiltUrl is not supported in bundled dev
  if (typeof outputUrl === 'object') throw new Error('unreachable')
  return joinUrlSegments(
    environment.getTopLevelConfig().server.origin ?? '',
    outputUrl,
  )
}

export async function urlToBuiltUrl(
  pluginContext: PluginContext,
  url: string,
  importer: string,
  forceInline?: boolean,
): Promise<string> {
  const topLevelConfig = pluginContext.environment.getTopLevelConfig()
  if (checkPublicFile(url, topLevelConfig)) {
    return publicFileToBuiltUrl(url, topLevelConfig)
  }
  const file = normalizePath(
    url[0] === '/'
      ? path.join(topLevelConfig.root, url)
      : path.join(path.dirname(importer), url),
  )
  return fileToBuiltUrl(
    pluginContext,
    file,
    'string',
    // skip public check since we just did it above
    true,
    forceInline,
  )
}

function getAssetInlineOverride(
  pluginContext: PluginContext,
  id: string,
  moduleId = id,
): boolean | undefined {
  if (noInlineRE.test(id)) return false
  if (inlineRE.test(id) || pluginContext.environment.config.build.lib)
    return true
  return pluginContext.getModuleInfo(moduleId)?.isEntry ? false : undefined
}

function shouldInlineByDefault(
  environment: Environment,
  file: string,
  id: string,
  content: Buffer,
): boolean {
  if (file.endsWith('.html')) return false
  // Don't inline SVG with fragments, as they are meant to be reused
  if (file.endsWith('.svg') && id.includes('#')) return false
  let limit: number
  const { assetsInlineLimit } = environment.config.build
  if (typeof assetsInlineLimit === 'function') {
    const userShouldInline = assetsInlineLimit(file, content)
    if (userShouldInline != null) return userShouldInline
    limit = DEFAULT_ASSETS_INLINE_LIMIT
  } else {
    limit = Number(assetsInlineLimit)
  }
  return content.length < limit && !isGitLfsPlaceholder(content)
}

function assetToDataURL(
  environment: Environment,
  file: string,
  content: Buffer,
) {
  if (environment.config.build.lib && isGitLfsPlaceholder(content)) {
    environment.logger.warn(
      colors.yellow(`Inlined file ${file} was not downloaded via Git LFS`),
    )
  }

  if (file.endsWith('.svg')) {
    return svgToDataURL(content)
  } else {
    const mimeType = mrmime.lookup(file) ?? 'application/octet-stream'
    // base64 inlined as a string
    return `data:${mimeType};base64,${content.toString('base64')}`
  }
}

const nestedQuotesRE = /"[^"']*'[^"]*"|'[^'"]*"[^']*'/

// Inspired by https://github.com/iconify/iconify/blob/main/packages/utils/src/svg/url.ts
function svgToDataURL(content: Buffer): string {
  const stringContent = content.toString()
  // If the SVG contains some text or HTML, any transformation is unsafe, and given that double quotes would then
  // need to be escaped, the gain to use a data URI would be ridiculous if not negative
  if (
    stringContent.includes('<text') ||
    stringContent.includes('<foreignObject') ||
    nestedQuotesRE.test(stringContent)
  ) {
    return `data:image/svg+xml;base64,${content.toString('base64')}`
  } else {
    return (
      'data:image/svg+xml,' +
      stringContent
        .trim()
        .replaceAll(/>\s+</g, '><')
        .replaceAll('"', "'")
        .replaceAll('%', '%25')
        .replaceAll('#', '%23')
        .replaceAll('<', '%3c')
        .replaceAll('>', '%3e')
        // Spaces are not valid in srcset it has some use cases
        // it can make the uncompressed URI slightly higher than base64, but will compress way better
        // https://github.com/vitejs/vite/pull/14643#issuecomment-1766288673
        .replaceAll(/\s+/g, '%20')
    )
  }
}
