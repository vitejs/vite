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
import {
  cleanUrl,
  joinUrlSegments,
  moduleUrlToBrowserUrl,
  splitFileAndPostfix,
} from '../../shared/utils'
import type { PartialEnvironment } from '../baseEnvironment'
import {
  createToImportMetaURLBasedRelativeRuntime,
  toOutputFilePathInJS,
} from '../build'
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
import { getImportMapFilename } from './html'

// referenceId is a 22-character base64url string but replaces - with $
export const assetUrlRE: RegExp =
  /__VITE_ASSET__([\w$]{22})(?:_([a-f\d]{24}))?__/g

const encodedHashPlaceholderRE = /!~%7B([\w$]{1,17})%7D~/g
function unescapeHashPlaceholders(uri: string): string {
  return uri.replace(encodedHashPlaceholderRE, '!~{$1}~')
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

const assetCache = new WeakMap<Environment, Map<string, FileToBuiltUrlResult>>()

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
  const toRelativeRuntime = createToImportMetaURLBasedRelativeRuntime(
    opts.format,
    environment.config.isWorker,
  )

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
    const replacement = toOutputFilePathInJS(
      environment,
      file + getAssetUrlPostfix(environment, urlId),
      'asset',
      chunk.fileName,
      'js',
      toRelativeRuntime,
    )
    const replacementString =
      typeof replacement === 'string'
        ? JSON.stringify(encodeURIPath(replacement)).slice(1, -1)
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
    const replacement = toOutputFilePathInJS(
      environment,
      publicUrl,
      'public',
      chunk.fileName,
      'js',
      toRelativeRuntime,
    )
    const replacementString =
      typeof replacement === 'string'
        ? JSON.stringify(encodeURIPath(replacement)).slice(1, -1)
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
      handler(id) {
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
      async handler(id) {
        // raw requests, read from disk
        if (rawRE.test(id)) {
          const file = checkPublicFile(id, config) || cleanUrl(id)
          this.addWatchFile(file)
          // Read as Buffer and JSON-encode the bytes directly to avoid
          // holding both the decoded UTF-8 string and the JSON-stringified
          // copy in memory at the same time. This roughly halves peak heap
          // usage for large `?raw` imports (see #22132).
          const buffer = await fsp.readFile(file)
          return {
            code: 'export default ' + jsonStringifyBuffer(buffer),
            map: { mappings: '' },
            moduleType: 'js', // NOTE: needs to be set to avoid double `export default` in `?raw&.txt`s
          }
        }

        if (!urlRE.test(id) && !config.assetsInclude(cleanUrl(id))) {
          return
        }

        id = removeUrlQuery(id)

        const file = checkPublicFile(id, config) || cleanUrl(id)
        this.addWatchFile(file)

        let resolved: FileToBuiltUrlResult
        if (!this.environment.config.isBundled) {
          resolved = {
            type: 'string',
            value: await fileToDevUrl(this.environment, id),
          }
        } else {
          resolved = await resolveBuiltAsset(this, id)
        }

        // Inherit HMR timestamp if this asset was invalidated
        if (
          resolved.type === 'string' &&
          !resolved.value.startsWith('data:') &&
          this.environment.mode === 'dev'
        ) {
          const mod = this.environment.moduleGraph.getModuleById(id)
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
            config.command === 'build' && this.getModuleInfo(id)?.isEntry
              ? 'no-treeshake'
              : false,
          meta: config.command === 'build' ? { 'vite:asset': true } : undefined,
          moduleType: 'js', // NOTE: needs to be set to avoid double `export default` in `.txt`s
        }
      },
    },

    ...(config.command === 'build'
      ? {
          resolveFileUrl({ fileName, chunkId, format, urlId }) {
            const { environment } = this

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

            const toRelativeRuntime = createToImportMetaURLBasedRelativeRuntime(
              format,
              environment.config.isWorker,
            )
            const metadata = urlId
              ? fileUrlMetadata.get(environment)?.get(urlId)
              : undefined
            if (metadata?.asFileUrl) {
              return toRelativeRuntime(fileName, chunkId).runtime
            }
            const replacement = toOutputFilePathInJS(
              environment,
              fileName + (metadata?.postfix ?? ''),
              'asset',
              chunkId,
              'js',
              toRelativeRuntime,
            )
            return typeof replacement === 'string'
              ? JSON.stringify(
                  unescapeHashPlaceholders(encodeURIPath(replacement)),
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
    if (shouldInline(environment, file, id, content, undefined, undefined)) {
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

// Per-byte JSON escape sequences (as Buffers) for the bytes that must be
// escaped inside a JSON string. Indexed lookup keeps the encode hot loop
// branch-light and entirely off-heap until the final UTF-8 decode.
const jsonEscapeBytes: (Buffer | undefined)[] = (() => {
  const table = new Array<Buffer | undefined>(0x80)
  for (let i = 0; i < 0x20; i++) {
    table[i] = Buffer.from('\\u' + i.toString(16).padStart(4, '0'))
  }
  table[0x08] = Buffer.from('\\b')
  table[0x09] = Buffer.from('\\t')
  table[0x0a] = Buffer.from('\\n')
  table[0x0c] = Buffer.from('\\f')
  table[0x0d] = Buffer.from('\\r')
  table[0x22] = Buffer.from('\\"') // "
  table[0x5c] = Buffer.from('\\\\') // backslash
  return table
})()

/**
 * JSON-encode the contents of a Buffer (interpreted as UTF-8) into a JSON
 * string literal. Functionally equivalent to
 * `JSON.stringify(buffer.toString('utf-8'))` but avoids materializing the
 * decoded UTF-8 source string in addition to the JSON-encoded result, which
 * meaningfully reduces peak heap usage when embedding large `?raw` files.
 *
 * Splits only happen on single-byte ASCII characters (control bytes, `"` or
 * `\\`), so UTF-8 multi-byte sequences are never split across copy ranges.
 */
export function jsonStringifyBuffer(buffer: Buffer): string {
  const len = buffer.length
  // First pass: compute the encoded length so we can write into a single
  // pre-sized Buffer without intermediate JS-string allocations.
  let encodedLen = 2 // surrounding quotes
  for (let i = 0; i < len; i++) {
    const byte = buffer[i]
    if (byte >= 0x20 && byte !== 0x22 && byte !== 0x5c) {
      encodedLen++
      continue
    }
    const escape = jsonEscapeBytes[byte]
    encodedLen += escape !== undefined ? escape.length : 1
  }
  if (encodedLen === len + 2) {
    // Fast path: nothing requires escaping.
    return '"' + buffer.toString('utf-8') + '"'
  }
  const out = Buffer.allocUnsafe(encodedLen)
  let outPos = 0
  out[outPos++] = 0x22 // "
  let safeStart = 0
  for (let i = 0; i < len; i++) {
    const byte = buffer[i]
    if (byte >= 0x20 && byte !== 0x22 && byte !== 0x5c) continue
    const escape = jsonEscapeBytes[byte]
    if (escape === undefined) continue
    if (i > safeStart) {
      outPos += buffer.copy(out, outPos, safeStart, i)
    }
    outPos += escape.copy(out, outPos)
    safeStart = i + 1
  }
  if (safeStart < len) {
    outPos += buffer.copy(out, outPos, safeStart, len)
  }
  out[outPos++] = 0x22 // "
  return out.toString('utf-8')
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
  const resolved = await resolveBuiltAsset(
    pluginContext,
    id,
    skipPublicCheck,
    forceInline,
  )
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
 * cached per id so the emitted file is shared.
 */
async function resolveBuiltAsset(
  pluginContext: PluginContext,
  id: string,
  skipPublicCheck = false,
  forceInline?: boolean,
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

  const cache = assetCache.get(environment)!
  const cached = cache.get(id)
  if (cached) {
    return cached
  }

  let { file, postfix } = splitFileAndPostfix(id)
  const content = await fsp.readFile(file)

  let result: FileToBuiltUrlResult
  if (
    shouldInline(environment, file, id, content, pluginContext, forceInline)
  ) {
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

  cache.set(id, result)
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

function shouldInline(
  environment: Environment,
  file: string,
  id: string,
  content: Buffer,
  /** Should be passed only in build */
  buildPluginContext: PluginContext | undefined,
  forceInline: boolean | undefined,
): boolean {
  if (noInlineRE.test(id)) return false
  if (inlineRE.test(id)) return true
  // Do build only checks if passed the plugin context during build
  if (buildPluginContext) {
    if (environment.config.build.lib) return true
    if (buildPluginContext.getModuleInfo(id)?.isEntry) return false
  }
  if (forceInline !== undefined) return forceInline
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
