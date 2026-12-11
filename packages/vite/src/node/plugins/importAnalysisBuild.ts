import path from 'node:path'
import type { RawSourceMap } from '@jridgewell/remapping'
import convertSourceMap from 'convert-source-map'
import type { DynamicImport } from 'es-module-lexer'
import type { RenderedChunk, SourceMap } from 'rolldown'
import { viteBuildImportAnalysisPlugin as nativeBuildImportAnalysisPlugin } from 'rolldown/experimental'
import { cleanUrl } from '../../shared/utils'
import type { PartialEnvironment } from '../baseEnvironment'
import { toOutputFilePathInJS } from '../build'
import {
  getRenderBuiltUrlPlugins,
  relativeBuiltUrl,
  renderBuiltUrl,
  toBuiltAssetUrl,
} from '../builtUrl'
import type { ResolvedConfig } from '../config'
import { perEnvironmentState } from '../environment'
import { initEsModuleLexer, parseWithEsModuleLexer } from '../es-module-lexer'
import { perEnvironmentPlugin } from '../plugin'
import type { Plugin } from '../plugin'
import { genSourceMapUrl } from '../server/sourcemap'
import {
  SourcemapEditor,
  generateCodeFrame,
  getFileStartIndex,
  isExternalUrl,
  normalizePath,
  numberToPos,
} from '../utils'
import { removedPureCssFilesCache } from './css'
import { getImportMap, getImportMapFilename } from './html'
import {
  getBuiltImportRewrites,
  rebaseBuiltImportUrl,
} from './renderBuiltImports'

type FileDep = {
  url: string
  runtime: boolean
}

type VitePreloadErrorEvent = Event & { payload: Error }

type ChunkImportMapKeyChunk = Pick<
  RenderedChunk,
  'facadeModuleId' | 'fileName' | 'moduleIds' | 'name'
>

/**
 * Keep signature selection aligned with Rolldown's import-map key selection so
 * changes to preload keys are reflected in chunk hashes.
 * https://github.com/rolldown/rolldown/blob/main/crates/rolldown_plugin_chunk_import_map/src/lib.rs#L39-L66
 * @internal
 */
export function getChunkImportMapKeySignatures(
  chunks: Record<string, ChunkImportMapKeyChunk>,
  cwd: string,
): Map<string, string> {
  const toStableId = (id: string): [boolean, string] =>
    path.isAbsolute(id)
      ? [true, normalizePath(path.relative(cwd, id))]
      : [false, id]
  const isSmaller = (
    [aIsPath, a]: [boolean, string],
    [bIsPath, b]: [boolean, string],
  ) => (aIsPath !== bIsPath ? !aIsPath : a < b)
  const signatures = new Map<string, string>()
  const usedNames = new Set<string>()
  for (const [fileName, chunk] of Object.entries(chunks)) {
    // Rolldown only assigns import-map keys to hashed chunks. Unhashed chunks
    // also do not reserve their name for a later same-named hashed chunk.
    if (!chunk.fileName.includes('!~{')) {
      signatures.set(fileName, JSON.stringify(['file', fileName]))
    } else if (chunk.facadeModuleId != null) {
      signatures.set(
        fileName,
        JSON.stringify(['facade', ...toStableId(chunk.facadeModuleId)]),
      )
    } else if (!usedNames.has(chunk.name)) {
      usedNames.add(chunk.name)
      signatures.set(fileName, JSON.stringify(['name', chunk.name]))
    } else {
      let moduleId: [boolean, string] | undefined
      for (const id of chunk.moduleIds) {
        const stableId = toStableId(id)
        if (moduleId === undefined || isSmaller(stableId, moduleId)) {
          moduleId = stableId
        }
      }
      if (moduleId !== undefined) {
        signatures.set(fileName, JSON.stringify(['module', ...moduleId]))
      } else {
        // Rolldown leaves duplicate-named chunks without module IDs unmapped.
        signatures.set(fileName, JSON.stringify(['file', fileName]))
      }
    }
  }
  return signatures
}

type PreloadDependency = {
  fileName: string
  js?: string
  imports?: readonly string[]
  css?: Iterable<string>
}

function collectPreloadDependencies(
  fileName: string,
  ownerFileName: string,
  getDependency: (
    fileName: string,
    importer: string,
  ) => PreloadDependency | undefined,
): string[] {
  const visited = new Set([ownerFileName])
  const dependencies: string[] = []
  const visit = (fileName: string, importer: string) => {
    const dependency = getDependency(fileName, importer)
    if (!dependency || visited.has(dependency.fileName)) return
    visited.add(dependency.fileName)
    const { js, imports = [], css = [] } = dependency
    if (js !== undefined) {
      dependencies.push(js)
    }
    imports.forEach((file) => visit(file, dependency.fileName))
    // Keep this chunk's CSS after its dependencies so its styles take precedence.
    for (const file of css) {
      dependencies.push(file)
    }
  }
  visit(fileName, ownerFileName)
  return dependencies
}

/**
 * A flag for injected helpers. This flag will be set to `false` if the output
 * target is not native es - so that injected helper logic can be conditionally
 * dropped.
 */
export const isModernFlag = `__VITE_IS_MODERN__`
export const preloadMethod = `__vitePreload`
export const preloadMarker = `__VITE_PRELOAD__`

export const preloadHelperId = '\0vite/preload-helper.js'
// With `chunkImportMap.include`, `renderChunk` adds a marker with a string
// argument, like `__VITE_PRELOAD__("a.js,b.js")`.
const preloadMarkerRE =
  /__VITE_PRELOAD__(?:[\da-f]{32})?(?:\((["'`])(?:\\.|(?!\1).)*\1\))?/g

export function isCssPreloadUrl(url: URL): boolean {
  return url.pathname.endsWith('.css')
}

function toRelativePath(filename: string, importer: string) {
  const relPath = path.posix.relative(path.posix.dirname(importer), filename)
  return relPath[0] === '.' ? relPath : `./${relPath}`
}

export function findPreloadMarker(
  str: string,
  pos: number = 0,
): RegExpExecArray | null {
  preloadMarkerRE.lastIndex = pos
  return preloadMarkerRE.exec(str)
}

/**
 * Pairs each dynamic `import()` with the `__VITE_PRELOAD__` marker that belongs to it.
 *
 * Each import is wrapped as `__vitePreload(factory, __VITE_PRELOAD__)`, so its marker
 * comes right after it. Nested imports nest the wrappers, so the imports and markers
 * form balanced brackets. For example, in `import('a').then(() => import('b'))`, b's
 * marker ends up before a's. Pairing each import with the next marker would give b's
 * marker to both imports and drop a's CSS to `void 0` (#22700). Instead the markers are
 * matched with a stack in one pass, and each marker closes the innermost import that is
 * still open.
 *
 * The returned array is parallel to `imports`. Entry `i` holds the start position of
 * import `i`'s marker, or -1 when the import has no marker.
 */
export function matchImportsToPreloadMarkers(
  code: string,
  imports: readonly DynamicImport[],
): number[] {
  const importMarkerPos = Array.from<number>({ length: imports.length }).fill(
    -1,
  )
  if (imports.length === 0) return importMarkerPos

  const openImports: number[] = []
  let nextImport = 0
  for (
    let marker = findPreloadMarker(code, imports[0].end);
    marker;
    marker = findPreloadMarker(code, marker.index + marker[0].length)
  ) {
    const markerStartPos = marker.index
    while (
      nextImport < imports.length &&
      imports[nextImport].end <= markerStartPos
    ) {
      openImports.push(nextImport++)
    }
    if (openImports.length) {
      importMarkerPos[openImports.pop()!] = markerStartPos
    }
  }
  // #3051: a lone import whose marker isn't placed after it pairs with the only marker
  if (imports.length === 1 && importMarkerPos[0] === -1) {
    importMarkerPos[0] = findPreloadMarker(code)?.index ?? -1
  }

  return importMarkerPos
}

/**
 * Helper for preloading CSS and direct imports of async chunks in parallel to
 * the async chunk itself.
 */

function detectScriptRel() {
  const relList =
    typeof document !== 'undefined' && document.createElement('link').relList
  return relList && relList.supports && relList.supports('modulepreload')
    ? 'modulepreload'
    : 'preload'
}

type PreloadSeen = Record<string, Promise<unknown> | undefined>

export function preloadOnce(
  seen: PreloadSeen,
  href: string,
  preload: () => Promise<unknown> | undefined,
): Promise<unknown> | undefined {
  if (href in seen) return seen[href]

  const promise = preload()
  if (!promise) {
    seen[href] = undefined
    return
  }

  const preloadPromise = promise.then(
    () => {
      seen[href] = undefined
    },
    (err) => {
      delete seen[href]
      throw err
    },
  )
  seen[href] = preloadPromise
  return preloadPromise
}

declare const scriptRel: string
declare const seen: PreloadSeen
declare const failedCssLinks: Record<string, HTMLLinkElement | undefined>
function preload(
  baseModule: () => Promise<unknown>,
  deps?: string[],
  importerUrl?: string,
) {
  let promise: Promise<PromiseSettledResult<unknown>[] | void> =
    Promise.resolve()
  // @ts-expect-error __VITE_IS_MODERN__ will be replaced with boolean later
  if (__VITE_IS_MODERN__ && deps && deps.length > 0) {
    let preloadedHrefs: { all: Set<string>; styles: Set<string> } | undefined
    const cspNonceMeta = document.querySelector<HTMLMetaElement>(
      'meta[property=csp-nonce]',
    )
    // `.nonce` should be used to get along with nonce hiding (https://developer.mozilla.org/en-US/docs/Web/HTML/Global_attributes/nonce#accessing_nonces_and_nonce_hiding)
    // Firefox 67-74 uses modern chunks and supports CSP nonce, but does not support `.nonce`
    // in that case fallback to getAttribute
    const cspNonce = cspNonceMeta?.nonce || cspNonceMeta?.getAttribute('nonce')

    // Promise.allSettled is not supported by Chrome 64-75, Firefox 67-70, Safari 11.1-12.1
    function allSettled<T>(
      promises: Array<T | PromiseLike<T>>,
    ): Promise<PromiseSettledResult<T>[]> {
      return Promise.all(
        promises.map((p) =>
          Promise.resolve(p).then(
            (value: T) => ({ status: 'fulfilled' as const, value }),
            (reason: unknown) => ({ status: 'rejected' as const, reason }),
          ),
        ),
      )
    }

    function importMetaResolve(specifier: string): URL {
      // @ts-expect-error import.meta.resolve is not supported by all browsers we support
      // But `import.meta.resolve` is only needed when build.chunkImportMap is enabled,
      // and that option requires `import.meta.resolve` support.
      if (import.meta.resolve) {
        return new URL(import.meta.resolve(specifier))
      }
      return new URL(specifier, /** #__KEEP__ */ import.meta.url)
    }

    promise = allSettled(
      deps
        .map((depString) => {
          // @ts-expect-error assetsURL is declared before preload.toString()
          depString = assetsURL(depString, importerUrl)
          const dep = importMetaResolve(depString)
          const isCss = isCssPreloadUrl(dep)

          return preloadOnce(seen, dep.href, () => {
            if (preloadedHrefs === undefined) {
              preloadedHrefs = { all: new Set(), styles: new Set() }
              const links = document.getElementsByTagName('link')
              for (let i = links.length - 1; i >= 0; i--) {
                const link = links[i]
                // The `links[i].href` is an absolute URL thanks to browser doing the work
                // for us. See https://html.spec.whatwg.org/multipage/common-dom-interfaces.html#reflecting-content-attributes-in-idl-attributes:idl-domstring-5
                preloadedHrefs.all.add(link.href)
                if (link.rel === 'stylesheet') {
                  preloadedHrefs.styles.add(link.href)
                }
              }
            }

            // check if the file is already preloaded by SSR markup
            // `importMetaResolve` converts `dep` to an absolute URL
            const preloadedHrefSet = isCss
              ? preloadedHrefs.styles
              : preloadedHrefs.all
            const failedCssLink = isCss ? failedCssLinks[dep.href] : undefined
            if (!failedCssLink && preloadedHrefSet.has(dep.href)) {
              return
            }

            const link = document.createElement('link')
            link.rel = isCss ? 'stylesheet' : scriptRel
            if (!isCss) {
              link.as = 'script'
            }
            link.crossOrigin = ''
            link.href = dep.href
            if (cspNonce) {
              link.setAttribute('nonce', cspNonce)
            }
            if (failedCssLink) {
              delete failedCssLinks[dep.href]
            }
            if (failedCssLink?.isConnected) {
              failedCssLink.replaceWith(link)
            } else {
              document.head.appendChild(link)
            }
            if (isCss) {
              return new Promise((res, rej) => {
                const handleSettle = (e: Event) => {
                  link.removeEventListener('load', handleSettle)
                  link.removeEventListener('error', handleSettle)
                  if (e.type === 'error') {
                    failedCssLinks[dep.href] = link
                    rej(new Error(`Unable to preload CSS for ${dep}`))
                  } else {
                    res(e)
                  }
                }
                link.addEventListener('load', handleSettle)
                link.addEventListener('error', handleSettle)
              })
            }
          })
        })
        // skip undefined to be converted to Promise.resolve for performance
        .filter((p) => p !== undefined),
    )
  }

  function handlePreloadError(err: Error) {
    const e = new Event('vite:preloadError', {
      cancelable: true,
    }) as VitePreloadErrorEvent
    e.payload = err
    window.dispatchEvent(e)
    if (!e.defaultPrevented) {
      throw err
    }
  }

  return promise.then((res) => {
    for (const item of res || []) {
      if (item.status !== 'rejected') continue
      handlePreloadError(item.reason)
    }
    return baseModule().catch(handlePreloadError)
  })
}

function getPreloadCode(
  environment: PartialEnvironment,
  renderBuiltUrlBoolean: boolean,
  isRelativeBase: boolean,
  renderBuiltUrlHook: boolean,
) {
  const { modulePreload } = environment.config.build

  const scriptRel =
    modulePreload && modulePreload.polyfill
      ? `'modulepreload'`
      : `/* @__PURE__ */ (${detectScriptRel.toString()})()`

  // There are two different cases for the preload list format in __vitePreload
  //
  // __vitePreload(() => import(asyncChunk), [ ...deps... ])
  //
  // This is maintained to keep backwards compatibility as some users developed plugins
  // using regex over this list to workaround the fact that module preload wasn't
  // configurable.
  const assetsURL = renderBuiltUrlHook
    ? `function(dep, importerUrl) { return /^(?:\\/|\\.\\.?\\/|[a-z][a-z\\d+.-]*:)/i.test(dep) ? new URL(dep, importerUrl).href : dep }`
    : renderBuiltUrlBoolean || isRelativeBase
      ? // If `experimental.renderBuiltUrl` is used, the dependencies might be relative to the current chunk.
        // If relative base is used, the dependencies are relative to the current chunk.
        // The importerUrl is passed as third parameter to __vitePreload in this case
        `function(dep, importerUrl) { return new URL(dep, importerUrl).href }`
      : // If the base isn't relative, then the deps are relative to the projects `outDir` and the base
        // is appended inside __vitePreload too.
        `function(dep) { return ${JSON.stringify(environment.config.base)}+dep }`
  // replace `import` as a workaround for stackblitz: https://stackblitz.com/edit/node-vqfvv8dy?file=index.js
  const preloadMethodCode = preload.toString().replaceAll('𝐢𝐦𝐩𝐨𝐫𝐭', 'import')
  const preloadCode = `const scriptRel = ${scriptRel};const assetsURL = ${assetsURL};const seen = {};const failedCssLinks = {};const isCssPreloadUrl = ${isCssPreloadUrl.toString()};const preloadOnce = ${preloadOnce.toString()};export const ${preloadMethod} = ${preloadMethodCode}`
  return preloadCode
}

function hasPreloadRenderBuiltUrlHook(config: ResolvedConfig): boolean {
  if (config.experimental.renderBuiltUrl) return false

  // Use the declared hooks to choose a preload format before environment
  // filtering. A declared hook can be inactive in a particular environment.
  return config.plugins.some(({ renderBuiltUrl }) => {
    if (!renderBuiltUrl) return false
    const types =
      typeof renderBuiltUrl === 'object' && renderBuiltUrl.filter?.type
    return !types || types.some((type) => type !== 'public')
  })
}

/**
 * Build only. During serve this is performed as part of ./importAnalysis.
 */
export function buildImportAnalysisPlugin(config: ResolvedConfig): Plugin[] {
  const getInsertPreload = (environment: PartialEnvironment) =>
    environment.config.consumer === 'client' &&
    !config.isWorker &&
    !config.build.lib

  // With `chunkImportMap.include`, only some chunks are in the import map.
  const hasPartialImportMap = (environment: PartialEnvironment) => {
    const options =
      environment.config.build.rolldownOptions.experimental?.chunkImportMap
    return typeof options === 'object' && options.include != null
  }

  const legacyRenderBuiltUrl = config.experimental.renderBuiltUrl
  const isRelativeBase = config.base === './' || config.base === ''

  // With chunkImportMap: true, stable import specifiers can hide changes to the
  // preload dependencies injected in generateBundle after hashing. Keep the graph
  // per environment so augmentChunkHash includes those changes before hashing.
  // With chunkImportMap: false, imports use hashed filenames, so dependency
  // changes already propagate into the importing chunk's hash.
  // TODO: Render preload URLs before hashing once renderBundle is available.
  const getPreloadHashGraph = perEnvironmentState(() => ({
    chunks: {} as Record<string, RenderedChunk>,
    chunkImportMapKeySignatures: new Map<string, string>(),
    chunkInfo: new Map<
      string,
      { importedCssCount: number; isPureCss: boolean }
    >(),
  }))

  const preloadHashPlugin: Plugin = {
    name: 'vite:build-import-analysis-chunk-hash',

    applyToEnvironment(environment) {
      return (
        getInsertPreload(environment) &&
        !!environment.config.build.chunkImportMap
      )
    },

    renderStart() {
      const graph = getPreloadHashGraph(this)
      graph.chunks = {}
      graph.chunkImportMapKeySignatures.clear()
      graph.chunkInfo.clear()
    },

    renderChunk(code, chunk, { format }, { chunks }) {
      if (format !== 'es') return

      const graph = getPreloadHashGraph(this)
      graph.chunks = chunks
      const importedCssCount = chunk.viteMetadata?.importedCss.size ?? 0
      graph.chunkInfo.set(chunk.fileName, {
        importedCssCount,
        isPureCss: code === '' && importedCssCount > 0,
      })

      // Vite includes emitted CSS filenames in the hash of their owning JS
      // chunk. Without an import map, ordinary imports propagate that hash.
      // With a full map, mapped JS and CSS preload URLs stay stable across
      // content changes, and augmentChunkHash tracks preload keys and CSS counts.
      //
      // With a partial map, a dynamic import can use a stable URL while its
      // preload list uses hashed JS and CSS URLs for an unmapped dependency.
      // generateBundle writes those URLs after hashing. The marker puts the
      // preliminary JS filenames in the code so Rolldown can follow their
      // hash placeholders and pick up both JS and CSS changes.
      if (hasPartialImportMap(this.environment)) {
        const files = new Set(
          chunk.dynamicImports.flatMap((dynamicImport) =>
            collectPreloadDependencies(
              dynamicImport,
              chunk.fileName,
              (fileName) =>
                chunks[fileName] && {
                  fileName,
                  js: fileName,
                  imports: chunks[fileName].imports,
                },
            ),
          ),
        )
        if (files.size) {
          code += `\n${preloadMarker}(${JSON.stringify([...files].join(','))})`
          return { code, map: null }
        }
      }
    },

    augmentChunkHash(chunk) {
      const environment = this.environment
      const { modulePreload } = environment.config.build
      const graph = getPreloadHashGraph(this)
      const owner = graph.chunks[chunk.fileName]
      if (!owner) return

      if (graph.chunkImportMapKeySignatures.size === 0) {
        graph.chunkImportMapKeySignatures = getChunkImportMapKeySignatures(
          graph.chunks,
          path.resolve(
            environment.config.build.rolldownOptions.cwd ?? process.cwd(),
          ),
        )
      }
      const getKey = (fileName: string) =>
        graph.chunkImportMapKeySignatures.get(fileName)!

      const pureCssImports = [...owner.imports, ...owner.dynamicImports]
        .filter((fileName) => graph.chunkInfo.get(fileName)?.isPureCss)
        .map(getKey)

      const preloadSignatures = owner.dynamicImports.map((dynamicImport) =>
        collectPreloadDependencies(
          dynamicImport,
          chunk.fileName,
          (fileName) => {
            const dependency = graph.chunks[fileName]
            if (!dependency) return
            const key = getKey(fileName)
            const { importedCssCount = 0, isPureCss = false } =
              graph.chunkInfo.get(fileName) ?? {}
            return {
              fileName,
              js:
                modulePreload !== false && !isPureCss ? `js:${key}` : undefined,
              imports: dependency.imports,
              css:
                importedCssCount > 0
                  ? [`css:${key}:${importedCssCount}`]
                  : undefined,
            }
          },
        ),
      )

      if (
        pureCssImports.length ||
        preloadSignatures.some((dependencies) => dependencies.length)
      ) {
        return JSON.stringify([pureCssImports, preloadSignatures])
      }
    },
  }

  const plugin: Plugin = {
    name: 'vite:build-import-analysis',

    renderChunk: {
      filter: { code: isModernFlag },
      handler(code, _chunk, { format }) {
        // make sure we only perform the preload logic in modern builds.
        const re = new RegExp(isModernFlag, 'g')
        const isModern = String(format === 'es')
        const isModernWithPadding =
          isModern + ' '.repeat(isModernFlag.length - isModern.length)
        return {
          code: code.replace(re, isModernWithPadding),
          map: null,
        }
      },
    },

    async generateBundle(opts, bundle) {
      const { format } = opts
      if (format !== 'es') {
        return
      }

      await initEsModuleLexer()

      const useBuiltUrlHook = hasPreloadRenderBuiltUrlHook(
        this.environment.getTopLevelConfig(),
      )
      const importMap = getImportMap(bundle, this.environment.config)

      // If preload is not enabled, we parse through each imports and remove any imports to pure CSS chunks
      // as they are removed from the bundle
      if (!getInsertPreload(this.environment)) {
        const removedPureCssFiles = removedPureCssFilesCache.get(config)
        if (removedPureCssFiles && removedPureCssFiles.size > 0) {
          for (const file in bundle) {
            const chunk = bundle[file]
            if (chunk.type === 'chunk' && chunk.code.includes('import')) {
              const code = chunk.code
              let imports!: DynamicImport[]
              try {
                imports = parseWithEsModuleLexer(code)[0].filter(
                  (i): i is DynamicImport => i.type === 'dynamic',
                )
              } catch (e: any) {
                const loc = numberToPos(code, e.idx)
                this.error({
                  name: e.name,
                  message: e.message,
                  stack: e.stack,
                  cause: e.cause,
                  pos: e.idx,
                  loc: { ...loc, file: chunk.fileName },
                  frame: generateCodeFrame(code, loc),
                })
              }

              for (const imp of imports) {
                const {
                  specifier: name,
                  start,
                  end,
                  importStart: expStart,
                  importEnd: expEnd,
                  glob,
                } = imp
                let url = glob ? undefined : name
                if (!url) {
                  const rawUrl = code.slice(start, end)
                  if (
                    (rawUrl[0] === `"` && rawUrl.at(-1) === `"`) ||
                    (rawUrl[0] === '`' && rawUrl.at(-1) === '`')
                  )
                    url = rawUrl.slice(1, -1)
                }
                if (!url) continue

                const normalizedFile = path.posix.join(
                  path.posix.dirname(chunk.fileName),
                  cleanUrl(url),
                )
                const rewritten = getBuiltImportRewrites(
                  this,
                  chunk.fileName,
                ).find(
                  (rewrite) =>
                    rewrite.type === 'dynamic-import' &&
                    rewrite.rendered === url,
                )
                const fileName =
                  rewritten?.target ??
                  importMap?.mapping[normalizedFile] ??
                  normalizedFile
                if (removedPureCssFiles.has(fileName)) {
                  // remove with Promise.resolve({}) while preserving source map location
                  chunk.code =
                    chunk.code.slice(0, expStart) +
                    `Promise.resolve({${''.padEnd(expEnd - expStart - 19, ' ')}})` +
                    chunk.code.slice(expEnd)
                }
              }
            }
          }
        }
        return
      }
      const buildSourcemap = this.environment.config.build.sourcemap
      const { modulePreload } = this.environment.config.build
      const assetHooks = getRenderBuiltUrlPlugins(this.environment, 'asset')

      let importMapMapping: Record<string, string> | undefined
      let importMapReverseMapping: Record<string, string> | undefined
      if (importMap) {
        importMapMapping = importMap.mapping
        importMapReverseMapping = Object.fromEntries(
          Object.entries(importMapMapping).map(([k, v]) => [v, k]),
        )

        if (config.isOutputOptionsForLegacyChunks?.(opts)) {
          this.emitFile({
            type: 'asset',
            fileName: 'importmap.legacy.json',
            source: importMap.asset.source,
          })
          delete bundle[getImportMapFilename(this.environment.config)]
        }
      }

      for (const file in bundle) {
        const chunk = bundle[file]
        // can't use chunk.dynamicImports.length here since some modules e.g.
        // dynamic import to constant json may get inlined.
        if (chunk.type === 'chunk' && chunk.code.includes(preloadMarker)) {
          const code = chunk.code
          let imports!: DynamicImport[]
          try {
            imports = parseWithEsModuleLexer(code)[0].filter(
              (i): i is DynamicImport => i.type === 'dynamic',
            )
          } catch (e: any) {
            const loc = numberToPos(code, e.idx)
            this.error({
              name: e.name,
              message: e.message,
              stack: e.stack,
              cause: e.cause,
              pos: e.idx,
              loc: { ...loc, file: chunk.fileName },
              frame: generateCodeFrame(code, loc),
            })
          }

          const s = new SourcemapEditor(code)
          const rewroteMarkerStartPos = new Set() // position of the leading double quote

          const fileDeps: FileDep[] = []
          const addFileDep = (url: string, runtime = false): number => {
            const index = fileDeps.findIndex(
              (dep) => dep.url === url && dep.runtime === runtime,
            )
            if (index === -1) {
              return fileDeps.push({ url, runtime }) - 1
            } else {
              return index
            }
          }

          if (imports.length) {
            const importMarkerPos = matchImportsToPreloadMarkers(code, imports)

            for (let index = 0; index < imports.length; index++) {
              // Use the decoded specifier to handle escape sequences.
              const {
                specifier: name,
                start,
                end,
                importStart: expStart,
                importEnd: expEnd,
                glob,
              } = imports[index]
              // check the chunk being imported
              let url = glob ? undefined : name
              if (!url) {
                const rawUrl = code.slice(start, end)
                if (
                  (rawUrl[0] === `"` && rawUrl.at(-1) === `"`) ||
                  (rawUrl[0] === '`' && rawUrl.at(-1) === '`')
                )
                  url = rawUrl.slice(1, -1)
              }
              let deps = new Set<string>()
              let hasRemovedPureCssChunk = false

              let normalizedFile: string | undefined = undefined
              const jsUrls = new Map<string, string>()

              if (url) {
                const rewritten = getBuiltImportRewrites(
                  this,
                  chunk.fileName,
                ).find(
                  (rewrite) =>
                    rewrite.type === 'dynamic-import' &&
                    rewrite.rendered === url,
                )
                normalizedFile =
                  rewritten?.target ??
                  path.posix.join(
                    path.posix.dirname(chunk.fileName),
                    cleanUrl(url),
                  )

                let shouldRewriteImport = false
                deps = new Set(
                  collectPreloadDependencies(
                    normalizedFile,
                    chunk.fileName,
                    (rawFilename, importer) => {
                      const fileName =
                        importMapMapping?.[rawFilename] ?? rawFilename
                      const dependency = bundle[fileName]
                      if (dependency?.type === 'chunk') {
                        const rewrite =
                          importer === chunk.fileName
                            ? rewritten
                            : getBuiltImportRewrites(this, importer).find(
                                (rewrite) =>
                                  rewrite.type === 'static-import' &&
                                  rewrite.target === fileName,
                              )
                        if (rewrite) {
                          jsUrls.set(
                            fileName,
                            rebaseBuiltImportUrl(
                              rewrite.resolvedUrl,
                              chunk.fileName,
                            ),
                          )
                        }
                        return {
                          fileName,
                          js: dependency.fileName,
                          imports: dependency.imports,
                          css: dependency.viteMetadata!.importedCss,
                        }
                      }
                      if (dependency) {
                        return { fileName, js: dependency.fileName }
                      }
                      const removedPureCssChunk = removedPureCssFilesCache
                        .get(config)!
                        .get(fileName)
                      if (removedPureCssChunk) {
                        const css =
                          removedPureCssChunk.viteMetadata!.importedCss
                        if (css.size) hasRemovedPureCssChunk = true
                        shouldRewriteImport = true
                        return { fileName, css }
                      }
                    },
                  ),
                )
                if (shouldRewriteImport) {
                  s.update(expStart, expEnd, 'Promise.resolve({})')
                }
              }

              const markerStartPos = importMarkerPos[index]

              if (markerStartPos > 0) {
                const marker = findPreloadMarker(code, markerStartPos)!
                // the dep list includes the main chunk, so only need to reload when there are actual other deps.
                let depsArray =
                  deps.size > 1 ||
                  // main chunk is removed
                  (hasRemovedPureCssChunk && deps.size > 0)
                    ? modulePreload === false
                      ? // CSS deps use the same mechanism as module preloads, so even if disabled,
                        // we still need to pass these deps to the preload helper in dynamic imports.
                        [...deps].filter((d) => d.endsWith('.css'))
                      : [...deps]
                    : []

                const resolveDependencies = modulePreload
                  ? modulePreload.resolveDependencies
                  : undefined
                if (resolveDependencies && normalizedFile) {
                  // We can't let the user remove css deps as these aren't really preloads, they are just using
                  // the same mechanism as module preloads for this chunk
                  const cssDeps: string[] = []
                  const otherDeps: string[] = []
                  for (const dep of depsArray) {
                    ;(dep.endsWith('.css') ? cssDeps : otherDeps).push(dep)
                  }
                  depsArray = [
                    // NOTE: deps are URLs, not specifiers using the import map mapping
                    ...resolveDependencies(normalizedFile, otherDeps, {
                      hostId: file,
                      hostType: 'js',
                    }),
                    ...cssDeps,
                  ]
                }

                let renderedDeps: number[]
                if (useBuiltUrlHook) {
                  renderedDeps = depsArray.map((dep) => {
                    // Skip URLs added by resolveDependencies.
                    if (
                      assetHooks.length &&
                      dep.endsWith('.css') &&
                      deps.has(dep)
                    ) {
                      const url = toBuiltAssetUrl(
                        this.environment,
                        dep,
                        '',
                        chunk.fileName,
                        relativeBuiltUrl,
                      )
                      const rendered = renderBuiltUrl(
                        this,
                        url,
                        {
                          type: 'asset',
                          hostId: chunk.fileName,
                          hostType: 'js',
                        },
                        assetHooks,
                      )
                      if (rendered !== undefined && rendered !== url) {
                        return addFileDep(rendered)
                      }
                    }
                    const specifier = importMapReverseMapping?.[dep] ?? dep
                    return addFileDep(
                      jsUrls.get(dep) ??
                        (isExternalUrl(specifier)
                          ? specifier
                          : toBuiltAssetUrl(
                              this.environment,
                              specifier,
                              '',
                              chunk.fileName,
                              relativeBuiltUrl,
                            )),
                    )
                  })
                } else if (legacyRenderBuiltUrl) {
                  renderedDeps = depsArray.map((dep) => {
                    const replacement = toOutputFilePathInJS(
                      this.environment,
                      importMapReverseMapping?.[dep] ?? dep,
                      'asset',
                      chunk.fileName,
                      'js',
                      toRelativePath,
                    )

                    if (typeof replacement === 'string') {
                      return addFileDep(replacement)
                    }

                    return addFileDep(replacement.runtime, true)
                  })
                } else {
                  renderedDeps = depsArray.map((dep) => {
                    const d = importMapReverseMapping?.[dep] ?? dep
                    // Don't include the assets dir if the default asset file names
                    // are used, the path will be reconstructed by the import preload helper
                    return isRelativeBase
                      ? addFileDep(toRelativePath(d, file))
                      : addFileDep(d)
                  })
                }

                s.update(
                  markerStartPos,
                  markerStartPos + marker[0].length,
                  renderedDeps.length > 0
                    ? `__vite__mapDeps([${renderedDeps.join(',')}])`
                    : `[]`,
                )
                rewroteMarkerStartPos.add(markerStartPos)
              }
            }
          }

          if (fileDeps.length > 0) {
            const fileDepsCode = `[${fileDeps
              .map((fileDep) =>
                fileDep.runtime ? fileDep.url : JSON.stringify(fileDep.url),
              )
              .join(',')}]`

            const mapDepsCode = `const __vite__mapDeps=(i,m=__vite__mapDeps,d=(m.f||(m.f=${fileDepsCode})))=>i.map(i=>d[i]);\n`

            // inject extra code at the top or next line of hashbang
            const fileStartIndex = getFileStartIndex(code)
            s.prependLeft(fileStartIndex, mapDepsCode)
          }

          // there may still be markers due to inlined dynamic imports, remove
          // all the markers regardless
          let marker = findPreloadMarker(code)
          while (marker) {
            const markerStartPos = marker.index
            if (!rewroteMarkerStartPos.has(markerStartPos)) {
              s.update(
                markerStartPos,
                markerStartPos + marker[0].length,
                'void 0',
              )
            }
            marker = findPreloadMarker(code, markerStartPos + marker[0].length)
          }

          if (s.hasChanged()) {
            chunk.code = s.toString()
            if (buildSourcemap && chunk.map) {
              const originalFile = chunk.map.file
              const map = s.generateMap(
                chunk.fileName,
                chunk.map as RawSourceMap,
              ) as SourceMap
              map.toString = () => JSON.stringify(map)
              map.toUrl = () => genSourceMapUrl(map)
              map.file = originalFile || chunk.fileName

              const originalDebugId = chunk.map.debugId
              chunk.map = map

              if (buildSourcemap === 'inline') {
                chunk.code = chunk.code.replace(
                  convertSourceMap.mapFileCommentRegex,
                  '',
                )
                chunk.code += `\n//# sourceMappingURL=${genSourceMapUrl(map)}`
              } else {
                if (originalDebugId) {
                  map.debugId = originalDebugId
                }
                const mapAsset = bundle[chunk.fileName + '.map']
                if (mapAsset && mapAsset.type === 'asset') {
                  mapAsset.source = map.toString()
                }
              }
            }
          }
        }
      }
    },
  }

  return [
    preloadHashPlugin,
    plugin,
    perEnvironmentPlugin('native:import-analysis-build', (environment) => {
      const { base, experimental } = environment.config
      const hasConfigCallback = !!experimental.renderBuiltUrl
      const hasHook = hasPreloadRenderBuiltUrlHook(
        environment.getTopLevelConfig(),
      )
      const isRelativeBase = base === './' || base === ''
      return nativeBuildImportAnalysisPlugin({
        preloadCode: getPreloadCode(
          environment,
          hasConfigCallback,
          isRelativeBase,
          hasHook,
        ),
        insertPreload: getInsertPreload(environment),
        renderBuiltUrl: hasConfigCallback || hasHook,
        isRelativeBase,
      })
    }),
  ]
}
