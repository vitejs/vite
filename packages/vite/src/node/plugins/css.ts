import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { RawSourceMap } from '@jridgewell/remapping'
import { dataToEsm } from '@rollup/pluginutils'
import { WorkerWithFallback } from 'artichokie'
import type Less from 'less'
import type {
  TransformAttributeResult as LightningCssTransformAttributeResult,
  TransformResult as LightningCssTransformResult,
} from 'lightningcss'
import camelCase from 'lodash.camelcase'
import MagicString from 'magic-string'
import colors from 'picocolors'
import type * as PostCSS from 'postcss'
import postcssrc from 'postcss-load-config'
import type {
  ExistingRawSourceMap,
  InternalModuleFormat,
  MinimalPluginContext,
  OutputAsset,
  OutputChunk,
  RenderedChunk,
  RenderedModule,
  RollupError,
  SourceMapInput,
} from 'rolldown'
import type Sass from 'sass'
import type Stylus from 'stylus'
import { globSync } from 'tinyglobby'
import type {
  LessPreprocessorBaseOptions,
  SassModernPreprocessBaseOptions,
  StylusPreprocessorBaseOptions,
} from '#types/internal/cssPreprocessorOptions'
import type { EsbuildTransformOptions } from '#types/internal/esbuildOptions'
import type { LightningCSSOptions } from '#types/internal/lightningcssOptions'
import type { CustomPluginOptionsVite } from '#types/metadata'
import { type DevEnvironment } from '..'
import { NULL_BYTE_PLACEHOLDER } from '../../shared/constants'
import {
  cleanUrl,
  isWindows,
  joinUrlSegments,
  slash,
  splitFileAndPostfix,
} from '../../shared/utils'
import { PartialEnvironment } from '../baseEnvironment'
import {
  renderAssetOutputUrlInJS,
  resolveUserExternal,
  toOutputFilePathInCss,
} from '../build'
import type { LibraryOptions } from '../build'
import { renderBuiltAssetUrl } from '../builtUrl'
import type { ResolvedConfig } from '../config'
import {
  CLIENT_PUBLIC_PATH,
  CSS_LANGS_RE,
  DEV_PROD_CONDITION,
  ESBUILD_BASELINE_WIDELY_AVAILABLE_TARGET,
  SPECIAL_QUERY_RE,
} from '../constants'
import { createBackCompatIdResolver } from '../idResolver'
import type { ResolveIdFn } from '../idResolver'
import type { Logger } from '../logger'
import { nodeResolveWithVite } from '../nodeResolve'
import type { PackageCache } from '../packages'
import { findNearestMainPackageData } from '../packages'
import type { Plugin } from '../plugin'
import { checkPublicFile } from '../publicDir'
import type { EnvironmentModuleNode } from '../server/moduleGraph'
import { isModuleTypeOverride } from '../server/moduleType'
import type { TransformPluginContext } from '../server/pluginContainer'
import { searchForWorkspaceRoot } from '../server/searchRoot'
import { getCodeWithSourcemap, injectSourcesContent } from '../server/sourcemap'
import {
  _dirname,
  arraify,
  asyncReplace,
  combineSourcemaps,
  createSerialPromiseQueue,
  decodeURIIfPossible,
  emptyCssComments,
  encodeURIPath,
  escapeRegex,
  generateCodeFrame,
  getFileStartIndex,
  getHash,
  getPackageManagerCommand,
  getPkgName,
  injectQuery,
  isCSSRequest,
  isDataUrl,
  isExternalUrl,
  isObject,
  lineTerminatorRE,
  mergeWithDefaults,
  normalizePath,
  processSrcSet,
  removeDirectQuery,
  removeUrlQuery,
  stripBomTag,
  trailingSeparatorRE,
  urlRE,
} from '../utils'
import {
  assetUrlRE,
  cssEntriesMap,
  fileToUrl,
  getAssetUrlPostfix,
  publicAssetUrlCache,
  publicAssetUrlRE,
  publicFileToBuiltUrl,
  renderAssetUrlInJS,
  toOutputFilePathInJSForBundledDev,
} from './asset'
import type { ESBuildOptions } from './esbuild'
import { addToHTMLProxyTransformResult, getImportMap } from './html'
import { getChunkOriginalFileName } from './manifest'
import { IIFE_BEGIN_RE, UMD_BEGIN_RE } from './oxc'
import { getPreliminaryBuiltImportRewrites } from './renderBuiltImports'

const decoder = new TextDecoder()
// const debug = createDebugger('vite:css')

/**
 * The shape of a PostCSS config file (e.g. `postcss.config.js`), re-exported
 * from the `postcss-load-config` version that Vite uses to load it. Use it to
 * write a type-safe PostCSS config:
 *
 * ```ts
 * import type { PostcssUserConfig } from 'vite'
 *
 * const config: PostcssUserConfig = { plugins: [] }
 * export default config
 * ```
 */
export type { Config as PostcssUserConfig } from 'postcss-load-config'

export interface CSSOptions {
  /**
   * Using lightningcss is an experimental option to handle CSS modules,
   * assets and imports via Lightning CSS. It requires to install it as a
   * peer dependency.
   *
   * @default 'postcss'
   * @experimental
   */
  transformer?: 'postcss' | 'lightningcss'
  /**
   * https://github.com/css-modules/postcss-modules
   */
  modules?: CSSModulesOptions | false
  /**
   * Options for preprocessors.
   *
   * In addition to options specific to each processors, Vite supports `additionalData` option.
   * The `additionalData` option can be used to inject extra code for each style content.
   */
  preprocessorOptions?: {
    scss?: SassPreprocessorOptions
    sass?: SassPreprocessorOptions
    less?: LessPreprocessorOptions
    styl?: StylusPreprocessorOptions
    stylus?: StylusPreprocessorOptions
  }

  /**
   * If this option is set, preprocessors will run in workers when possible.
   * `true` means the number of CPUs minus 1.
   *
   * @default true
   */
  preprocessorMaxWorkers?: number | true
  postcss?:
    | string
    | (PostCSS.ProcessOptions & {
        plugins?: PostCSS.AcceptedPlugin[]
      })
  /**
   * Enables css sourcemaps during dev
   * @default false
   * @experimental
   * @deprecated Use `dev.sourcemap.css` instead.
   */
  devSourcemap?: boolean

  /**
   * @experimental
   */
  lightningcss?: LightningCSSOptions
}

export interface CSSModulesOptions {
  getJSON?: (
    cssFileName: string,
    json: Record<string, string>,
    outputFileName: string,
  ) => void
  scopeBehaviour?: 'global' | 'local'
  globalModulePaths?: RegExp[]
  exportGlobals?: boolean
  generateScopedName?:
    | string
    | ((name: string, filename: string, css: string) => string)
  hashPrefix?: string
  /**
   * default: undefined
   */
  localsConvention?:
    | 'camelCase'
    | 'camelCaseOnly'
    | 'dashes'
    | 'dashesOnly'
    | ((
        originalClassName: string,
        generatedClassName: string,
        inputFile: string,
      ) => string)
}

const _cssConfigDefaults = Object.freeze({
  /** @experimental */
  transformer: 'postcss',
  // modules
  // preprocessorOptions
  preprocessorMaxWorkers: true,
  // postcss
  /** @deprecated @experimental */
  devSourcemap: false,
  // lightningcss
} satisfies CSSOptions)
export const cssConfigDefaults: Readonly<Partial<CSSOptions>> =
  _cssConfigDefaults

export type ResolvedCSSOptions = Omit<CSSOptions, 'lightningcss'> &
  Required<Pick<CSSOptions, 'transformer' | 'devSourcemap'>> & {
    lightningcss?: LightningCSSOptions
  }

export function resolveCSSOptions(
  options: CSSOptions | undefined,
): ResolvedCSSOptions {
  const resolved = mergeWithDefaults(_cssConfigDefaults, options ?? {})
  if (resolved.transformer === 'lightningcss') {
    resolved.lightningcss ??= {}
    resolved.lightningcss.targets ??= convertTargets(
      ESBUILD_BASELINE_WIDELY_AVAILABLE_TARGET,
    )
  }
  return resolved
}

const cssModuleRE = new RegExp(`\\.module${CSS_LANGS_RE.source}`)
const directRequestRE = /[?&]direct\b/
const htmlProxyRE = /[?&]html-proxy\b/
const htmlProxyIndexRE = /&index=(\d+)/
const commonjsProxyRE = /[?&]commonjs-proxy/
const inlineRE = /[?&]inline\b/
const inlineCSSRE = /[?&]inline-css\b/
const styleAttrRE = /[?&]style-attr\b/
const styleTagCloseRE = /<\/style(?=[\t\n\f\r />])/gi
const functionCallRE = /^[A-Z_][.\w-]*\(/i
const transformOnlyRE = /(\?|&)transform-only(?:&|$)/

function removeTransformOnlyQuery(url: string): string {
  return url.replace(transformOnlyRE, '$1').replace(trailingSeparatorRE, '')
}

const nonEscapedDoubleQuoteRe = /(?<!\\)"/g

const defaultCssBundleName = 'style.css'

const enum PreprocessLang {
  less = 'less',
  sass = 'sass',
  scss = 'scss',
  styl = 'styl',
  stylus = 'stylus',
}
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- bug in typescript-eslint
const enum PureCssLang {
  css = 'css',
}
const enum PostCssDialectLang {
  sss = 'sugarss',
}
type CssLang =
  | keyof typeof PureCssLang
  | keyof typeof PreprocessLang
  | keyof typeof PostCssDialectLang

export const isModuleCSSRequest = (request: string): boolean =>
  cssModuleRE.test(request)

export const isDirectCSSRequest = (request: string): boolean =>
  CSS_LANGS_RE.test(request) && directRequestRE.test(request)

export const isDirectRequest = (request: string): boolean =>
  directRequestRE.test(request)

interface CSSModule {
  exports: Record<string, string>
  /** CSS modules that `exports` refers to by `cssModuleReferenceRE` */
  references?: CSSModuleReferences
}

interface CSSModuleReferences {
  imports: string[]
  names: Array<{ importIndex: number; key: string }>
}

const cssModulesCache = new WeakMap<ResolvedConfig, Map<string, CSSModule>>()

/** Whether the generated JS imports the CSS modules that this one uses. */
export function isLinkedCSSModule(config: ResolvedConfig, id: string): boolean {
  return !!cssModulesCache.get(config)?.get(id)?.references
}

const cssModuleReferenceRE = /__VITE_CSS_MODULE_(\d+)__/g
const loneReferenceRE = /^__VITE_CSS_MODULE_(\d+)__$/
// marks a file as a CSS module when it is composed from but not named like one
const composedModuleQuery = '?.module.css'
const composedModuleQueryRE = /[?&]\.module\.css$/
// marks a CSS module whose rules are needed even if none of its names are used
const sideEffectsModuleQuery = '?side-effects&.module.css'

/** Turns references into imports so that the module graph links CSS modules. */
function linkCSSModule(code: string, references?: CSSModuleReferences): string {
  if (!references) return code
  return (
    references.imports
      .map(
        (id, i) => `import * as __vite__css${i} from ${JSON.stringify(id)}\n`,
      )
      .join('') +
    code.replace(cssModuleReferenceRE, (_, i) => {
      const { importIndex, key } = references.names[i]
      return `" + __vite__css${importIndex}[${JSON.stringify(key)}] + "`
    })
  )
}

const renderedModulesCache = new WeakMap<
  Record<string, RenderedChunk>,
  {
    modules: Map<string, RenderedModule>
    chunks: ArrayIterator<string>
  }
>()

function getRenderedModule(
  chunks: Record<string, RenderedChunk>,
  importerId: string,
): RenderedModule | undefined {
  let cache = renderedModulesCache.get(chunks)
  if (!cache) {
    cache = {
      modules: new Map(),
      chunks: Object.keys(chunks).values(),
    }
    renderedModulesCache.set(chunks, cache)
  }

  const cached = cache.modules.get(importerId)
  if (cached) return cached

  // Resume indexing at the next chunk, stopping once the importer is found.
  for (const name of cache.chunks) {
    const modules = chunks[name].modules
    for (const id in modules) {
      if (!cache.modules.has(id)) cache.modules.set(id, modules[id])
    }
    const importer = cache.modules.get(importerId)
    if (importer) return importer
  }
}

// CSS-only chunks and emitted stylesheets for the current output, keyed by
// preliminary chunk filename.
export const cssChunkCache: WeakMap<
  PartialEnvironment,
  { pureCssChunks: Set<string>; chunkCssReferences: Map<string, string> }
> = new WeakMap()

// Used only if the config doesn't code-split CSS (builds a single CSS file)
export const cssBundleNameCache: WeakMap<ResolvedConfig, string> = new WeakMap()

export function getCssImportMapKey(chunkFileName: string): string {
  const extension = path.posix.extname(chunkFileName)
  return `${chunkFileName.slice(0, extension ? -extension.length : undefined)}.css`
}

const postcssConfigCache = new WeakMap<
  ResolvedConfig,
  PostCSSConfigResult | null | Promise<PostCSSConfigResult | null>
>()

function encodePublicUrlsInCSS(config: ResolvedConfig) {
  return config.command === 'build'
}

const cssUrlAssetRE = /__VITE_CSS_URL__([\da-f]+)__/g
const cssLocalFragmentRE = /(['"]?)__VITE_CSS_LOCAL_FRAGMENT__([\da-f]+)__\1/g

/**
 * Plugin applied before user plugins
 */
export function cssPlugin(config: ResolvedConfig): Plugin {
  const isBuild = config.command === 'build'
  let moduleCache: Map<string, CSSModule>

  const idResolver = createBackCompatIdResolver(config, {
    preferRelative: true,
    tryIndex: false,
    extensions: [],
  })

  let preprocessorWorkerController: PreprocessorWorkerController | undefined

  // warm up cache for resolved postcss config
  if (config.css.transformer !== 'lightningcss') {
    resolvePostcssConfig(config).catch(() => {
      /* will be handled later */
    })
  }

  return {
    name: 'vite:css',

    buildStart() {
      // Ensure a new cache for every build (i.e. rebuilding in watch mode)
      moduleCache = new Map<string, CSSModule>()
      cssModulesCache.set(config, moduleCache)

      preprocessorWorkerController = createPreprocessorWorkerController(
        normalizeMaxWorkers(config.css.preprocessorMaxWorkers),
      )
      preprocessorWorkerControllerCache.set(
        config,
        preprocessorWorkerController,
      )
    },

    async buildEnd() {
      await preprocessorWorkerController?.close()
    },

    load: {
      filter: {
        id: CSS_LANGS_RE,
      },
      handler(id, { attributes }) {
        if (attributes.type !== undefined) return
        if (urlRE.test(id)) {
          if (isModuleCSSRequest(id)) {
            throw new Error(
              `?url is not supported with CSS modules. (tried to import ${JSON.stringify(
                id,
              )})`,
            )
          }

          // *.css?url
          // in unbundled dev, it's handled by the assets plugin.
          if (this.environment.config.isBundled) {
            id = injectQuery(removeUrlQuery(id), 'transform-only')
            if (isBuild) {
              return {
                code:
                  `import ${JSON.stringify(id)};` +
                  `export default "__VITE_CSS_URL__${Buffer.from(id).toString(
                    'hex',
                  )}__"`,
                map: { mappings: '' },
              }
            }
            return {
              code: `export { default } from ${JSON.stringify(id)}`,
              map: { mappings: '' },
            }
          }
        }
      },
    },
    transform: {
      filter: {
        id: {
          include: CSS_LANGS_RE,
          exclude: [commonjsProxyRE, SPECIAL_QUERY_RE],
        },
      },
      async handler(raw, id, { attributes }) {
        if (isModuleTypeOverride(attributes.type)) return
        const { environment } = this

        const urlResolver: CssUrlResolver = async (url, importer) => {
          // a `%` that doesn't start an escape sequence (e.g. `url(100%.png)`)
          // is kept as is, like browsers do
          const decodedUrl = decodeURIIfPossible(url) ?? url
          if (checkPublicFile(decodedUrl, config)) {
            if (encodePublicUrlsInCSS(config)) {
              return [publicFileToBuiltUrl(decodedUrl, config), undefined]
            } else {
              const base = joinUrlSegments(
                config.server.origin ?? '',
                config.base,
              )
              return [joinUrlSegments(base, decodedUrl), undefined]
            }
          }
          // Preserve the leading # when resolving package imports.
          const [id, fragment] =
            decodedUrl[0] === '#' ? [decodedUrl] : decodedUrl.split('#')
          let resolved = await resolveCssUrl(
            idResolver,
            environment,
            id,
            importer,
          )
          if (resolved) {
            if (environment.mode === 'dev') {
              environment.safeModulePaths.addId(resolved)
            }
            if (fragment) resolved += '#' + fragment
            let url = await fileToUrl(this, resolved, 'string')
            // Inherit HMR timestamp if this asset was invalidated
            if (!url.startsWith('data:') && this.environment.mode === 'dev') {
              const mod = [
                ...(this.environment.moduleGraph.getModulesByFile(resolved) ??
                  []),
              ].find((mod) => mod.type === 'asset')
              if (mod?.lastHMRTimestamp) {
                url = injectQuery(url, `t=${mod.lastHMRTimestamp}`)
              }
            }
            return [url, cleanUrl(resolved)]
          }
          if (config.command === 'build' && decodedUrl[0] !== '#') {
            const isExternal = config.build.rolldownOptions.external
              ? resolveUserExternal(
                  config.build.rolldownOptions.external,
                  decodedUrl, // use URL as id since id could not be resolved
                  id,
                  false,
                )
              : false

            if (!isExternal) {
              // #9800 If we cannot resolve the css url, leave a warning.
              config.logger.warnOnce(
                `\n${decodedUrl} referenced in ${id} didn't resolve at build time, it will remain unchanged to be resolved at runtime`,
              )
            }
          }
          return [url, undefined]
        }

        const {
          code: css,
          modules,
          references,
          deps,
          map,
        } = await compileCSS(
          environment,
          id,
          raw,
          preprocessorWorkerController!,
          urlResolver,
          // the content is used on its own for these, so it has to be complete
          inlineRE.test(id) || directRequestRE.test(id)
            ? undefined
            : { link: true },
        )
        if (modules) {
          moduleCache.set(id, { exports: modules, references })
        }

        if (deps) {
          for (const file of deps) {
            this.addWatchFile(file)
          }
        }

        return {
          code: css,
          map: map ?? null,
        }
      },
    },
  }
}

interface ChunkStyle {
  content: string
  moduleId: string
}

/**
 * Plugin applied after user plugins
 */
export function cssPostPlugin(config: ResolvedConfig): Plugin {
  // styles initialization in buildStart causes a styling loss in watch
  const styles = new Map<string, string>()
  // queue to emit css serially to guarantee the files are emitted in a deterministic order
  let codeSplitEmitQueue = createSerialPromiseQueue<string>()
  const urlEmitQueue = createSerialPromiseQueue<unknown>()

  // when there are multiple rollup outputs and extracting CSS, only emit once,
  // since output formats have no effect on the generated CSS.
  let hasEmitted = false
  // the CSS of each style module in a chunk, keyed by the chunk's file name
  let chunkCSSMap: Map<string, ChunkStyle[]>

  const rolldownOptionsOutput = config.build.rolldownOptions.output
  const assetFileNames = (
    Array.isArray(rolldownOptionsOutput)
      ? rolldownOptionsOutput[0]
      : rolldownOptionsOutput
  )?.assetFileNames
  const getCssAssetDirname = (
    cssAssetName: string,
    originalFileName?: string,
  ) => {
    const cssAssetNameDir = path.dirname(cssAssetName)
    if (!assetFileNames) {
      return path.join(config.build.assetsDir, cssAssetNameDir)
    } else if (typeof assetFileNames === 'string') {
      return path.join(path.dirname(assetFileNames), cssAssetNameDir)
    } else {
      return path.dirname(
        assetFileNames({
          type: 'asset',
          name: cssAssetName,
          names: [cssAssetName],
          originalFileName,
          originalFileNames: originalFileName ? [originalFileName] : [],
          source: '/* vite internal call, ignore */',
        }),
      )
    }
  }

  function getCssBundleName() {
    const cached = cssBundleNameCache.get(config)
    if (cached) return cached

    const cssBundleName = config.build.lib
      ? resolveLibCssFilename(
          config.build.lib,
          config.root,
          config.packageCache,
        )
      : defaultCssBundleName
    cssBundleNameCache.set(config, cssBundleName)
    return cssBundleName
  }

  return {
    name: 'vite:css-post',

    renderStart() {
      // Ensure new caches for every build (i.e. rebuilding in watch mode)
      cssChunkCache.set(this.environment, {
        pureCssChunks: new Set(),
        chunkCssReferences: new Map(),
      })
      hasEmitted = false
      chunkCSSMap = new Map()
      codeSplitEmitQueue = createSerialPromiseQueue()
    },

    transform: {
      filter: {
        id: {
          include: CSS_LANGS_RE,
          exclude: [commonjsProxyRE, SPECIAL_QUERY_RE],
        },
      },
      async handler(css, id, { attributes }) {
        if (attributes.type !== undefined) return
        css = stripBomTag(css)

        // cache css compile result to map
        // and then use the cache replace inline-style-flag
        // when `generateBundle` in vite:build-html plugin and devHtmlHook
        const inlineCSS = inlineCSSRE.test(id)
        const isHTMLProxy = htmlProxyRE.test(id)
        if (inlineCSS && isHTMLProxy) {
          if (styleAttrRE.test(id)) {
            css = css.replace(/"/g, '&quot;')
          } else {
            if (config.command !== 'serve' && config.build.cssMinify) {
              css = await minifyCSS(css, config, true, id)
            }
            css = css.replace(styleTagCloseRE, '<\\/style')
          }
          const index = htmlProxyIndexRE.exec(id)?.[1]
          if (index == null) {
            throw new Error(`HTML proxy index in "${id}" not found`)
          }
          addToHTMLProxyTransformResult(
            `${getHash(cleanUrl(id))}_${Number.parseInt(index)}`,
            css,
          )
          return {
            code: `export default ''`,
            map: { mappings: '' },
          }
        }

        const inlined = inlineRE.test(id)
        const modules = cssModulesCache.get(config)!.get(id)

        // #6984, #7552
        // `foo.module.css` => modulesCode
        // `foo.module.css?inline` => cssContent
        const modulesCode =
          modules &&
          !inlined &&
          linkCSSModule(
            dataToEsm(modules.exports, {
              namedExports: true,
              preferConst: true,
              includeArbitraryNames:
                isArbitraryModuleNamespaceIdentifierNameSupported(
                  config.build.target,
                ),
            }),
            modules.references,
          )

        if (config.command === 'serve') {
          const isBundledCssUrl =
            this.environment.config.isBundled && transformOnlyRE.test(id)
          const getContentWithSourcemap = async (content: string) => {
            if (this.environment.config.dev.sourcemap.css) {
              const sourcemap = this.getCombinedSourcemap()
              if (sourcemap.mappings) {
                if (isBundledCssUrl) {
                  sourcemap.sources = sourcemap.sources.map((source) =>
                    source != null && transformOnlyRE.test(source)
                      ? removeTransformOnlyQuery(source)
                      : source,
                  )
                }
                await injectSourcesContent(
                  sourcemap,
                  cleanUrl(id),
                  config.logger,
                )
              }
              return getCodeWithSourcemap('css', content, sourcemap)
            }
            return content
          }

          if (isBundledCssUrl) {
            const filename = cleanUrl(id)
            const referenceId = this.emitFile({
              type: 'asset',
              name: path.basename(filename, path.extname(filename)) + '.css',
              originalFileName: filename,
              source: await getContentWithSourcemap(css),
            })
            const outputUrl = toOutputFilePathInJSForBundledDev(
              this.environment,
              this.getFileName(referenceId),
            )
            return {
              code: `export default ${JSON.stringify(encodeURIPath(outputUrl))}`,
              map: { mappings: '' },
              moduleSideEffects: false,
              moduleType: 'js',
            }
          }

          if (isDirectCSSRequest(id)) {
            return null
          }
          if (inlined) {
            return `export default ${JSON.stringify(css)}`
          }
          if (this.environment.config.consumer === 'server') {
            return modulesCode || 'export {}'
          }

          const cssContent = await getContentWithSourcemap(css)
          const code = [
            `import { updateStyle as __vite__updateStyle, removeStyle as __vite__removeStyle } from ${JSON.stringify(
              path.posix.join(config.base, CLIENT_PUBLIC_PATH),
            )}`,
            `const __vite__id = ${JSON.stringify(id)}`,
            `const __vite__css = ${JSON.stringify(cssContent)}`,
            `__vite__updateStyle(__vite__id, __vite__css)`,
            // css modules exports change on edit so it can't self accept
            `${modulesCode || 'import.meta.hot.accept()'}`,
            `import.meta.hot.prune(() => __vite__removeStyle(__vite__id))`,
          ].join('\n')
          return { code, map: { mappings: '' }, moduleType: 'js' }
        }

        // build CSS handling ----------------------------------------------------

        // record css
        if (!inlined) {
          styles.set(id, css)
        }

        let code: string
        if (modulesCode) {
          code = modulesCode
        } else if (inlined) {
          let content = css
          if (config.build.cssMinify) {
            content = await minifyCSS(content, config, true, id)
          }
          code = `export default ${JSON.stringify(content)}`
        } else {
          // empty module when it's not a CSS module nor `?inline`
          code = ''
        }

        const { cssCodeSplit } = this.environment.config.build
        return {
          code,
          map: { mappings: '' },
          // avoid the css module from being tree-shaken so that we can retrieve
          // it in renderChunk()
          moduleSideEffects:
            (modulesCode && !id.endsWith(sideEffectsModuleQuery)) || inlined
              ? false
              : 'no-treeshake',
          moduleType: 'js',
          ...(cssCodeSplit &&
            !inlined &&
            !transformOnlyRE.test(id) && {
              declaredModuleSize:
                Buffer.byteLength(code) + Buffer.byteLength(css),
            }),
        }
      },
    },

    ...(config.command === 'build'
      ? {
          async renderChunk(code, chunk, opts, meta) {
            const chunkStyles: ChunkStyle[] = []
            // the chunk is empty if it's a dynamic entry chunk that only contains a CSS import
            const isJsChunkEmpty = code === '' && !chunk.isEntry
            let isPureCssChunk = chunk.exports.length === 0
            const ids = Object.keys(chunk.modules)
            for (const id of ids) {
              const content = styles.get(id)
              if (content !== undefined) {
                // ?transform-only is used for ?url and shouldn't be included in normal CSS chunks
                if (transformOnlyRE.test(id)) {
                  continue
                }

                // If this CSS is scoped to its importers exports, check if those importers exports
                // are rendered in the chunks. If they are not, we can skip bundling this CSS.
                const cssScopeTo =
                  this.getModuleInfo(id)?.meta?.vite?.cssScopeTo
                if (
                  cssScopeTo &&
                  !isCssScopeToRendered(cssScopeTo, meta.chunks)
                ) {
                  continue
                }

                // a css module contains JS, so it makes this not a pure css chunk
                if (cssModuleRE.test(id)) {
                  isPureCssChunk = false
                }

                chunkStyles.push({ content, moduleId: id })
              } else if (!isJsChunkEmpty) {
                // if the module does not have a style, then it's not a pure css chunk.
                // this is true because in the `transform` hook above, only modules
                // that are css gets added to the `styles` map.
                isPureCssChunk = false
              }
            }

            const publicAssetUrlMap = publicAssetUrlCache.get(config)!

            // resolve asset URL placeholders to their built file URLs
            const resolveAssetUrlsInCss = (
              chunkCSS: string,
              cssAssetName: string,
              assetDirname: string,
            ) => {
              const cssAssetDirname = slash(assetDirname)

              const toRelative = (filename: string) => {
                // relative base + extracted CSS
                const relativePath = normalizePath(
                  path.relative(cssAssetDirname, filename),
                )
                return relativePath[0] === '.'
                  ? relativePath
                  : './' + relativePath
              }

              // replace asset url references with resolved url.
              chunkCSS = chunkCSS.replace(assetUrlRE, (_, fileHash, urlId) => {
                const filename = this.getFileName(fileHash)
                const postfix = getAssetUrlPostfix(this.environment, urlId)
                chunk.viteMetadata!.importedAssets.add(filename)
                return (
                  renderBuiltAssetUrl(
                    this,
                    filename,
                    postfix,
                    { type: 'asset', hostId: cssAssetName, hostType: 'css' },
                    toRelative,
                  ) ??
                  encodeURIPath(
                    toOutputFilePathInCss(
                      filename + postfix,
                      'asset',
                      cssAssetName,
                      'css',
                      config,
                      toRelative,
                    ),
                  )
                )
              })
              // resolve public URL from CSS paths
              const relativePathToPublicFromCSS = normalizePath(
                path.relative(cssAssetDirname, ''),
              )
              chunkCSS = chunkCSS.replace(publicAssetUrlRE, (_, hash) => {
                const publicUrl = publicAssetUrlMap.get(hash)!.slice(1)
                const { file, postfix } = splitFileAndPostfix(publicUrl)
                return (
                  renderBuiltAssetUrl(
                    this,
                    file,
                    postfix,
                    { type: 'public', hostId: cssAssetName, hostType: 'css' },
                    toRelative,
                  ) ??
                  encodeURIPath(
                    toOutputFilePathInCss(
                      publicUrl,
                      'public',
                      cssAssetName,
                      'css',
                      config,
                      () => `${relativePathToPublicFromCSS}/${publicUrl}`,
                    ),
                  )
                )
              })
              return chunkCSS
            }

            function ensureFileExt(name: string, ext: string) {
              return normalizePath(
                path.format({ ...path.parse(name), base: undefined, ext }),
              )
            }

            let s: MagicString | undefined
            const urlEmitTasks: Array<{
              cssAssetName: string
              originalFileName: string
              content: string
              start: number
              end: number
            }> = []

            if (code.includes('__VITE_CSS_URL__')) {
              let match: RegExpExecArray | null
              cssUrlAssetRE.lastIndex = 0
              while ((match = cssUrlAssetRE.exec(code))) {
                const [full, idHex] = match
                const id = Buffer.from(idHex, 'hex').toString()
                const originalFileName = cleanUrl(id)
                const cssAssetName = ensureFileExt(
                  path.basename(originalFileName),
                  '.css',
                )
                let cssContent = styles.get(id)
                if (cssContent === undefined) {
                  throw new Error(
                    `css content for ${JSON.stringify(id)} was not found`,
                  )
                }

                cssContent = resolveAssetUrlsInCss(
                  cssContent,
                  cssAssetName,
                  getCssAssetDirname(cssAssetName, originalFileName),
                )

                urlEmitTasks.push({
                  cssAssetName,
                  originalFileName,
                  content: cssContent,
                  start: match.index,
                  end: match.index + full.length,
                })
              }
            }

            // should await even if this chunk does not include __VITE_CSS_URL__
            // so that code after this line runs in the same order
            await urlEmitQueue.run(async () =>
              Promise.all(
                urlEmitTasks.map(async (info) => {
                  info.content = await finalizeCss(info.content, config)
                }),
              ),
            )
            if (urlEmitTasks.length > 0) {
              s ||= new MagicString(code)

              for (const {
                cssAssetName,
                originalFileName,
                content,
                start,
                end,
              } of urlEmitTasks) {
                const referenceId = this.emitFile({
                  type: 'asset',
                  name: cssAssetName,
                  originalFileName,
                  source: content,
                })

                const filename = this.getFileName(referenceId)
                chunk.viteMetadata!.importedAssets.add(cleanUrl(filename))
                const replacement = renderAssetOutputUrlInJS(
                  this,
                  filename,
                  '',
                  'asset',
                  chunk.fileName,
                  opts.format,
                )
                const replacementString =
                  typeof replacement === 'string'
                    ? JSON.stringify(replacement).slice(1, -1)
                    : `"+${replacement.runtime}+"`
                s.update(start, end, replacementString)
              }
            }

            if (chunkStyles.length > 0) {
              const { pureCssChunks, chunkCssReferences } = cssChunkCache.get(
                this.environment,
              )!
              if (
                isPureCssChunk &&
                (opts.format === 'es' || opts.format === 'cjs')
              ) {
                if (
                  chunk.isEntry &&
                  !this.environment.config.build.cssCodeSplit
                ) {
                  this.error(
                    `When "build.cssCodeSplit: false" is set, CSS files cannot be used as entry points (found "${chunk.facadeModuleId ?? chunk.name}").`,
                  )
                }
                // this is a shared CSS-only chunk that is empty.
                pureCssChunks.add(chunk.fileName)
              }

              if (this.environment.config.build.cssCodeSplit) {
                let chunkCSS = chunkStyles
                  .map(({ content }) => content)
                  .join('')
                if (
                  (opts.format === 'es' || opts.format === 'cjs') &&
                  !chunk.fileName.includes('-legacy')
                ) {
                  const isEntry = chunk.isEntry && isPureCssChunk
                  const cssFullAssetName = ensureFileExt(chunk.name, '.css')
                  // if facadeModuleId doesn't exist or doesn't have a CSS extension,
                  // that means a JS entry file imports a CSS file.
                  // in this case, only use the filename for the CSS chunk name like JS chunks.
                  const cssAssetName =
                    chunk.isEntry &&
                    (!chunk.facadeModuleId ||
                      !isCSSRequest(chunk.facadeModuleId))
                      ? path.basename(cssFullAssetName)
                      : cssFullAssetName
                  const originalFileName = getChunkOriginalFileName(
                    chunk,
                    config.root,
                    this.environment.config.isOutputOptionsForLegacyChunks?.(
                      opts,
                    ) ?? false,
                  )

                  chunkCSS = resolveAssetUrlsInCss(
                    chunkCSS,
                    cssAssetName,
                    getCssAssetDirname(cssAssetName, originalFileName),
                  )

                  // wait for previous tasks as well
                  chunkCSS = await codeSplitEmitQueue.run(async () => {
                    return finalizeCss(chunkCSS, config)
                  })

                  if (chunkCSS || isEntry) {
                    // emit corresponding css file
                    const referenceId = this.emitFile({
                      type: 'asset',
                      name: cssAssetName,
                      originalFileName,
                      source: chunkCSS,
                    })
                    chunkCssReferences.set(chunk.fileName, referenceId)
                    if (isEntry) {
                      cssEntriesMap
                        .get(this.environment)!
                        .set(chunk.fileName, { referenceId, name: chunk.name })
                    }
                    chunk.viteMetadata!.importedCss.add(
                      this.getFileName(referenceId),
                    )
                  }
                } else if (this.environment.config.consumer === 'client') {
                  // legacy build and inline css

                  // Entry chunk CSS will be collected into `chunk.viteMetadata.importedCss`
                  // and injected later by the `'vite:build-html'` plugin into the `index.html`
                  // so it will be duplicated. (https://github.com/vitejs/vite/issues/2062#issuecomment-782388010)
                  // But because entry chunk can be imported by dynamic import,
                  // we shouldn't remove the inlined CSS. (#10285)

                  chunkCSS = await finalizeCss(chunkCSS, config)
                  let cssString = JSON.stringify(chunkCSS)
                  cssString =
                    renderAssetUrlInJS(
                      this,
                      chunk,
                      opts,
                      cssString,
                    )?.toString() || cssString
                  const style = `__vite_style__`
                  const injectCode =
                    `var ${style} = document.createElement('style');` +
                    `${style}.textContent = ${cssString};` +
                    `document.head.appendChild(${style});`

                  s ||= new MagicString(code)
                  injectInlinedCSS(s, this, code, opts.format, injectCode)
                }
              } else {
                // resolve public URL from CSS paths, we need to use absolute paths
                const cssAssetName = getCssBundleName()
                const cssAssetDirname = getCssAssetDirname(
                  cssAssetName,
                  defaultCssBundleName,
                )
                for (const style of chunkStyles) {
                  style.content = resolveAssetUrlsInCss(
                    style.content,
                    cssAssetName,
                    cssAssetDirname,
                  )
                }
                // finalizeCss is called for the aggregated chunk in generateBundle

                chunkCSSMap.set(chunk.fileName, chunkStyles)
              }
            }

            if (s) {
              if (this.environment.config.build.sourcemap) {
                return {
                  code: s.toString(),
                  map: s.generateMap({ hires: 'boundary' }),
                }
              } else {
                return { code: s.toString() }
              }
            }
            return null
          },

          renderBundle: {
            order: 'post',
            handler(opts, bundle) {
              // The build import analysis plugin removes ES imports.
              if (
                opts.format !== 'cjs' ||
                this.environment.config.isOutputOptionsForLegacyChunks?.(opts)
              ) {
                return
              }
              const { pureCssChunks } = cssChunkCache.get(this.environment)!
              if (!pureCssChunks.size) return

              const rewritten = new Map<string, { code: string }>()
              for (const { code, fileName, imports } of Object.values(bundle)) {
                const cssImports = imports.filter((file) =>
                  pureCssChunks.has(file),
                )
                if (!cssImports.length) continue

                const rewrites = getPreliminaryBuiltImportRewrites(
                  this,
                  fileName,
                )

                const staticImportSpecifiers = new Map<string, string>()
                for (const { type, target, rendered } of rewrites) {
                  if (
                    type === 'static-import' &&
                    !staticImportSpecifiers.has(target)
                  ) {
                    staticImportSpecifiers.set(target, rendered)
                  }
                }

                const importedPureCssChunkNames: string[] = []
                const rewrittenSpecifiers: string[] = []
                for (const file of cssImports) {
                  const specifier = staticImportSpecifiers.get(file)
                  if (specifier === undefined) {
                    importedPureCssChunkNames.push(file)
                  } else {
                    rewrittenSpecifiers.push(specifier)
                  }
                }

                const updatedCode = getEmptyChunkReplacer(
                  importedPureCssChunkNames,
                  opts.format,
                  rewrittenSpecifiers,
                )(code, fileName)
                if (updatedCode !== code) {
                  rewritten.set(fileName, { code: updatedCode })
                }
              }
              return rewritten
            },
          },

          augmentChunkHash(chunk) {
            if (chunk.viteMetadata?.importedCss.size) {
              let hash = ''
              for (const id of chunk.viteMetadata.importedCss) {
                hash += id
              }
              return hash
            }
          },
        }
      : {}),

    async generateBundle(opts, bundle) {
      // to avoid emitting duplicate assets for modern build and legacy build
      if (this.environment.config.isOutputOptionsForLegacyChunks?.(opts)) {
        return
      }

      // vite:asset cleans up earlier assets of 'renderChunk',
      // but with cssCodeSplit=false we may still emit CSS here.
      // So is our responsibility to respect emitAssets
      const canEmitAssets =
        config.command !== 'build' || this.environment.config.build.emitAssets

      // extract as single css bundle if no codesplit
      if (
        canEmitAssets &&
        !this.environment.config.build.cssCodeSplit &&
        !hasEmitted
      ) {
        let extractedCss = ''
        const collected = new Set<OutputChunk>()
        // with `inlineChunks`, a module can be in more than one chunk
        const collectedStyleIds = new Set<string>()
        // will be populated in order they are used by entry points
        const dynamicImports = new Set<string>()

        function collect(chunk: OutputChunk | OutputAsset | undefined) {
          if (!chunk || chunk.type !== 'chunk' || collected.has(chunk)) return
          collected.add(chunk)

          // First collect all styles from the synchronous imports (lowest priority)
          chunk.imports.forEach((importName) => collect(bundle[importName]))
          // Save dynamic imports in deterministic order to add the styles later (to have the highest priority)
          chunk.dynamicImports.forEach((importName) =>
            dynamicImports.add(importName),
          )
          // Then collect the styles of the current chunk (might overwrite some styles from previous imports)
          const chunkStyles = chunkCSSMap.get(chunk.preliminaryFileName) ?? []
          for (const { content, moduleId } of chunkStyles) {
            if (collectedStyleIds.has(moduleId)) continue
            collectedStyleIds.add(moduleId)
            extractedCss += content
          }
        }

        // The bundle is guaranteed to be deterministic, if not then we have a bug in rollup.
        // So we use it to ensure a deterministic order of styles
        for (const chunk of Object.values(bundle)) {
          if (chunk.type === 'chunk' && chunk.isEntry) {
            collect(chunk)
          }
        }
        // Now collect the dynamic chunks, this is done last to have the styles overwrite the previous ones
        for (const chunkName of dynamicImports) {
          collect(bundle[chunkName])
        }

        if (extractedCss) {
          extractedCss = await finalizeCss(extractedCss, config)
        }

        // Emit the asset if CSS remains after finalization.
        if (extractedCss) {
          hasEmitted = true
          this.emitFile({
            name: getCssBundleName(),
            type: 'asset',
            source: extractedCss,
            // this file is an implicit entry point, use defaultCssBundleName as the original file name
            // this name is also used as a key in the manifest
            originalFileName: defaultCssBundleName,
          })
        }
      }

      const { pureCssChunks, chunkCssReferences } = cssChunkCache.get(
        this.environment,
      )!

      // With `cssCodeSplit: false`, CSS is emitted as a single stylesheet in the HTML,
      // so this per-chunk import map handling is irrelevant.
      const importMap = getImportMap(bundle, this.environment.config)
      if (importMap && chunkCssReferences.size) {
        // The import map hash identifies the JS chunk independently of its content.
        // Since each chunk has at most one extracted CSS sidecar, we can reuse that
        // stable identity with a `.css` extension while mapping it to the CSS content hash.
        const importMapReverseMapping = Object.fromEntries(
          Object.entries(importMap.mapping).map(([k, v]) => [v, k]),
        )
        const chunksByPreliminaryFileName = new Map(
          Object.values(bundle)
            .filter((output): output is OutputChunk => output.type === 'chunk')
            .map((chunk) => [chunk.preliminaryFileName, chunk]),
        )

        for (const [chunkFileName, referenceId] of chunkCssReferences) {
          const chunk = chunksByPreliminaryFileName.get(chunkFileName)
          if (!chunk) continue

          // A hashed chunk that `chunkImportMap.include` leaves out of the import map
          // has no stable name, so its CSS file is not added to the import map.
          if (
            !importMapReverseMapping[chunk.fileName] &&
            chunk.fileName !== chunk.preliminaryFileName
          ) {
            continue
          }

          const stableChunkFileName =
            importMapReverseMapping[chunk.fileName] ?? chunk.fileName
          importMap.content.imports[
            config.base + getCssImportMapKey(stableChunkFileName)
          ] = config.base + this.getFileName(referenceId)
        }
      }

      // Remove empty CSS chunks and transfer their asset metadata to their importers.
      if (pureCssChunks.size) {
        // map each pure css chunk (rendered chunk) to it's corresponding bundle
        // chunk. we check that by `preliminaryFileName` as they have different
        // `filename`s (rendered chunk has the !~{XXX}~ placeholder)
        const preliminaryNameToChunkMap = Object.fromEntries(
          Object.values(bundle)
            .filter((chunk): chunk is OutputChunk => chunk.type === 'chunk')
            .map((chunk) => [chunk.preliminaryFileName, chunk.fileName]),
        )

        // When running in watch mode the generateBundle is called once per output format
        // in this case the `bundle` is not populated with the other output files
        // but they are still in `pureCssChunks`.
        // So we need to filter the names and only use those who are defined
        const pureCssChunkNames = [...pureCssChunks]
          .map((fileName) => preliminaryNameToChunkMap[fileName])
          .filter(Boolean)
        const pureCssChunkNameSet = new Set(pureCssChunkNames)
        for (const file in bundle) {
          const chunk = bundle[file]
          if (chunk.type === 'chunk') {
            // remove pure css chunk from other chunk's imports,
            // and also register the emitted CSS files under the importer
            // chunks instead.
            chunk.imports = chunk.imports.filter((file) => {
              if (pureCssChunkNameSet.has(file)) {
                const { importedCss, importedAssets } = (
                  bundle[file] as OutputChunk
                ).viteMetadata!
                importedCss.forEach((file) =>
                  chunk.viteMetadata!.importedCss.add(file),
                )
                importedAssets.forEach((file) =>
                  chunk.viteMetadata!.importedAssets.add(file),
                )
                return false
              }
              return true
            })
          }
        }

        pureCssChunkNames.forEach((fileName) => {
          const emptyJsPlaceholder = bundle[fileName] as OutputChunk
          if (emptyJsPlaceholder.isEntry) {
            const { importedAssets, importedCss } =
              emptyJsPlaceholder.viteMetadata!
            const cssReferenceId = cssEntriesMap
              .get(this.environment)!
              .get(emptyJsPlaceholder.preliminaryFileName)!.referenceId
            const realCssEntryName = this.getFileName(cssReferenceId)
            const realCssEntry = bundle[realCssEntryName]!
            importedCss.delete(realCssEntryName)
            if (importedAssets.size) {
              realCssEntry.viteMetadata!.importedAssets = importedAssets
            }
            if (importedCss.size) {
              realCssEntry.viteMetadata!.importedCss = importedCss
            }
          }

          delete bundle[fileName]
          delete bundle[`${fileName}.map`]
        })

        if (importMap) {
          for (const [specifier, fileName] of Object.entries(
            importMap.content.imports,
          )) {
            if (
              specifier.startsWith(config.base) &&
              pureCssChunkNameSet.has(
                cleanUrl(fileName.slice(config.base.length)),
              )
            ) {
              delete importMap.content.imports[specifier]
            }
          }
        }
      }

      if (importMap) {
        importMap.asset.source = JSON.stringify(importMap.content)
      }

      const cssAssets = Object.values(bundle).filter(
        (asset): asset is OutputAsset =>
          asset.type === 'asset' && asset.fileName.endsWith('.css'),
      )
      for (const cssAsset of cssAssets) {
        if (typeof cssAsset.source === 'string') {
          cssAsset.source = cssAsset.source.replace(viteHashUpdateMarkerRE, '')
        }
      }
    },
  }
}

export function injectInlinedCSS(
  s: MagicString,
  ctx: Pick<MinimalPluginContext, 'error'>,
  code: string,
  format: InternalModuleFormat,
  injectCode: string,
): void {
  let injectionPoint: number
  if (format === 'iife' || format === 'umd') {
    const m = (format === 'iife' ? IIFE_BEGIN_RE : UMD_BEGIN_RE).exec(code)
    if (!m) {
      ctx.error('Injection point for inlined CSS not found')
    }
    injectionPoint = m.index + m[0].length
  } else if (format === 'es') {
    // legacy build
    if (code.startsWith('#!')) {
      const fileStartIndex = getFileStartIndex(code)
      const hashbang = code.slice(0, fileStartIndex)
      if (!lineTerminatorRE.test(hashbang)) {
        // the shebang has no trailing newline, add one so it stays intact
        s.append(`\n${injectCode}`)
        return
      }
      injectionPoint = fileStartIndex
    } else {
      injectionPoint = 0
    }
  } else {
    ctx.error('Non supported format')
  }
  s.appendRight(injectionPoint, injectCode)
}

export function cssAnalysisPlugin(config: ResolvedConfig): Plugin {
  return {
    name: 'vite:css-analysis',

    applyToEnvironment(environment) {
      return !environment.config.isBundled
    },

    transform: {
      filter: {
        id: {
          include: CSS_LANGS_RE,
          exclude: [commonjsProxyRE, SPECIAL_QUERY_RE],
        },
      },
      handler(_, id, { attributes }) {
        if (isModuleTypeOverride(attributes.type)) return
        // has JS imports, so the import-analysis plugin updates the graph
        if (isLinkedCSSModule(config, id)) return
        const { moduleGraph } = this.environment as DevEnvironment
        const thisModule = moduleGraph.getModuleById(id)

        // Handle CSS @import dependency HMR and other added modules via this.addWatchFile.
        // JS-related HMR is handled in the import-analysis plugin.
        if (thisModule) {
          // CSS modules cannot self-accept since it exports values
          const isSelfAccepting =
            !cssModulesCache.get(config)?.get(id) &&
            !inlineRE.test(id) &&
            !htmlProxyRE.test(id)
          // attached by pluginContainer.addWatchFile
          const pluginImports = (this as unknown as TransformPluginContext)
            ._addedImports
          if (pluginImports) {
            // record deps in the module graph so edits to @import css can trigger
            // main import to hot update
            const depModules = new Set<string | EnvironmentModuleNode>()
            for (const file of pluginImports) {
              depModules.add(moduleGraph.createFileOnlyEntry(file))
            }
            moduleGraph.updateModuleInfo(
              thisModule,
              depModules,
              null,
              // The root CSS proxy module is self-accepting and should not
              // have an explicit accept list
              new Set(),
              null,
              isSelfAccepting,
            )
          } else {
            thisModule.isSelfAccepting = isSelfAccepting
          }
        }
      },
    },
  }
}

function isCssScopeToRendered(
  cssScopeTo: Exclude<CustomPluginOptionsVite['cssScopeTo'], undefined>,
  chunks: Record<string, RenderedChunk>,
) {
  const [importerId, exp] = cssScopeTo
  const importer = getRenderedModule(chunks, importerId)
  return (
    importer && (exp === undefined || importer.renderedExports.includes(exp))
  )
}

/**
 * Create a replacer function that takes code and replaces given pure CSS chunk imports
 * @param pureCssChunkNames The names of the chunks that only contain pure CSS and should be replaced.
 * @param outputFormat The module output format to decide whether to replace `import` or `require`
 * @returns A function that takes the code and the file name of the importing chunk
 */
export function getEmptyChunkReplacer(
  pureCssChunkNames: string[],
  outputFormat: InternalModuleFormat,
  rewrittenSpecifiers: string[] = [],
): (code: string, chunkFileName: string) => string {
  return (code, chunkFileName) => {
    // match the path of each pure css chunk relative to this chunk, so that
    // another chunk whose path ends with the same file name is not matched
    const chunkDir = path.posix.dirname(normalizePath(chunkFileName))
    const emptyChunkFiles = pureCssChunkNames
      .map((file) => {
        const importPath = path.posix.relative(chunkDir, normalizePath(file))
        return importPath.startsWith('../')
          ? escapeRegex(importPath)
          : `(?:\\./)?${escapeRegex(importPath)}`
      })
      .concat(
        rewrittenSpecifiers.map((specifier) =>
          escapeRegex(JSON.stringify(specifier).slice(1, -1)),
        ),
      )
      .join('|')

    // for cjs, require calls might be chained by minifier using the comma operator.
    // in this case we have to keep one comma if a next require is chained
    // or add a semicolon to terminate the chain.
    const emptyChunkRE = new RegExp(
      outputFormat === 'es'
        ? `\\bimport\\s*["'](?:${emptyChunkFiles})["'];`
        : `(\\b|,\\s*)require\\(\\s*["'\`](?:${emptyChunkFiles})["'\`]\\)(;|,)`,
      'g',
    )

    return code.replace(
      emptyChunkRE,
      // remove css import while preserving source map location
      (m, p1, p2) => {
        if (outputFormat === 'es') {
          return `/* empty css ${''.padEnd(m.length - 15)}*/`
        }
        if (p2 === ';') {
          // if it ends with `;`, move it before and remove the leading `,`
          return `${p2}/* empty css ${''.padEnd(m.length - 16)}*/`
        }
        // if it ends with `,`, remove it but keep the leading `,` if exists
        return `${p1}/* empty css ${''.padEnd(m.length - 15 - p1.length)}*/`
      },
    )
  }
}

const fileURLWithWindowsDriveRE = /^file:\/\/\/[a-zA-Z]:\//

export interface CSSAtImportResolvers {
  css: ResolveIdFn
  sass: ResolveIdFn
  less: ResolveIdFn
}

export function createCSSResolvers(
  config: ResolvedConfig,
): CSSAtImportResolvers {
  let cssResolve: ResolveIdFn | undefined
  let sassResolve: ResolveIdFn | undefined
  let lessResolve: ResolveIdFn | undefined
  return {
    get css() {
      return (cssResolve ??= createBackCompatIdResolver(config, {
        extensions: ['.css'],
        mainFields: ['style'],
        conditions: ['style', DEV_PROD_CONDITION],
        tryIndex: false,
        preferRelative: true,
        // Avoid automatic externalization when resolving CSS imports.
        // A regexp preserves the default handling of Node.js built-ins.
        noExternal: [/./],
      }))
    },

    get sass() {
      if (!sassResolve) {
        const resolver = createBackCompatIdResolver(config, {
          extensions: ['.scss', '.sass', '.css'],
          mainFields: ['sass', 'style'],
          conditions: ['sass', 'style', DEV_PROD_CONDITION],
          tryIndex: true,
          tryPrefix: '_',
          preferRelative: true,
          skipMainField: true,
          noExternal: [/./],
        })
        sassResolve = async (...args) => {
          // the modern API calls `canonicalize` with resolved file URLs
          // for relative URLs before raw specifiers
          if (args[1].startsWith('file://')) {
            args[1] = fileURLToPath(args[1], {
              windows:
                // file:///foo cannot be converted to path with windows mode
                isWindows && !fileURLWithWindowsDriveRE.test(args[1])
                  ? false
                  : undefined,
            })
          }
          return resolver(...args)
        }
      }
      return sassResolve
    },

    get less() {
      return (lessResolve ??= createBackCompatIdResolver(config, {
        extensions: ['.less', '.css'],
        mainFields: ['less', 'style'],
        conditions: ['less', 'style', DEV_PROD_CONDITION],
        tryIndex: false,
        preferRelative: true,
        noExternal: [/./],
      }))
    },
  }
}

function getCssResolversKeys(
  resolvers: CSSAtImportResolvers,
): Array<keyof CSSAtImportResolvers> {
  return Object.keys(resolvers) as unknown as Array<keyof CSSAtImportResolvers>
}

async function compileCSSPreprocessors(
  environment: PartialEnvironment,
  id: string,
  lang: PreprocessLang,
  code: string,
  workerController: PreprocessorWorkerController,
): Promise<{
  code: string
  map?: ExistingRawSourceMap | { mappings: '' }
  deps?: Set<string>
}> {
  const { config } = environment
  const { preprocessorOptions } = config.css
  const atImportResolvers = getAtImportResolvers(
    environment.getTopLevelConfig(),
  )
  const opts = {
    ...(preprocessorOptions && preprocessorOptions[lang]),
    // important: set this for relative import resolving
    filename: cleanUrl(id),
    enableSourcemap: config.dev.sourcemap.css,
  }

  const preProcessor = workerController[lang]
  const preprocessResult = await preProcessor(
    environment,
    code,
    config.root,
    opts,
    atImportResolvers,
  )
  if (preprocessResult.error) {
    throw preprocessResult.error
  }

  let deps: Set<string> | undefined
  if (preprocessResult.deps.length > 0) {
    const normalizedFilename = normalizePath(opts.filename)
    // sometimes sass registers the file itself as a dep
    deps = new Set(
      [...preprocessResult.deps].filter(
        (dep) => normalizePath(dep) !== normalizedFilename,
      ),
    )
  }

  return {
    code: preprocessResult.code,
    map: combineSourcemapsIfExists(
      opts.filename,
      preprocessResult.map,
      preprocessResult.additionalMap,
    ),
    deps,
  }
}

const configToAtImportResolvers = new WeakMap<
  ResolvedConfig,
  CSSAtImportResolvers
>()
function getAtImportResolvers(config: ResolvedConfig) {
  let atImportResolvers = configToAtImportResolvers.get(config)
  if (!atImportResolvers) {
    atImportResolvers = createCSSResolvers(config)
    configToAtImportResolvers.set(config, atImportResolvers)
  }
  return atImportResolvers
}

async function compileCSS(
  environment: PartialEnvironment,
  id: string,
  code: string,
  workerController: PreprocessorWorkerController,
  urlResolver?: CssUrlResolver,
  moduleMode: CSSModuleMode = { link: false, loaded: new Map(), css: [] },
): Promise<{
  code: string
  map?: SourceMapInput
  modules?: Record<string, string>
  references?: CSSModuleReferences
  deps?: Set<string>
}> {
  const { config } = environment
  const lang = CSS_LANGS_RE.exec(id)?.[1] as CssLang | undefined
  const deps = new Set<string>()

  // pre-processors: sass etc.
  let preprocessorMap: ExistingRawSourceMap | { mappings: '' } | undefined
  if (isPreProcessor(lang)) {
    const preprocessorResult = await compileCSSPreprocessors(
      environment,
      id,
      lang,
      code,
      workerController,
    )
    code = preprocessorResult.code
    preprocessorMap = preprocessorResult.map
    preprocessorResult.deps?.forEach((dep) => deps.add(dep))
  } else if (lang === 'sss' && config.css.transformer === 'lightningcss') {
    const sssResult = await transformSugarSS(environment, id, code)
    code = sssResult.code
    preprocessorMap = sssResult.map
  }

  const transformResult = await (config.css.transformer === 'lightningcss'
    ? compileLightningCSS(
        environment,
        id,
        code,
        deps,
        workerController,
        urlResolver,
      )
    : compilePostCSS(
        environment,
        id,
        code,
        deps,
        lang,
        workerController,
        urlResolver,
        moduleMode,
      ))

  const resolvedCode = (transformResult?.code ?? code).replace(
    cssLocalFragmentRE,
    (matched, _quote: string, fragment: string) =>
      // Preserve generated positions in the existing sourcemap.
      Buffer.from(fragment, 'hex')
        .toString('utf-8')
        .replace(/\\(?:\r\n|[\n\r\f])/g, '')
        .padEnd(matched.length),
  )

  if (!transformResult) {
    return {
      code: resolvedCode,
      map: config.dev.sourcemap.css ? preprocessorMap : { mappings: '' },
      deps,
    }
  }

  return {
    ...transformResult,
    code: resolvedCode,
    map: config.dev.sourcemap.css
      ? combineSourcemapsIfExists(
          cleanUrl(id),
          typeof transformResult.map === 'string'
            ? JSON.parse(transformResult.map)
            : transformResult.map,
          preprocessorMap,
        )
      : { mappings: '' },
    deps,
  }
}

async function compilePostCSS(
  environment: PartialEnvironment,
  id: string,
  code: string,
  deps: Set<string>,
  lang: CssLang | undefined,
  workerController: PreprocessorWorkerController,
  urlResolver: CssUrlResolver | undefined,
  moduleMode: CSSModuleMode,
): Promise<
  | {
      code: string
      map?: Exclude<SourceMapInput, string>
      modules?: Record<string, string>
      references?: CSSModuleReferences
    }
  | undefined
> {
  const { config } = environment
  const { modules: modulesOptions } = config.css
  const isModule = modulesOptions !== false && cssModuleRE.test(id)
  // although at serve time it can work without processing, we do need to
  // crawl them in order to register watch dependencies.
  const needInlineImport = code.includes('@import')
  const hasUrl = cssUrlRE.test(code) || cssImageSetRE.test(code)
  const postcssConfig = await resolvePostcssConfig(
    environment.getTopLevelConfig(),
  )

  // postcss processing is not needed
  if (
    lang !== 'sss' &&
    !postcssConfig &&
    !isModule &&
    !needInlineImport &&
    !hasUrl
  ) {
    return
  }

  // postcss
  const atImportResolvers = getAtImportResolvers(
    environment.getTopLevelConfig(),
  )
  const postcssPlugins = postcssConfig?.plugins.slice() ?? []

  if (needInlineImport) {
    postcssPlugins.unshift(
      (await importPostcssImport()).default({
        async resolve(id, basedir, _importOptions, atRule) {
          const publicFile = checkPublicFile(
            id,
            environment.getTopLevelConfig(),
          )
          if (publicFile) {
            return publicFile
          }

          const resolved = await atImportResolvers.css(
            environment,
            id,
            // The `source` is only absent for an `@import` injected by another plugin
            // (a node with no source), in which case the resolver falls back to
            // the project root.
            atRule.source?.input.file,
          )

          if (resolved) {
            return path.resolve(resolved)
          }

          // postcss-import falls back to `resolve` dep if this is unresolved,
          // but we've shimmed to remove the `resolve` dep to cut on bundle size.
          // warn here to provide a better error message.
          if (!path.isAbsolute(id)) {
            environment.logger.error(
              colors.red(
                `Unable to resolve \`@import "${id}"\` from ${basedir}`,
              ),
            )
          }

          return id
        },
        async load(id) {
          const code = await fs.promises.readFile(id, 'utf-8')
          const lang = CSS_LANGS_RE.exec(id)?.[1] as CssLang | undefined
          if (isPreProcessor(lang)) {
            const result = await compileCSSPreprocessors(
              environment,
              id,
              lang,
              code,
              workerController,
            )
            result.deps?.forEach((dep) => deps.add(dep))
            // TODO: support source map
            return result.code
          }
          return code
        },
        nameLayer(index) {
          return `vite--anon-layer-${getHash(id)}-${index}`
        },
      }),
    )
  }

  if (
    urlResolver &&
    // when a postcss plugin is used (including the internal postcss plugins),
    // we need to add this plugin regardless of whether
    // this file contains url() or image-set(),
    // because we don't know the content injected by those plugins
    (postcssPlugins.length > 0 || isModule || hasUrl)
  ) {
    postcssPlugins.push(
      UrlRewritePostcssPlugin({
        resolver: urlResolver,
        deps,
        logger: environment.logger,
      }),
    )
  }

  const cssModule = isModule
    ? await createCSSModulePlugins(
        environment,
        id,
        deps,
        workerController,
        urlResolver,
        moduleMode,
      )
    : undefined
  if (cssModule) postcssPlugins.unshift(...cssModule.plugins)

  const postcssOptions = postcssConfig?.options ?? {}
  const postcssParser =
    lang === 'sss' ? await loadSss(config.root) : postcssOptions.parser

  if (!postcssPlugins.length && !postcssParser) {
    return
  }

  const result = await runPostCSS(
    id,
    code,
    postcssPlugins,
    { ...postcssOptions, parser: postcssParser },
    deps,
    environment.logger,
    config.dev.sourcemap.css,
  )
  return cssModule ? cssModule.finish(result) : result
}

type CSSModuleMode =
  /** other CSS modules are imported by the generated JS */
  | { link: true }
  /** the CSS and the exports of other CSS modules are included in the result */
  | {
      link: false
      /** exports of every module that is included, before `localsConvention` */
      loaded: Map<string, Record<string, string>>
      css: string[]
    }

/**
 * `postcss-modules` copies the files that are composed from into the result.
 * With the loader here it refers to them instead, so that they are only
 * included when the result has to be complete.
 */
async function createCSSModulePlugins(
  environment: PartialEnvironment,
  id: string,
  deps: Set<string>,
  workerController: PreprocessorWorkerController,
  urlResolver: CssUrlResolver | undefined,
  mode: CSSModuleMode,
) {
  const { config } = environment
  const options: CSSModulesOptions = config.css.modules || {}
  const { getJSON, localsConvention } = options
  const resolvers = getAtImportResolvers(environment.getTopLevelConfig())
  const included: Exclude<CSSModuleMode, { link: true }> = mode.link
    ? { link: false, loaded: new Map(), css: [] }
    : mode
  const isIncluded = included.loaded.has(path.resolve(cleanUrl(id)))
  // these are called with the names that other files export
  const needsComplete = !!getJSON || typeof localsConvention === 'function'

  const files = new Set<string>()
  const names: Array<{ file: string; name: string }> = []
  let modules: Record<string, string> = {}

  const resolve = async (from: string, importer: string) => {
    for (const key of getCssResolversKeys(resolvers)) {
      const resolved = await resolvers[key](environment, from, importer)
      if (resolved) return path.resolve(resolved)
    }
    throw new Error(`Unable to resolve "${from}" from ${importer}`)
  }
  const load = async (file: string): Promise<Record<string, string>> => {
    const loaded = included.loaded.get(file)
    if (loaded) return loaded
    // set before it is compiled so that cycles end
    included.loaded.set(file, {})
    deps.add(normalizePath(file))
    const result = await compileCSS(
      environment,
      toCSSModuleId(file),
      await fsp.readFile(file, 'utf-8'),
      workerController,
      urlResolver,
      included,
    )
    result.deps?.forEach((dep) => deps.add(dep))
    included.css.push(result.code)
    included.loaded.set(file, result.modules!)
    return result.modules!
  }
  /** replaces the references to files that are loaded */
  const complete = (text: string, only?: string) =>
    text.replace(cssModuleReferenceRE, (reference, i) => {
      const { file, name } = names[i]
      return only && file !== only
        ? reference
        : included.loaded.get(file)![name]
    })

  // `postcss-modules` fetches in parallel, but the order has to be stable
  let queue: Promise<unknown> = Promise.resolve()
  const fetch = (from: string, importer: string) => {
    const fetched = queue.then(async () => {
      const file = await resolve(from, cleanUrl(importer))
      if (!mode.link) return load(file)
      files.add(file)
      if (needsComplete) await load(file)
      return new Proxy({} as Record<string, string>, {
        get: (_, name) =>
          `__VITE_CSS_MODULE_${names.push({ file, name: String(name) }) - 1}__`,
      })
    })
    queue = fetched
    return fetched
  }

  const modulesPlugin = (await importPostcssModules()).default({
    Loader: class {
      fetch = fetch
    } as any,
    ...options,
    localsConvention: isIncluded
      ? undefined
      : typeof localsConvention === 'function'
        ? (name, value, file) => localsConvention(name, complete(value), file)
        : localsConvention,
    getJSON(cssFileName, json, outputFileName) {
      modules = json
      if (getJSON && !isIncluded) {
        const completeJSON = Object.fromEntries(
          Object.entries(json).map(([name, value]) => [name, complete(value)]),
        )
        getJSON(cssFileName, completeJSON, outputFileName!)
      }
    },
  })

  // references that are left in the CSS come from `@value`
  const valuesPlugin: PostCSS.Plugin = {
    postcssPlugin: 'vite-css-module-values',
    async OnceExit(root) {
      if (!names.length) return
      const update = (fn: (text: string) => string) =>
        root.walk((node: any) => {
          for (const key of ['selector', 'params', 'prop', 'value']) {
            if (node[key]?.includes?.('__VITE_CSS_MODULE_')) {
              node[key] = fn(node[key])
            }
          }
        })
      const used = new Set<string>()
      update((text) => {
        for (const [, i] of text.matchAll(cssModuleReferenceRE)) {
          used.add(names[+i].file)
        }
        return text
      })
      if (!used.size) return
      for (const file of used) await load(file)
      update((text) => complete(text))
    },
  }

  const finish = async (result: {
    code: string
    map?: Exclude<SourceMapInput, string>
  }) => {
    if (!mode.link) {
      if (isIncluded || !mode.css.length) return { ...result, modules }
      const s = new MagicString(result.code)
      s.prepend(mode.css.join('\n') + '\n')
      return {
        code: s.toString(),
        map: config.dev.sourcemap.css
          ? combineSourcemapsIfExists(
              cleanUrl(id),
              s.generateMap({
                source: cleanUrl(id),
                includeContent: true,
                hires: 'boundary',
              }) as ExistingRawSourceMap,
              result.map as any,
            )
          : result.map,
        modules,
      }
    }

    const references: CSSModuleReferences = { imports: [], names: [] }
    const importIndexes = new Map<string, number>()
    for (const file of files) {
      const values = Object.values(modules)
      // Class names come after the name of the class that composes them, so a
      // reference on its own is a value. Its file is not needed for a class.
      const isValueFile =
        values.some(
          (v) => names[+(loneReferenceRE.exec(v)?.[1] ?? -1)]?.file === file,
        ) ||
        !values.some((v) =>
          [...v.matchAll(cssModuleReferenceRE)].some(
            ([, i]) => names[+i].file === file,
          ),
        )
      if (isValueFile) {
        await load(file)
        // files that only define values have no rules left
        if (!included.css.some((css) => css.trim())) {
          for (const name in modules) {
            modules[name] = complete(modules[name], file)
          }
          continue
        }
      }
      const id =
        isValueFile && environment.config.isBundled
          ? file + sideEffectsModuleQuery
          : toCSSModuleId(file)
      importIndexes.set(file, references.imports.push(normalizePath(id)) - 1)
    }
    references.names = names.map(({ file, name }) => ({
      importIndex: importIndexes.get(file) ?? -1,
      key: toExportKey(
        localsConvention,
        name,
        included.loaded.get(file)?.[name] ?? '',
        file,
      ),
    }))
    return { ...result, modules, references }
  }

  return { plugins: [modulesPlugin, valuesPlugin], finish }
}

function toCSSModuleId(file: string): string {
  return isModuleCSSRequest(file) ? file : file + composedModuleQuery
}

/** The name that a CSS module exports for a class or value. */
function toExportKey(
  convention: CSSModulesOptions['localsConvention'],
  name: string,
  value: string,
  file: string,
): string {
  if (typeof convention === 'function') {
    return [convention(name, value, file)].flat()[0]
  }
  if (convention === 'camelCaseOnly') return camelCase(name)
  if (convention === 'dashesOnly') {
    return name.replace(/-+(\w)/g, (_, char) => char.toUpperCase())
  }
  return name
}

async function transformSugarSS(
  environment: PartialEnvironment,
  id: string,
  code: string,
) {
  const { config } = environment

  const sssParser = await loadSss(config.root)
  const result = await runPostCSS(
    id,
    code,
    [],
    { parser: sssParser },
    undefined,
    environment.logger,
    config.dev.sourcemap.css,
  )
  return result
}

async function runPostCSS(
  id: string,
  code: string,
  plugins: PostCSS.AcceptedPlugin[],
  options: PostCSS.ProcessOptions,
  deps: Set<string> | undefined,
  logger: Logger,
  enableSourcemap: boolean,
) {
  let postcssResult: PostCSS.Result
  try {
    const source = composedModuleQueryRE.test(id)
      ? cleanUrl(id)
      : removeDirectQuery(id)
    const postcss = await importPostcss()

    // postcss is an unbundled dep and should be lazy imported
    postcssResult = await postcss.default(plugins).process(code, {
      ...options,
      to: source,
      from: source,
      ...(enableSourcemap
        ? {
            map: {
              inline: false,
              annotation: false,
              // postcss may return virtual files
              // we cannot obtain content of them, so this needs to be enabled
              sourcesContent: true,
              // when "prev: preprocessorMap", the result map may include duplicate filename in `postcssResult.map.sources`
              // prev: preprocessorMap,
            },
          }
        : {}),
    })

    // record CSS dependencies from @imports
    for (const message of postcssResult.messages) {
      if (message.type === 'dependency') {
        deps?.add(normalizePath(message.file as string))
      } else if (message.type === 'dir-dependency') {
        // https://github.com/postcss/postcss/blob/main/docs/guidelines/plugin.md#3-dependencies
        const { dir, glob: globPattern = '**' } = message
        const files = globSync(globPattern, {
          absolute: true,
          cwd: path.resolve(path.dirname(id), dir),
          expandDirectories: false,
          ignore: ['**/node_modules/**'],
        })
        for (let i = 0; i < files.length; i++) {
          deps?.add(files[i])
        }
      } else if (message.type === 'warning') {
        const warning = message as PostCSS.Warning
        let msg = `[vite:css][postcss] ${warning.text}`
        msg += `\n${generateCodeFrame(
          code,
          {
            line: warning.line,
            column: warning.column - 1, // 1-based
          },
          warning.endLine !== undefined && warning.endColumn !== undefined
            ? {
                line: warning.endLine,
                column: warning.endColumn - 1, // 1-based
              }
            : undefined,
        )}`
        logger.warn(colors.yellow(msg))
      }
    }
  } catch (e) {
    e.message = `[postcss] ${e.message}`
    e.code = code
    e.loc = {
      file: e.file,
      line: e.line,
      column: e.column - 1, // 1-based
    }
    throw e
  }

  if (!enableSourcemap) {
    return {
      code: postcssResult.css,
      map: { mappings: '' as const },
    }
  }

  const rawPostcssMap = postcssResult.map.toJSON()
  const postcssMap = await formatPostcssSourceMap(
    // version property of rawPostcssMap is declared as string
    // but actually it is a number
    rawPostcssMap as Omit<RawSourceMap, 'version'> as ExistingRawSourceMap,
    cleanUrl(id),
  )

  return {
    code: postcssResult.css,
    map: postcssMap,
  }
}

function createCachedImport<T>(imp: () => Promise<T>): () => T | Promise<T> {
  let cached: T | Promise<T>
  return () => {
    if (!cached) {
      cached = imp().then((module) => {
        cached = module
        return module
      })
    }
    return cached
  }
}
const importPostcssImport = createCachedImport(() => import('postcss-import'))
const importPostcssModules = createCachedImport(() => import('postcss-modules'))
const importPostcss = createCachedImport(() => import('postcss'))

const preprocessorWorkerControllerCache = new WeakMap<
  ResolvedConfig,
  PreprocessorWorkerController
>()
let alwaysFakeWorkerWorkerControllerCache:
  | PreprocessorWorkerController
  | undefined

export interface PreprocessCSSResult {
  code: string
  map?: SourceMapInput
  modules?: Record<string, string>
  deps?: Set<string>
}

/**
 * @experimental
 */
export async function preprocessCSS(
  code: string,
  filename: string,
  config: ResolvedConfig,
): Promise<PreprocessCSSResult> {
  let workerController = preprocessorWorkerControllerCache.get(config)

  if (!workerController) {
    // if workerController doesn't exist, create a workerController that always uses fake workers
    // because fake workers doesn't require calling `.close` unlike real workers
    alwaysFakeWorkerWorkerControllerCache ||=
      createPreprocessorWorkerController(0)
    workerController = alwaysFakeWorkerWorkerControllerCache
  }

  // `preprocessCSS` is hardcoded to use the client environment.
  // Since CSS is usually only consumed by the client, and the server builds need to match
  // the client asset chunk name to deduplicate the link reference, this may be fine in most
  // cases. We should revisit in the future if there's a case to preprocess CSS based on a
  // different environment instance.
  const environment: PartialEnvironment = new PartialEnvironment(
    'client',
    config,
  )

  return await compileCSS(environment, filename, code, workerController)
}

export async function formatPostcssSourceMap(
  rawMap: ExistingRawSourceMap,
  file: string,
): Promise<ExistingRawSourceMap> {
  const inputFileDir = path.dirname(file)

  // Note: the real `Sourcemap#sources` maybe `null`, but rollup typing is not handle it.
  const sources = rawMap.sources!.map((source) => {
    const cleanSource = cleanUrl(decodeURIComponent(source!))

    // postcss virtual files
    if (cleanSource[0] === '<' && cleanSource.endsWith('>')) {
      return `\0${cleanSource}`
    }

    return normalizePath(path.resolve(inputFileDir, cleanSource))
  })

  return {
    file,
    mappings: rawMap.mappings,
    names: rawMap.names,
    sources,
    sourcesContent: rawMap.sourcesContent,
    version: rawMap.version,
  }
}

function combineSourcemapsIfExists(
  filename: string,
  map1: ExistingRawSourceMap | { mappings: '' } | undefined,
  map2: ExistingRawSourceMap | { mappings: '' } | undefined,
): ExistingRawSourceMap | { mappings: '' } | undefined {
  if (!map1 || !map2) {
    return map1
  }
  if (map1.mappings === '' || map2.mappings === '') {
    return { mappings: '' }
  }
  return combineSourcemaps(filename, [
    // type of version property of ExistingRawSourceMap is number
    // but it is always 3
    map1 as RawSourceMap,
    map2 as RawSourceMap,
  ]) as ExistingRawSourceMap
}

const viteHashUpdateMarker = '/*$vite$:1*/'
const viteHashUpdateMarkerRE = /\/\*\$vite\$:\d+\*\//

async function finalizeCss(css: string, config: ResolvedConfig) {
  // hoist external @imports and @charset to the top of the CSS chunk per spec (#1845 and #6333)
  if (css.includes('@import') || css.includes('@charset')) {
    css = hoistAtRules(css)
  }
  if (config.build.cssMinify) {
    css = await minifyCSS(css, config, false)
  }
  if (!css.trim()) return ''
  // inject an additional string to generate a different hash for https://github.com/vitejs/vite/issues/18038
  //
  // pre-5.4.3, we generated CSS link tags without crossorigin attribute and generated an hash without
  // this string
  // in 5.4.3, we added crossorigin attribute to the generated CSS link tags but that made chromium browsers
  // to block the CSSs from loading due to chromium's weird behavior
  // (https://www.hacksoft.io/blog/handle-images-cors-error-in-chrome, https://issues.chromium.org/issues/40381978)
  // to avoid that happening, we inject an additional string so that a different hash is generated
  // for the same CSS content
  css += viteHashUpdateMarker
  return css
}

interface PostCSSConfigResult {
  options: PostCSS.ProcessOptions
  plugins: PostCSS.AcceptedPlugin[]
}

async function resolvePostcssConfig(
  config: ResolvedConfig,
): Promise<PostCSSConfigResult | null> {
  let result = postcssConfigCache.get(config)
  if (result !== undefined) {
    return await result
  }

  // inline postcss config via vite config
  const inlineOptions = config.css.postcss
  if (isObject(inlineOptions)) {
    const options = { ...inlineOptions }

    delete options.plugins
    result = {
      options,
      plugins: inlineOptions.plugins || [],
    }
  } else {
    const searchPath =
      typeof inlineOptions === 'string' ? inlineOptions : config.root
    const stopDir = searchForWorkspaceRoot(config.root)
    result = postcssrc({}, searchPath, { stopDir }).catch((e) => {
      if (!e.message.includes('No PostCSS Config found')) {
        if (e instanceof Error) {
          const { name, message, stack } = e
          e.name = 'Failed to load PostCSS config'
          e.message = `Failed to load PostCSS config (searchPath: ${searchPath}): [${name}] ${message}\n${stack}`
          e.stack = '' // add stack to message to retain stack
          throw e
        } else {
          throw new Error(`Failed to load PostCSS config: ${e}`)
        }
      }
      return null
    })
    // replace cached promise to result object when finished
    result.then(
      (resolved) => {
        postcssConfigCache.set(config, resolved)
      },
      () => {
        /* keep as rejected promise, will be handled later */
      },
    )
  }

  postcssConfigCache.set(config, result)
  return result
}

type CssUrlResolver = (
  url: string,
  importer?: string,
) =>
  | [url: string, id: string | undefined]
  | Promise<[url: string, id: string | undefined]>
/**
 * replace URL references
 *
 * When returning `false`, it keeps the content as-is
 */
type CssUrlReplacer = (
  unquotedUrl: string,
  rawUrl: string,
) => string | false | Promise<string | false>
// https://drafts.csswg.org/css-syntax-3/#identifier-code-point
export const cssUrlRE: RegExp =
  /(?<!@import\s+)(?<=^|[^\w\-\u0080-\uffff])url\((\s*('[^']+'|"[^"]+")\s*|(?:\\.|[^'")\\])+)\)/
export const cssDataUriRE: RegExp =
  /(?<=^|[^\w\-\u0080-\uffff])data-uri\((\s*('[^']+'|"[^"]+")\s*|[^'")]+)\)/
export const importCssRE: RegExp =
  /@import\s+(?:url\()?('[^']+\.css'|"[^"]+\.css"|[^'"\s)]+\.css)/
// Assuming a function name won't be longer than 256 chars
// eslint-disable-next-line regexp/no-unused-capturing-group -- doesn't detect asyncReplace usage
const cssImageSetRE = /(?<=image-set\()((?:[\w-]{1,256}\([^)]*\)|[^)])*)(?=\))/

const UrlRewritePostcssPlugin: PostCSS.PluginCreator<{
  resolver: CssUrlResolver
  deps: Set<string>
  logger: Logger
}> = (opts) => {
  if (!opts) {
    throw new Error('base or replace is required')
  }

  return {
    postcssPlugin: 'vite-url-rewrite',
    OnceExit(root) {
      const promises: Promise<void>[] = []
      root.walkDecls((declaration) => {
        const importer = declaration.source?.input.file
        if (!importer) {
          opts.logger.warnOnce(
            '\nA PostCSS plugin did not pass the `from` option to `postcss.parse`. ' +
              'This may cause imported assets to be incorrectly transformed. ' +
              "If you've recently added a PostCSS plugin that raised this warning, " +
              'please contact the package author to fix the issue.',
          )
        }
        const isCssUrl = cssUrlRE.test(declaration.value)
        const isCssImageSet = cssImageSetRE.test(declaration.value)
        if (isCssUrl || isCssImageSet) {
          const replacerForDeclaration = async (rawUrl: string) => {
            const [newUrl, resolvedId] = await opts.resolver(rawUrl, importer)
            if (resolvedId) {
              opts.deps.add(resolvedId)
            }
            return newUrl
          }
          if (isCssUrl && isCssImageSet) {
            promises.push(
              rewriteCssUrls(declaration.value, replacerForDeclaration)
                .then((url) => rewriteCssImageSet(url, replacerForDeclaration))
                .then((url) => {
                  declaration.value = url
                }),
            )
          } else {
            const rewriterToUse = isCssImageSet
              ? rewriteCssImageSet
              : rewriteCssUrls
            promises.push(
              rewriterToUse(declaration.value, replacerForDeclaration).then(
                (url) => {
                  declaration.value = url
                },
              ),
            )
          }
        }
      })
      if (promises.length) {
        return Promise.all(promises) as any
      }
    },
  }
}
UrlRewritePostcssPlugin.postcss = true

function rewriteCssUrls(
  css: string,
  replacer: CssUrlReplacer,
): Promise<string> {
  return asyncReplace(css, cssUrlRE, async (match) => {
    const [matched, rawUrl] = match
    return await doUrlReplace(rawUrl.trim(), matched, replacer)
  })
}

function rewriteCssDataUris(
  css: string,
  replacer: CssUrlReplacer,
): Promise<string> {
  return asyncReplace(css, cssDataUriRE, async (match) => {
    const [matched, rawUrl] = match
    return await doUrlReplace(rawUrl.trim(), matched, replacer, 'data-uri')
  })
}

function rewriteImportCss(
  css: string,
  replacer: CssUrlReplacer,
): Promise<string> {
  return asyncReplace(css, importCssRE, async (match) => {
    const [matched, rawUrl] = match
    return await doImportCSSReplace(rawUrl, matched, replacer)
  })
}

// TODO: image and cross-fade could contain a "url" that needs to be processed
// https://drafts.csswg.org/css-images-4/#image-notation
// https://drafts.csswg.org/css-images-4/#cross-fade-function
const cssNotProcessedRE = /(?:gradient|element|cross-fade|image)\(/

async function rewriteCssImageSet(
  css: string,
  replacer: CssUrlReplacer,
): Promise<string> {
  return await asyncReplace(css, cssImageSetRE, async (match) => {
    const [, rawUrl] = match
    const url = await processSrcSet(rawUrl, async ({ url }) => {
      // the url maybe url(...)
      if (cssUrlRE.test(url)) {
        return await rewriteCssUrls(url, replacer)
      }
      if (!cssNotProcessedRE.test(url)) {
        return await doUrlReplace(url, url, replacer)
      }
      return url
    })
    return url
  })
}
function skipUrlReplacer(unquotedUrl: string) {
  return (
    isExternalUrl(unquotedUrl) ||
    isDataUrl(unquotedUrl) ||
    functionCallRE.test(unquotedUrl) ||
    // skip if it is already a placeholder
    unquotedUrl.startsWith('__VITE_CSS_LOCAL_FRAGMENT__') ||
    unquotedUrl.startsWith('__VITE_ASSET__') ||
    unquotedUrl.startsWith('__VITE_PUBLIC_ASSET__')
  )
}

async function resolveCssUrl(
  resolver: ResolveIdFn,
  environment: PartialEnvironment,
  url: string,
  importer?: string,
): Promise<string | undefined> {
  try {
    return await resolver(environment, url, importer)
  } catch (e) {
    // resolve.exports has no error code for an unmatched imports specifier.
    if (
      url[0] !== '#' ||
      !(e instanceof Error) ||
      !e.message.startsWith(`Missing "${url}" specifier in "`) ||
      !e.message.endsWith('" package')
    ) {
      throw e
    }
  }
}

async function doUrlReplace(
  rawUrl: string,
  matched: string,
  replacer: CssUrlReplacer,
  funcName: string = 'url',
) {
  let wrap = ''
  const first = rawUrl[0]
  let unquotedUrl = rawUrl
  if (first === `"` || first === `'`) {
    wrap = first
    unquotedUrl = rawUrl.slice(1, -1)
  }
  if (skipUrlReplacer(unquotedUrl)) {
    return matched
  }
  //  Remove escape sequences to get the actual file name before resolving.
  unquotedUrl = unquotedUrl.replace(/\\(\W)/g, '$1')

  let newUrl = await replacer(unquotedUrl, rawUrl)
  if (newUrl === false) {
    return matched
  }

  // The new url might need wrapping even if the original did not have it, e.g.
  // if a space was added during replacement or the URL contains ")"
  if (wrap === '' && (newUrl !== encodeURI(newUrl) || newUrl.includes(')'))) {
    wrap = '"'
  }
  // If wrapping in single quotes and newUrl also contains single quotes, switch to double quotes.
  // Give preference to double quotes since SVG inlining converts double quotes to single quotes.
  if (wrap === "'" && newUrl.includes("'")) {
    wrap = '"'
  }
  // Escape double quotes if they exist (they also tend to be rarer than single quotes)
  if (wrap === '"' && newUrl.includes('"')) {
    newUrl = newUrl.replace(nonEscapedDoubleQuoteRe, '\\"')
  }
  return `${funcName}(${wrap}${newUrl}${wrap})`
}

async function doImportCSSReplace(
  rawUrl: string,
  matched: string,
  replacer: CssUrlReplacer,
) {
  let wrap = ''
  const first = rawUrl[0]
  let unquotedUrl = rawUrl
  if (first === `"` || first === `'`) {
    wrap = first
    unquotedUrl = rawUrl.slice(1, -1)
  }
  if (skipUrlReplacer(unquotedUrl)) {
    return matched
  }

  const newUrl = await replacer(unquotedUrl, rawUrl)
  if (newUrl === false) {
    return matched
  }

  const prefix = matched.includes('url(') ? 'url(' : ''
  return `@import ${prefix}${wrap}${newUrl}${wrap}`
}

async function minifyCSS(
  css: string,
  config: ResolvedConfig,
  inlined: boolean,
  filename: string = defaultCssBundleName,
) {
  // We want inlined CSS to not end with a linebreak, while ensuring that
  // regular CSS assets do end with a linebreak.
  // See https://github.com/vitejs/vite/pull/13893#issuecomment-1678628198

  if (config.build.cssMinify === 'esbuild') {
    const { transform, formatMessages } = await importEsbuild()
    try {
      const { code, warnings } = await transform(css, {
        loader: 'css',
        target: config.build.cssTarget || undefined,
        sourcefile: filename,
        ...resolveMinifyCssEsbuildOptions(config.esbuild || {}),
      })
      if (warnings.length) {
        const msgs = await formatMessages(warnings, { kind: 'warning' })
        config.logger.warn(
          colors.yellow(`[esbuild css minify]\n${msgs.join('\n')}`),
        )
      }
      // esbuild output does return a linebreak at the end
      return inlined ? code.trimEnd() : code
    } catch (e) {
      if (e.errors) {
        e.message = '[esbuild css minify] ' + e.message
        const msgs = await formatMessages(e.errors, { kind: 'error' })
        e.frame = '\n' + msgs.join('\n')
        e.loc = e.errors[0].location
      }
      throw e
    }
  }

  try {
    const { code, warnings } = (await importLightningCSS()).transform({
      ...config.css.lightningcss,
      targets: convertTargets(config.build.cssTarget),
      filename,
      code: Buffer.from(css),
      minify: true,
      // the transforms should run in `compileLightningCSS` step
      cssModules: undefined,
      visitor: undefined,
      customAtRules: undefined,
    })

    for (const warning of warnings) {
      let msg = `[lightningcss minify] ${warning.message}`
      msg += `\n${generateCodeFrame(css, {
        line: warning.loc.line,
        column: warning.loc.column - 1, // 1-based
      })}`
      config.logger.warn(colors.yellow(msg))
    }

    // NodeJS res.code = Buffer
    // Deno res.code = Uint8Array
    // For correct decode compiled css need to use TextDecoder
    // LightningCSS output does not return a linebreak at the end
    return decoder.decode(code) + (inlined ? '' : '\n')
  } catch (e) {
    e.message = `[lightningcss minify] ${e.message}`
    const friendlyMessage = getLightningCssErrorMessageForIeSyntaxes(css)
    if (friendlyMessage) {
      e.message += friendlyMessage
    }

    if (e.loc) {
      e.loc = {
        line: e.loc.line,
        column: e.loc.column - 1, // 1-based
      }
      e.frame = generateCodeFrame(css, e.loc)
    }
    throw e
  }
}

function resolveMinifyCssEsbuildOptions(
  options: ESBuildOptions,
): EsbuildTransformOptions {
  const base: EsbuildTransformOptions = {
    charset: options.charset,
    logLevel: options.logLevel,
    logLimit: options.logLimit,
    logOverride: options.logOverride,
    legalComments: options.legalComments,
  }

  if (
    options.minifyIdentifiers != null ||
    options.minifySyntax != null ||
    options.minifyWhitespace != null
  ) {
    return {
      ...base,
      minifyIdentifiers: options.minifyIdentifiers ?? true,
      minifySyntax: options.minifySyntax ?? true,
      minifyWhitespace: options.minifyWhitespace ?? true,
    }
  } else {
    return { ...base, minify: true }
  }
}

const atImportRE =
  /@import(?:\s*(?:url\([^)]*\)|"(?:[^"]|(?<=\\)")*"|'(?:[^']|(?<=\\)')*').*?|[^;]*);/g
const atCharsetRE =
  /@charset(?:\s*(?:"(?:[^"]|(?<=\\)")*"|'(?:[^']|(?<=\\)')*').*?|[^;]*);/g

export function hoistAtRules(css: string): string {
  const s = new MagicString(css)
  const cleanCss = emptyCssComments(css)
  let match: RegExpExecArray | null

  // #1845
  // CSS @import can only appear at top of the file. We need to hoist all @import
  // to top when multiple files are concatenated.
  // match until semicolon that's not in quotes
  atImportRE.lastIndex = 0
  while ((match = atImportRE.exec(cleanCss))) {
    s.remove(match.index, match.index + match[0].length)
    // Use `appendLeft` instead of `prepend` to preserve original @import order
    s.appendLeft(0, match[0])
  }

  // #6333
  // CSS @charset must be the top-first in the file, hoist the first to top
  atCharsetRE.lastIndex = 0
  let foundCharset = false
  while ((match = atCharsetRE.exec(cleanCss))) {
    s.remove(match.index, match.index + match[0].length)
    if (!foundCharset) {
      s.prepend(match[0])
      foundCharset = true
    }
  }

  return s.toString()
}

// Preprocessor support. This logic is largely replicated from @vue/compiler-sfc

type PreprocessorAdditionalDataResult =
  | string
  | { content: string; map?: ExistingRawSourceMap }

type PreprocessorAdditionalData =
  | string
  | ((
      source: string,
      filename: string,
    ) =>
      | PreprocessorAdditionalDataResult
      | Promise<PreprocessorAdditionalDataResult>)

export type SassPreprocessorOptions = {
  additionalData?: PreprocessorAdditionalData
} & SassModernPreprocessBaseOptions

export type LessPreprocessorOptions = {
  additionalData?: PreprocessorAdditionalData
} & LessPreprocessorBaseOptions

export type StylusPreprocessorOptions = {
  additionalData?: PreprocessorAdditionalData
} & StylusPreprocessorBaseOptions

type StylePreprocessorInternalOptions = {
  maxWorkers?: number | true
  filename: string
  enableSourcemap: boolean
}

type SassStylePreprocessorInternalOptions = StylePreprocessorInternalOptions &
  SassPreprocessorOptions

type LessStylePreprocessorInternalOptions = StylePreprocessorInternalOptions &
  LessPreprocessorOptions

type StylusStylePreprocessorInternalOptions = StylePreprocessorInternalOptions &
  StylusPreprocessorOptions

type StylePreprocessor<Options extends StylePreprocessorInternalOptions> = {
  process: (
    environment: PartialEnvironment,
    source: string,
    root: string,
    options: Options,
    resolvers: CSSAtImportResolvers,
  ) => StylePreprocessorResults | Promise<StylePreprocessorResults>
  close: () => void | Promise<void>
}

export interface StylePreprocessorResults {
  code: string
  map?: ExistingRawSourceMap | undefined
  additionalMap?: ExistingRawSourceMap | undefined
  error?: RollupError
  deps: string[]
}

const loadedPreprocessorPath: Partial<
  Record<PreprocessLang | PostCssDialectLang | 'sass-embedded', string>
> = {}

function loadPreprocessorPath(
  lang: PreprocessLang | PostCssDialectLang | 'sass-embedded',
  root: string,
): string {
  const cached = loadedPreprocessorPath[lang]
  if (cached) {
    return cached
  }

  // Try resolve from project root first, then the current vite installation path
  const resolved =
    nodeResolveWithVite(lang, undefined, { root }) ??
    nodeResolveWithVite(lang, _dirname, { root })
  if (resolved) return (loadedPreprocessorPath[lang] = resolved)

  // Error if we can't find the preprocessor
  const installCommand = getPackageManagerCommand('install')
  throw new Error(
    `Preprocessor dependency "${lang}" not found. Did you install it? Try \`${installCommand} -D ${lang}\`.`,
  )
}

function loadSassPackage(
  root: string,
  skipEmbedded = false,
): {
  name: 'sass' | 'sass-embedded'
  path: string
} {
  // try sass-embedded before sass, unless skipEmbedded is true
  if (!skipEmbedded) {
    try {
      const path = loadPreprocessorPath('sass-embedded', root)
      return { name: 'sass-embedded', path }
    } catch (e1) {
      try {
        const path = loadPreprocessorPath(PreprocessLang.sass, root)
        return { name: 'sass', path }
      } catch {
        throw e1
      }
    }
  }

  // skip sass-embedded and try sass directly
  const path = loadPreprocessorPath(PreprocessLang.sass, root)
  return { name: 'sass', path }
}

let cachedSss: PostCSS.Syntax | Promise<PostCSS.Syntax>
async function loadSss(root: string): Promise<PostCSS.Syntax> {
  if (!cachedSss) {
    cachedSss = (async () => {
      const sssPath = loadPreprocessorPath(PostCssDialectLang.sss, root)
      const resolved = (await import(pathToFileURL(sssPath).href)).default
      return (cachedSss = resolved)
    })()
  }
  return cachedSss
}

declare const window: unknown
declare const location: { href: string } | undefined

// in unix, scss might append `location.href` in environments that shim `location`
// see https://github.com/sass/dart-sass/issues/710
function cleanScssBugUrl(url: string) {
  if (
    // check bug via `window` and `location` global
    typeof window !== 'undefined' &&
    typeof location !== 'undefined' &&
    typeof location.href === 'string'
  ) {
    const prefix = location.href.replace(/\/$/, '')
    return url.replace(prefix, '')
  } else {
    return url
  }
}

// #region Sass
// .scss/.sass processor
const makeScssWorker = (
  environment: PartialEnvironment,
  resolvers: CSSAtImportResolvers,
  sassPath: string,
  _maxWorkers: number | undefined,
) => {
  const importSass = createCachedImport<typeof Sass>(() => import(sassPath))
  let compilerPromise: Promise<Sass.AsyncCompiler> | undefined

  // we use the compiler api provided by sass
  // instead of creating a worker pool on our own
  type WorkerType = InstanceType<
    typeof WorkerWithFallback<
      [
        data: string,
        // additionalData can a function that is not cloneable but it won't be used
        options: SassStylePreprocessorInternalOptions & {
          additionalData: undefined
        },
      ],
      ScssWorkerResult
    >
  >

  const worker: WorkerType = {
    async run(data, options) {
      const sass = await importSass()
      compilerPromise ??= sass.initAsyncCompiler()
      const compiler = await compilerPromise

      const sassOptions = { ...options } as Sass.StringOptions<'async'>
      sassOptions.url = pathToFileURL(options.filename)
      sassOptions.sourceMap = options.enableSourcemap

      const skipRebaseUrls = (unquotedUrl: string, rawUrl: string) => {
        const isQuoted = rawUrl[0] === '"' || rawUrl[0] === "'"
        // matches `url($foo)`
        if (!isQuoted && unquotedUrl[0] === '$') {
          return true
        }
        // matches `url(#{foo})` and `url('#{foo}')`
        return unquotedUrl.startsWith('#{')
      }

      const internalImporter: Sass.Importer<'async'> = {
        async canonicalize(url, context) {
          const importer = context.containingUrl
            ? fileURLToPath(context.containingUrl)
            : options.filename
          const resolved = await resolvers.sass(
            environment,
            url,
            cleanScssBugUrl(importer),
          )
          if (
            resolved &&
            (resolved.endsWith('.css') ||
              resolved.endsWith('.scss') ||
              resolved.endsWith('.sass'))
          ) {
            return pathToFileURL(resolved)
          }
          return null
        },
        async load(canonicalUrl) {
          const ext = path.extname(canonicalUrl.pathname)
          let syntax: Sass.Syntax = 'scss'
          if (ext === '.sass') {
            syntax = 'indented'
          } else if (ext === '.css') {
            syntax = 'css'
          }
          const result = await rebaseUrls(
            environment,
            fileURLToPath(canonicalUrl),
            options.filename,
            resolvers.sass,
            skipRebaseUrls,
          )
          const contents =
            result.contents ?? (await fsp.readFile(result.file, 'utf-8'))
          return { contents, syntax, sourceMapUrl: canonicalUrl }
        },
      }
      sassOptions.importers = [
        ...(sassOptions.importers ?? []),
        internalImporter,
      ]
      sassOptions.importer ??= internalImporter

      const result = await compiler.compileStringAsync(data, sassOptions)
      return {
        css: result.css,
        map: result.sourceMap ? JSON.stringify(result.sourceMap) : undefined,
        stats: {
          includedFiles: result.loadedUrls
            .filter((url) => url.protocol === 'file:')
            .map((url) => fileURLToPath(url)),
        },
      } satisfies ScssWorkerResult
    },
    async stop() {
      const compiler = await compilerPromise
      await compiler?.dispose()
      compilerPromise = undefined
    },
  }

  return worker
}

type ScssWorkerResult = {
  css: string
  map?: string | undefined
  stats: { includedFiles: string[] }
}

const scssProcessor = (
  maxWorkers: number | undefined,
): StylePreprocessor<SassStylePreprocessorInternalOptions> => {
  let worker: ReturnType<typeof makeScssWorker> | undefined
  let failedSassEmbedded: boolean | undefined
  const normalizedErrors = new WeakSet<Error>()

  return {
    async close() {
      await worker?.stop()
    },
    async process(environment, source, root, options, resolvers) {
      let sassPackage = loadSassPackage(root, failedSassEmbedded ?? false)
      if (failedSassEmbedded === undefined) {
        failedSassEmbedded = false
        try {
          await import(sassPackage.path)
        } catch (e) {
          if (/sass-embedded-[a-z0-9]+-[a-z0-9]+/i.test(e.message)) {
            failedSassEmbedded = true
            sassPackage = loadSassPackage(root, failedSassEmbedded)
          }
        }
      }

      worker ??= makeScssWorker(
        environment,
        resolvers,
        pathToFileURL(sassPackage.path).href,
        maxWorkers,
      )

      const { content: data, map: additionalMap } = await getSource(
        source,
        options.filename,
        options.additionalData,
        options.enableSourcemap,
      )

      const optionsWithoutAdditionalData = {
        ...options,
        additionalData: undefined,
      }
      try {
        const result = await worker.run(data, optionsWithoutAdditionalData)
        const deps = result.stats.includedFiles.map((f) => cleanScssBugUrl(f))
        const map: ExistingRawSourceMap | undefined = result.map
          ? JSON.parse(result.map.toString())
          : undefined

        if (map) {
          // Note: the real `Sourcemap#sources` maybe `null`, but rollup typing is not handle it.
          map.sources = map.sources!.map((url) =>
            url!.startsWith('file://')
              ? normalizePath(fileURLToPath(url!))
              : url,
          )
        }

        return {
          code: result.css.toString(),
          map,
          additionalMap,
          deps,
        }
      } catch (e) {
        if (!normalizedErrors.has(e)) {
          // normalize SASS error
          e.message = `[sass] ${e.message}`
          e.id = e.file
          e.frame = e.formatted
          // modern api lacks `line` and `column` property. extract from `e.span`.
          // NOTE: the values are 0-based so +1 is required.
          if (e.span?.start) {
            e.line = e.span.start.line + 1
            e.column = e.span.start.column + 1
            // it also lacks `e.formatted`, so we shim with the message here since
            // sass error messages have the frame already in them and we don't want
            // to re-generate a new frame (same as legacy api)
            e.frame = e.message
          }
          // sass sometimes reuses the error instance
          // avoid mutating the same instance multiple times
          normalizedErrors.add(e)
        }
        return { code: '', error: e, deps: [] }
      }
    },
  }
}
// #endregion

/**
 * relative url() inside \@imported sass and less files must be rebased to use
 * root file as base.
 */
async function rebaseUrls(
  environment: PartialEnvironment,
  file: string,
  rootFile: string,
  resolver: ResolveIdFn,
  ignoreUrl?: (unquotedUrl: string, rawUrl: string) => boolean,
): Promise<{ file: string; contents?: string }> {
  // in the same dir, no need to rebase
  // rootFile is a module id (normalized to posix slashes), so normalize
  // fileDir to posix slashes as well before comparing
  const fileDir = normalizePath(path.dirname(file))
  const rootDir = path.dirname(rootFile)
  if (fileDir === rootDir) {
    return { file }
  }

  const content = await fsp.readFile(file, 'utf-8')
  // no url()
  const hasUrls = cssUrlRE.test(content)
  // data-uri() calls
  const hasDataUris = cssDataUriRE.test(content)
  // no @import xxx.css
  const hasImportCss = importCssRE.test(content)

  if (!hasUrls && !hasDataUris && !hasImportCss) {
    return { file }
  }

  let rebased
  const rebaseFn = async (unquotedUrl: string, rawUrl: string) => {
    if (ignoreUrl?.(unquotedUrl, rawUrl)) return false
    if (unquotedUrl[0] === '/') return unquotedUrl
    const resolved = await resolveCssUrl(
      resolver,
      environment,
      unquotedUrl,
      file,
    )
    if (!resolved && unquotedUrl[0] === '#') {
      // Keep the fragment's package scope through the final URL rewrite pass.
      return `__VITE_CSS_LOCAL_FRAGMENT__${Buffer.from(rawUrl).toString('hex')}__`
    }
    const absolute = resolved || path.resolve(fileDir, unquotedUrl)
    const relative = path.relative(rootDir, absolute)
    return normalizePath(relative)
  }

  // fix css imports in less such as `@import "foo.css"`
  if (hasImportCss) {
    rebased = await rewriteImportCss(content, rebaseFn)
  }

  if (hasUrls) {
    rebased = await rewriteCssUrls(rebased || content, rebaseFn)
  }

  if (hasDataUris) {
    rebased = await rewriteCssDataUris(rebased || content, rebaseFn)
  }

  return {
    file,
    contents: rebased,
  }
}

// #region Less
// .less
const makeLessWorker = (
  environment: PartialEnvironment,
  resolvers: CSSAtImportResolvers,
  maxWorkers: number | undefined,
) => {
  const skipRebaseUrls = (unquotedUrl: string, _rawUrl: string) => {
    // matches both
    // - interpolation: `url('@{foo}')`
    // - variable: `url(@foo)`
    return unquotedUrl[0] === '@'
  }

  const viteLessResolve = async (
    filename: string,
    dir: string,
    rootFile: string,
    mime: string | undefined,
  ) => {
    const resolved = await resolvers.less(
      environment,
      filename,
      // Less only exposes the importer's directory, not the file, so Vite can't
      // pass a real importer like CSS/Sass do. `resolve.tsconfigPaths` therefore
      // does not apply inside `.less` files. See the `resolve.tsconfigPaths` docs.
      path.join(dir, '*'),
    )
    if (!resolved) return undefined

    // don't rebase URLs in JavaScript plugins
    if (mime === 'application/javascript') {
      const file = path.resolve(resolved) // ensure os-specific flashes
      return { resolved: file }
    }

    const result = await rebaseUrls(
      environment,
      resolved,
      rootFile,
      resolvers.less,
      skipRebaseUrls,
    )
    return {
      resolved,
      contents: 'contents' in result ? result.contents : undefined,
    }
  }

  const worker = new WorkerWithFallback(
    async () => {
      const [fsp, path] = await Promise.all([
        import('node:fs/promises'),
        import('node:path'),
      ])

      let ViteLessManager: any
      const createViteLessPlugin = (
        less: typeof Less,
        rootFile: string,
      ): Less.Plugin => {
        const { FileManager } = less
        ViteLessManager ??= class ViteManager extends FileManager {
          rootFile
          constructor(rootFile: string) {
            super()
            this.rootFile = rootFile
          }
          override supports(filename: string) {
            return !/^(?:https?:)?\/\//.test(filename)
          }
          override supportsSync() {
            return false
          }
          override async loadFile(
            filename: string,
            dir: string,
            opts: any,
            env: any,
          ): Promise<Less.FileLoadResult> {
            const result = await viteLessResolve(
              filename,
              dir,
              this.rootFile,
              opts.mime,
            )
            if (result) {
              return {
                filename: path.resolve(result.resolved),
                contents:
                  result.contents ??
                  (await fsp.readFile(result.resolved, 'utf-8')),
              }
            } else {
              return super.loadFile(filename, dir, opts, env)
            }
          }
        }

        return {
          install(_, pluginManager) {
            pluginManager.addFileManager(new ViteLessManager(rootFile))
          },
          minVersion: [3, 0, 0],
        }
      }

      return async (
        lessPath: string,
        content: string,
        // additionalData can a function that is not cloneable but it won't be used
        options: LessStylePreprocessorInternalOptions & {
          additionalData: undefined
        },
      ) => {
        const nodeLess: typeof Less = (await import(lessPath)).default
        const viteResolverPlugin = createViteLessPlugin(
          nodeLess,
          options.filename,
        )
        const result = await nodeLess.render(content, {
          // support @import from node dependencies by default
          paths: ['node_modules'],
          ...options,
          plugins: [viteResolverPlugin, ...(options.plugins || [])],
          ...(options.enableSourcemap
            ? {
                sourceMap: {
                  outputSourceFiles: true,
                  // does not exist in types, but exists
                  disableSourcemapAnnotation: true,
                  sourceMapFileInline: false,
                } as Less.SourceMapOption,
              }
            : {}),
        })
        return result
      }
    },
    {
      parentFunctions: { viteLessResolve },
      shouldUseFake(_lessPath, _content, options) {
        // plugins are a function and is not serializable
        // in that case, fallback to running in main thread
        return !!options.plugins && options.plugins.length > 0
      },
      max: maxWorkers,
    },
  )
  return worker
}

const lessProcessor = (
  maxWorkers: number | undefined,
): StylePreprocessor<LessStylePreprocessorInternalOptions> => {
  let worker: ReturnType<typeof makeLessWorker> | undefined

  return {
    close() {
      worker?.stop()
    },
    async process(environment, source, root, options, resolvers) {
      const lessPath = loadPreprocessorPath(PreprocessLang.less, root)
      worker ??= makeLessWorker(environment, resolvers, maxWorkers)

      const { content, map: additionalMap } = await getSource(
        source,
        options.filename,
        options.additionalData,
        options.enableSourcemap,
      )

      let result: Less.RenderOutput | undefined
      const optionsWithoutAdditionalData = {
        ...options,
        additionalData: undefined,
      }
      try {
        result = await worker.run(
          pathToFileURL(lessPath).href,
          content,
          optionsWithoutAdditionalData,
        )
      } catch (e) {
        const error = e as Less.RenderError
        // normalize error info
        const normalizedError: RollupError = new Error(
          `[less] ${error.message || error.type}`,
        ) as RollupError
        normalizedError.loc = {
          file: error.filename || options.filename,
          line: error.line,
          column: error.column,
        }
        return { code: '', error: normalizedError, deps: [] }
      }

      const map: ExistingRawSourceMap | undefined =
        result.map && JSON.parse(result.map)
      if (map) {
        delete map.sourcesContent
      }

      return {
        code: result.css.toString(),
        map,
        additionalMap,
        deps: result.imports,
      }
    },
  }
}
// #endregion

// #region Stylus
// .styl
const makeStylWorker = (maxWorkers: number | undefined) => {
  const worker = new WorkerWithFallback(
    () => {
      return async (
        stylusPath: string,
        content: string,
        root: string,
        // additionalData can a function that is not cloneable but it won't be used
        options: StylusStylePreprocessorInternalOptions & {
          additionalData: undefined
        },
      ) => {
        const stylus: typeof Stylus = (await import(stylusPath)).default

        const ref = stylus(content, {
          // support @import from node dependencies by default
          paths: ['node_modules'],
          ...options,
        })
        if (options.define) {
          for (const key in options.define) {
            ref.define(key, options.define[key])
          }
        }
        if (options.enableSourcemap) {
          ref.set('sourcemap', {
            comment: false,
            inline: false,
            basePath: root,
          })
        }

        return {
          code: ref.render(),
          // @ts-expect-error sourcemap exists
          map: ref.sourcemap as ExistingRawSourceMap | undefined,
          deps: ref.deps(),
        }
      }
    },
    {
      shouldUseFake(_stylusPath, _content, _root, options) {
        // define can include functions and those are not serializable
        // Evaluator is always a function
        // in those cases, fallback to running in main thread
        return !!(
          (options.define &&
            Object.values(options.define).some(
              (d) => typeof d === 'function',
            )) ||
          options.Evaluator
        )
      },
      max: maxWorkers,
    },
  )
  return worker
}

const stylProcessor = (
  maxWorkers: number | undefined,
): StylePreprocessor<StylusStylePreprocessorInternalOptions> => {
  let worker: ReturnType<typeof makeStylWorker> | undefined

  return {
    close() {
      worker?.stop()
    },
    async process(_environment, source, root, options, _resolvers) {
      const stylusPath = loadPreprocessorPath(PreprocessLang.stylus, root)
      worker ??= makeStylWorker(maxWorkers)

      // Get source with preprocessor options.additionalData. Make sure a new line separator
      // is added to avoid any render error, as added stylus content may not have semi-colon separators
      const { content, map: additionalMap } = await getSource(
        source,
        options.filename,
        options.additionalData,
        options.enableSourcemap,
        '\n',
      )
      // Get preprocessor options.imports dependencies as stylus
      // does not return them with its builtin `.deps()` method
      const importsDeps = (options.imports ?? []).map((dep: string) =>
        path.resolve(dep),
      )
      const optionsWithoutAdditionalData = {
        ...options,
        additionalData: undefined,
      }
      try {
        const { code, map, deps } = await worker.run(
          pathToFileURL(stylusPath).href,
          content,
          root,
          optionsWithoutAdditionalData,
        )
        return {
          code,
          map: formatStylusSourceMap(map, root),
          additionalMap,
          // Concat imports deps with computed deps
          deps: [...deps, ...importsDeps],
        }
      } catch (e) {
        const wrapped = new Error(`[stylus] ${e.message}`)
        wrapped.name = e.name
        wrapped.stack = e.stack
        return { code: '', error: wrapped, deps: [] }
      }
    },
  }
}

function formatStylusSourceMap(
  mapBefore: ExistingRawSourceMap | undefined,
  root: string,
): ExistingRawSourceMap | undefined {
  if (!mapBefore) return undefined
  const map = { ...mapBefore }

  const resolveFromRoot = (p: string | null | undefined) =>
    normalizePath(path.resolve(root, p!))

  if (map.file) {
    map.file = resolveFromRoot(map.file)
  }
  // Note: the real `Sourcemap#sources` maybe `null`, but rollup typing is not handle it.
  map.sources = map.sources!.map(resolveFromRoot)

  return map
}
// #endregion

async function getSource(
  source: string,
  filename: string,
  additionalData: PreprocessorAdditionalData | undefined,
  enableSourcemap: boolean,
  sep: string = '',
): Promise<{ content: string; map?: ExistingRawSourceMap }> {
  if (!additionalData) return { content: source }

  if (typeof additionalData === 'function') {
    const newContent = await additionalData(source, filename)
    if (typeof newContent === 'string') {
      return { content: newContent }
    }
    return newContent
  }

  if (!enableSourcemap) {
    return { content: additionalData + sep + source }
  }

  const ms = new MagicString(source)
  ms.appendLeft(0, sep)
  ms.appendLeft(0, additionalData)

  const map = ms.generateMap({ hires: 'boundary' })
  map.file = filename
  map.sources = [filename]

  return {
    content: ms.toString(),
    map,
  }
}

const createPreprocessorWorkerController = (maxWorkers: number | undefined) => {
  const scss = scssProcessor(maxWorkers)
  const less = lessProcessor(maxWorkers)
  const styl = stylProcessor(maxWorkers)

  const sassProcess: StylePreprocessor<SassStylePreprocessorInternalOptions>['process'] =
    (environment, source, root, options, resolvers) => {
      const opts: SassStylePreprocessorInternalOptions = { ...options }
      opts.syntax = 'indented'
      return scss.process(environment, source, root, opts, resolvers)
    }

  const close = async () => {
    await Promise.all([less.close(), scss.close(), styl.close()])
  }

  return {
    [PreprocessLang.less]: less.process,
    [PreprocessLang.scss]: scss.process,
    [PreprocessLang.sass]: sassProcess,
    [PreprocessLang.styl]: styl.process,
    [PreprocessLang.stylus]: styl.process,
    close,
  } as const satisfies Record<PreprocessLang | 'close', unknown>
}

const normalizeMaxWorkers = (maxWorker: number | true | undefined) => {
  if (maxWorker === undefined) return 0
  if (maxWorker === true) return undefined
  return maxWorker
}

type PreprocessorWorkerController = ReturnType<
  typeof createPreprocessorWorkerController
>

const preprocessorSet = new Set([
  PreprocessLang.less,
  PreprocessLang.sass,
  PreprocessLang.scss,
  PreprocessLang.styl,
  PreprocessLang.stylus,
] as const)

function isPreProcessor(lang: any): lang is PreprocessLang {
  return lang && preprocessorSet.has(lang)
}

const absoluteOrProtocolRelativeUrlRE = /^(?:[a-z]+:)?\/\//i

const importEsbuild = createCachedImport(() => import('esbuild'))

const importLightningCSS = createCachedImport(() => import('lightningcss'))
async function compileLightningCSS(
  environment: PartialEnvironment,
  id: string,
  src: string,
  deps: Set<string>,
  workerController: PreprocessorWorkerController,
  urlResolver?: CssUrlResolver,
): Promise<{
  code: string
  map?: string | undefined
  modules?: Record<string, string>
}> {
  const { config } = environment
  const filename = removeDirectQuery(id)

  let res: LightningCssTransformAttributeResult | LightningCssTransformResult
  try {
    res = styleAttrRE.test(id)
      ? (await importLightningCSS()).transformStyleAttribute({
          filename,
          code: Buffer.from(src),
          targets: config.css.lightningcss?.targets,
          minify: config.isProduction && !!config.build.cssMinify,
          analyzeDependencies: true,
        })
      : await (
          await importLightningCSS()
        ).bundleAsync({
          ...config.css.lightningcss,
          filename,
          // projectRoot is needed to get stable hash when using CSS modules
          projectRoot: config.root,
          resolver: {
            async read(filePath) {
              if (filePath === filename) {
                return src
              }

              const code = fs.readFileSync(filePath, 'utf-8')
              const lang = CSS_LANGS_RE.exec(filePath)?.[1] as
                | CssLang
                | undefined
              if (isPreProcessor(lang)) {
                const result = await compileCSSPreprocessors(
                  environment,
                  filePath,
                  lang,
                  code,
                  workerController,
                )
                result.deps?.forEach((dep) => deps.add(dep))
                // TODO: support source map
                return result.code
              } else if (lang === 'sss') {
                const sssResult = await transformSugarSS(
                  environment,
                  filePath,
                  code,
                )
                // TODO: support source map
                return sssResult.code
              }
              return code
            },
            async resolve(id, from) {
              const publicFile = checkPublicFile(
                id,
                environment.getTopLevelConfig(),
              )
              if (publicFile) {
                return publicFile
              }

              // contrary to lightningcss, postcss-import does this internally
              if (absoluteOrProtocolRelativeUrlRE.test(id)) {
                return { external: id }
              }

              // NOTE: with `transformer: 'postcss'`, CSS modules `composes` tried to resolve with
              //       all resolvers, but in `transformer: 'lightningcss'`, only the one for the
              //       current file type is used.
              const atImportResolvers = getAtImportResolvers(
                environment.getTopLevelConfig(),
              )
              const lang = CSS_LANGS_RE.exec(from)?.[1] as CssLang | undefined
              let resolver: ResolveIdFn
              switch (lang) {
                case 'css':
                case 'sss':
                case 'styl':
                case 'stylus':
                case undefined:
                  resolver = atImportResolvers.css
                  break
                case 'sass':
                case 'scss':
                  resolver = atImportResolvers.sass
                  break
                case 'less':
                  resolver = atImportResolvers.less
                  break
                default:
                  throw new Error(`Unknown lang: ${lang satisfies never}`)
              }

              const resolved = await resolver(environment, id, from)
              if (resolved) {
                deps.add(resolved)
                return resolved
              }
              return id
            },
          },
          minify: false,
          sourceMap:
            config.command === 'build'
              ? !!config.build.sourcemap
              : config.dev.sourcemap.css,
          analyzeDependencies: { preserveImports: true },
          cssModules: cssModuleRE.test(id)
            ? (config.css.lightningcss?.cssModules ?? true)
            : undefined,
        })
  } catch (e) {
    e.message = `[lightningcss] ${e.message}`
    if (e.loc) {
      e.loc = {
        file: e.fileName.replace(NULL_BYTE_PLACEHOLDER, '\0'),
        line: e.loc.line,
        column: e.loc.column - 1, // 1-based
      }
      try {
        const code = fs.readFileSync(e.fileName, 'utf-8')
        const friendlyMessage = getLightningCssErrorMessageForIeSyntaxes(code)
        if (friendlyMessage) {
          e.message += friendlyMessage
        }
      } catch {}
    }
    throw e
  }

  for (const warning of res.warnings) {
    let msg = `[vite:css][lightningcss] ${warning.message}`
    msg += `\n${generateCodeFrame(src, {
      line: warning.loc.line,
      column: warning.loc.column - 1, // 1-based
    })}`
    environment.logger.warn(colors.yellow(msg))
  }

  // NodeJS res.code = Buffer
  // Deno res.code = Uint8Array
  // For correct decode compiled css need to use TextDecoder
  let css = decoder.decode(res.code)
  for (const dep of res.dependencies!) {
    switch (dep.type) {
      case 'file': {
        deps.add(dep.filePath)
        break
      }
      case 'glob': {
        for (const file of globSync(dep.glob)) {
          deps.add(file)
        }
        const files = globSync(dep.glob, {
          absolute: true,
          expandDirectories: false,
          ignore: ['**/node_modules/**'],
        })
        for (let i = 0; i < files.length; i++) {
          deps.add(files[i])
        }
        break
      }
      case 'url': {
        let replaceUrl: string
        if (skipUrlReplacer(dep.url)) {
          replaceUrl = dep.url
        } else if (urlResolver) {
          const [newUrl, resolvedId] = await urlResolver(
            dep.url,
            dep.loc.filePath.replace(NULL_BYTE_PLACEHOLDER, '\0'),
          )
          if (resolvedId) {
            deps.add(resolvedId)
          }
          replaceUrl = newUrl
        } else {
          replaceUrl = dep.url
        }

        css = css.replace(
          dep.placeholder,
          // lightningcss always generates `url("placeholder")`
          // (`url('placeholder')`, `url(placeholder)` is not generated)
          // so escape double quotes
          () => replaceUrl.replaceAll('"', '\\"'),
        )
        break
      }
      case 'import': {
        // use a function replacer so `$` sequences in the URL are inserted
        // verbatim instead of being interpreted as replacement patterns
        css = css.replace(dep.placeholder, () => dep.url)
        break
      }
      default:
        throw new Error(
          `Unsupported dependency type: ${(dep satisfies never as any).type}`,
        )
    }
  }

  let modules: Record<string, string> | undefined
  if ('exports' in res && res.exports) {
    modules = {}
    // https://github.com/parcel-bundler/lightningcss/issues/291
    const sortedEntries = Object.entries(res.exports).sort((a, b) =>
      a[0].localeCompare(b[0]),
    )
    for (const [key, value] of sortedEntries) {
      modules[key] = value.name
      // https://lightningcss.dev/css-modules.html#class-composition
      for (const c of value.composes) {
        modules[key] += ' ' + c.name
      }
    }
  }

  return {
    code: css,
    map: 'map' in res ? res.map?.toString() : undefined,
    modules,
  }
}

// friendly error for https://github.com/parcel-bundler/lightningcss/issues/39
function getLightningCssErrorMessageForIeSyntaxes(
  code: string,
): string | undefined {
  const commonIeMessage =
    ', which was used in the past to support old Internet Explorer versions.' +
    ' This is not a valid CSS syntax and will be ignored by modern browsers. ' +
    '\nWhile this is not supported by LightningCSS, you can set `css.lightningcss.errorRecovery: true` to strip these codes.'
  if (/[\s;{]\*[a-zA-Z-][\w-]+\s*:/.test(code)) {
    // https://stackoverflow.com/a/1667560
    return (
      '.\nThis file contains star property hack (e.g. `*zoom`)' +
      commonIeMessage
    )
  }
  if (/min-width:\s*0\\0/.test(code)) {
    // https://stackoverflow.com/a/14585820
    return (
      '.\nThis file contains @media zero hack (e.g. `@media (min-width: 0\\0)`)' +
      commonIeMessage
    )
  }
  return undefined
}

// Convert https://esbuild.github.io/api/#target
// To https://github.com/parcel-bundler/lightningcss/blob/master/node/targets.d.ts

const map: Record<
  string,
  keyof NonNullable<LightningCSSOptions['targets']> | false | undefined
> = {
  chrome: 'chrome',
  edge: 'edge',
  firefox: 'firefox',
  hermes: false,
  ie: 'ie',
  ios: 'ios_saf',
  node: false,
  opera: 'opera',
  rhino: false,
  safari: 'safari',
}

const esMap: Record<number, string[]> = {
  // https://caniuse.com/?search=es2015
  2015: ['chrome49', 'edge13', 'safari10', 'ios10', 'firefox44', 'opera36'],
  // https://caniuse.com/?search=es2016
  2016: ['chrome50', 'edge13', 'safari10', 'ios10', 'firefox43', 'opera37'],
  // https://caniuse.com/?search=es2017
  2017: ['chrome58', 'edge15', 'safari11', 'ios11', 'firefox52', 'opera45'],
  // https://caniuse.com/?search=es2018
  2018: ['chrome63', 'edge79', 'safari12', 'ios12', 'firefox58', 'opera50'],
  // https://caniuse.com/?search=es2019
  2019: ['chrome73', 'edge79', 'safari12.1', 'ios12.1', 'firefox64', 'opera60'],
  // https://caniuse.com/?search=es2020
  2020: ['chrome80', 'edge80', 'safari14.1', 'ios14.5', 'firefox80', 'opera67'],
  // https://caniuse.com/?search=es2021
  2021: ['chrome85', 'edge85', 'safari14.1', 'ios14.5', 'firefox80', 'opera71'],
  // https://caniuse.com/?search=es2022
  2022: ['chrome94', 'edge94', 'safari16.4', 'ios16.4', 'firefox93', 'opera80'],
  // https://caniuse.com/?search=es2023
  2023: [
    'chrome110',
    'edge110',
    'safari16.4',
    'ios16.4',
    'firefox146',
    'opera96',
  ],
  // https://caniuse.com/sr-es15
  2024: [
    'chrome119',
    'edge119',
    'safari17.4',
    'ios17.4',
    'firefox145',
    'opera105',
  ],
  // https://caniuse.com/?feats=mdn-javascript_builtins_set_union%2Cmdn-javascript_builtins_iterator_toarray%2Cmdn-javascript_statements_import_import_attributes_type_json%2Cmdn-javascript_regular_expressions_named_capturing_group_duplicate_named_capturing_groups%2Cmdn-javascript_regular_expressions_modifier%2Cmdn-javascript_builtins_promise_try%2Cmdn-javascript_builtins_float16array%2Cmdn-javascript_builtins_regexp_escape
  2025: [
    'chrome136',
    'edge136',
    'safari26.0',
    'ios26.0',
    'firefox138',
    'opera121',
  ],
  // https://caniuse.com/?feats=mdn-javascript_builtins_map_getorinsert%2Cmdn-javascript_builtins_json_rawjson%2Cmdn-javascript_builtins_iterator_concat%2Cmdn-javascript_builtins_uint8array_tobase64%2Cmdn-javascript_builtins_math_sumprecise%2Cmdn-javascript_builtins_error_iserror%2Cmdn-javascript_builtins_array_fromasync
  2026: [
    'chrome147',
    'edge147',
    'safari26.4',
    'ios26.4',
    'firefox147',
    'opera131',
  ],
}

const esRE = /es(6|\d{4})/
const versionRE = /\d/

// Minimum versions that support arbitrary module namespace identifier names
// (e.g. `export { x as "string name" }`), matching Oxc's compat table.
// https://github.com/oxc-project/oxc/blob/crates_v0.158.0/tasks/compat_data/custom-compat-data.js#L28-L45
const arbitraryModuleNamespaceIdentifierNameSupport: Record<
  string,
  [major: number, minor: number]
> = {
  chrome: [88, 0],
  opera: [74, 0],
  edge: [88, 0],
  firefox: [87, 0],
  safari: [14, 1],
  node: [16, 0],
  deno: [1, 6],
  ios: [14, 5],
  samsung: [15, 0],
  electron: [12, 0],
}

export const isArbitraryModuleNamespaceIdentifierNameSupported = (
  oxcTarget: string | string[] | false,
): boolean => {
  if (
    !oxcTarget ||
    oxcTarget === 'esnext' ||
    oxcTarget === 'baseline-widely-available'
  ) {
    return true
  }

  return arraify(oxcTarget).every((entry) => {
    if (entry === 'esnext') {
      return true
    }

    const esMatch = esRE.exec(entry)
    if (esMatch) {
      const year = esMatch[1] === '6' ? 2015 : Number(esMatch[1])
      return year >= 2022
    }

    const index = entry.search(versionRE)
    if (index >= 0) {
      const browser = entry.slice(0, index)
      const minVersion = arbitraryModuleNamespaceIdentifierNameSupport[browser]
      if (!minVersion) {
        return false
      }

      const [major, minor = 0] = entry
        .slice(index)
        .split('.')
        .map((v) => parseInt(v, 10))
      const [minMajor, minMinor] = minVersion
      return major > minMajor || (major === minMajor && minor >= minMinor)
    }

    return false
  })
}

const convertTargetsCache = new Map<
  string | string[],
  LightningCSSOptions['targets']
>()
export const convertTargets = (
  esbuildTarget: string | string[] | false,
): LightningCSSOptions['targets'] => {
  if (!esbuildTarget) return undefined
  if (convertTargetsCache.has(esbuildTarget)) {
    return convertTargetsCache.get(esbuildTarget)
  }
  const targets: LightningCSSOptions['targets'] = {}

  const entriesWithoutES = arraify(esbuildTarget).flatMap((e) => {
    const match = esRE.exec(e)
    if (!match) return e
    const year = match[1] === '6' ? 2015 : Number(match[1])
    if (!esMap[year]) throw new Error(`Unsupported target "${e}"`)
    return esMap[year]
  })

  for (const entry of entriesWithoutES) {
    if (entry === 'esnext') continue
    const index = entry.search(versionRE)
    if (index >= 0) {
      const browser = map[entry.slice(0, index)]
      if (browser === false) continue // No mapping available
      if (browser) {
        const [major, minor = 0] = entry
          .slice(index)
          .split('.')
          .map((v) => parseInt(v, 10))
        if (!isNaN(major) && !isNaN(minor)) {
          const version = (major << 16) | (minor << 8)
          if (!targets[browser] || version < targets[browser]!) {
            targets[browser] = version
          }
          continue
        }
      }
    }
    throw new Error(`Unsupported target "${entry}"`)
  }

  // an empty object means "no browser supports anything" to lightningcss
  const result = Object.keys(targets).length > 0 ? targets : undefined
  convertTargetsCache.set(esbuildTarget, result)
  return result
}

export function resolveLibCssFilename(
  libOptions: LibraryOptions,
  root: string,
  packageCache?: PackageCache,
): string {
  if (typeof libOptions.cssFileName === 'string') {
    return `${libOptions.cssFileName}.css`
  } else if (typeof libOptions.fileName === 'string') {
    return `${libOptions.fileName}.css`
  }

  const packageJson = findNearestMainPackageData(root, packageCache)?.data
  const name = packageJson ? getPkgName(packageJson.name) : undefined

  if (!name)
    throw new Error(
      'Name in package.json is required if option "build.lib.cssFileName" is not provided.',
    )

  return `${name}.css`
}
