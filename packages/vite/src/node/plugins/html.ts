import path from 'node:path'
import { URL } from 'node:url'
import escapeHtml from 'escape-html'
import MagicString from 'magic-string'
import type {
  DefaultTreeAdapterMap,
  ErrorCodes,
  ParserError,
  Token,
} from 'parse5'
import colors from 'picocolors'
import type {
  MinimalPluginContext,
  OutputAsset,
  OutputBundle,
  OutputChunk,
  RollupError,
  SourceMapInput,
  TransformPluginContext,
} from 'rolldown'
import { stripLiteral } from 'strip-literal'
import { VALID_ID_PREFIX } from '../../shared/constants'
import { cleanUrl, splitFileAndPostfix, unwrapId } from '../../shared/utils'
import { getNodeAssetAttributes } from '../assetSource'
import { toOutputFilePathInHtml } from '../build'
import { relativeBuiltUrl, renderBuiltAssetUrl } from '../builtUrl'
import type { ResolvedConfig, ResolvedEnvironmentOptions } from '../config'
import { BUNDLED_DEV_CLIENT_FILENAME } from '../constants'
import { resolveEnvPrefix } from '../env'
import { perEnvironmentState } from '../environment'
import type { Logger } from '../logger'
import type { MinimalPluginContextWithoutEnvironment, Plugin } from '../plugin'
import { checkPublicFile } from '../publicDir'
import type { ViteDevServer } from '../server'
import {
  decodeURIIfPossible,
  encodeURIPath,
  generateCodeFrame,
  getHash,
  isCSSRequest,
  isDataUrl,
  isExternalUrl,
  normalizePath,
  partialEncodeURIPath,
  processSrcSet,
  removeLeadingSlash,
  stripBase,
  unique,
} from '../utils'
import {
  assetUrlRE,
  getAssetUrlPostfix,
  getPublicAssetFilename,
  publicAssetUrlRE,
  urlToBuiltUrl,
} from './asset'
import { cssBundleNameCache } from './css'
import { modulePreloadPolyfillId } from './modulePreloadPolyfill'
import {
  getBuiltImportRewrites,
  rebaseBuiltImportUrl,
} from './renderBuiltImports'
import { getPluginHookHandler } from './index'

interface ScriptAssetsUrl {
  start: number
  end: number
  url: string
}

const htmlProxyRE =
  /[?&]html-proxy=?(?:&inline-css)?(?:&style-attr)?&index=(\d+)\.(?:js|css)$/
const isHtmlProxyRE = /[?&]html-proxy\b/

const inlineCSSRE = /__VITE_INLINE_CSS__([a-z\d]{8}_\d+)__/g
// Do not allow preceding '.', but do allow preceding '...' for spread operations
const inlineImportRE =
  /(?<!(?<!\.\.)\.)\bimport\s*\(("(?:[^"]|(?<=\\)")*"|'(?:[^']|(?<=\\)')*')\)/dg
const htmlLangRE = /\.(?:html|htm)$/
const spaceRe = /[\t\n\f\r ]/

const importMapRE =
  /[ \t]*<script[^>]*type\s*=\s*(?:"importmap"|'importmap'|importmap)[^>]*>.*?<\/script>/is
const moduleScriptRE =
  /[ \t]*<script[^>]*type\s*=\s*(?:"module"|'module'|module)[^>]*>/i
const modulePreloadLinkRE =
  /[ \t]*<link[^>]*rel\s*=\s*(?:"modulepreload"|'modulepreload'|modulepreload)[\s\S]*?>/i
const importMapAppendRE = new RegExp(
  [moduleScriptRE, modulePreloadLinkRE].map((r) => r.source).join('|'),
  'i',
)

export const isHTMLProxy = (id: string): boolean => isHtmlProxyRE.test(id)

export const isHTMLRequest = (request: string): boolean =>
  htmlLangRE.test(request)

// HTML Proxy Caches are stored by config -> filePath -> index
export const htmlProxyMap: WeakMap<
  ResolvedConfig,
  Map<
    string,
    {
      code: string
      map?: SourceMapInput
    }[]
  >
> = new WeakMap()

// HTML Proxy Transform result are stored by config
// `${hash(importer)}_${query.index}` -> transformed css code
// PS: key like `hash(/vite/playground/assets/index.html)_1`)
export const htmlProxyResult: Map<string, string> = new Map()

export function htmlInlineProxyPlugin(config: ResolvedConfig): Plugin {
  // Should do this when `constructor` rather than when `buildStart`,
  // `buildStart` will be triggered multiple times then the cached result will be emptied.
  // https://github.com/vitejs/vite/issues/6372
  htmlProxyMap.set(config, new Map())
  return {
    name: 'vite:html-inline-proxy',

    resolveId: {
      filter: { id: isHtmlProxyRE },
      handler(id) {
        return id
      },
    },

    load: {
      filter: { id: isHtmlProxyRE },
      handler(id) {
        const proxyMatch = htmlProxyRE.exec(id)
        if (proxyMatch) {
          const index = Number(proxyMatch[1])
          const file = cleanUrl(id)
          const url = file.replace(normalizePath(config.root), '')
          const result = htmlProxyMap.get(config)!.get(url)?.[index]
          if (result) {
            // set moduleSideEffects to keep the module even if `treeshake.moduleSideEffects=false` is set
            return { ...result, moduleSideEffects: true }
          } else {
            throw new Error(`No matching HTML proxy module found from ${id}`)
          }
        }
      },
    },
  }
}

export function addToHTMLProxyCache(
  config: ResolvedConfig,
  filePath: string,
  index: number,
  result: { code: string; map?: SourceMapInput },
): void {
  if (!htmlProxyMap.get(config)) {
    htmlProxyMap.set(config, new Map())
  }
  if (!htmlProxyMap.get(config)!.get(filePath)) {
    htmlProxyMap.get(config)!.set(filePath, [])
  }
  htmlProxyMap.get(config)!.get(filePath)![index] = result
}

export function addToHTMLProxyTransformResult(
  hash: string,
  code: string,
): void {
  htmlProxyResult.set(hash, code)
}

// Some `<link rel>` elements should not be inlined in build. Excluding:
// - `shortcut`                     : only valid for IE <9, use `icon`
// - `mask-icon`                    : deprecated since Safari 12 (for pinned tabs)
// - `apple-touch-icon-precomposed` : only valid for iOS <7 (for avoiding gloss effect)
const noInlineLinkRels = new Set([
  'icon',
  'apple-touch-icon',
  'apple-touch-startup-image',
  'manifest',
  'modulepreload',
  'preload',
  'prefetch',
])

// If the node is a link, check if it can be inlined. If not, return `false` to
// force no inline. `undefined` leaves it to the default heuristics.
function getLinkShouldInline(
  node: DefaultTreeAdapterMap['element'],
  attributes: Record<string, string>,
): false | undefined {
  const isNoInlineLink =
    node.nodeName === 'link' &&
    attributes.rel &&
    parseRelAttr(attributes.rel).some((v) => noInlineLinkRels.has(v))
  return isNoInlineLink ? false : undefined
}

export const isAsyncScriptMap: WeakMap<
  ResolvedConfig,
  Map<string, boolean>
> = new WeakMap()

export function nodeIsElement(
  node: DefaultTreeAdapterMap['node'],
): node is DefaultTreeAdapterMap['element'] {
  return node.nodeName[0] !== '#'
}

function traverseNodes(
  node: DefaultTreeAdapterMap['node'],
  visitor: (node: DefaultTreeAdapterMap['node']) => void,
) {
  if (node.nodeName === 'template') {
    node = (node as DefaultTreeAdapterMap['template']).content
  }
  visitor(node)
  if (
    nodeIsElement(node) ||
    node.nodeName === '#document' ||
    node.nodeName === '#document-fragment'
  ) {
    node.childNodes.forEach((childNode) => traverseNodes(childNode, visitor))
  }
}

type ParseWarnings = Partial<Record<ErrorCodes, string>>

export async function traverseHtml(
  html: string,
  filePath: string,
  warn: Logger['warn'],
  visitor: (node: DefaultTreeAdapterMap['node']) => void,
): Promise<void> {
  // lazy load compiler
  const { parse, ErrorCodes } = await import('parse5')
  const warnings: ParseWarnings = {}
  const ast = parse(html, {
    scriptingEnabled: false, // parse inside <noscript>
    sourceCodeLocationInfo: true,
    onParseError: (e: ParserError) => {
      handleParseError(e, ErrorCodes, html, filePath, warnings)
    },
  })
  traverseNodes(ast, visitor)

  for (const message of Object.values(warnings)) {
    warn(colors.yellow(`\n${message}`))
  }
}

/** Removes the module script and stylesheet tags whose URL is in `urls`. */
async function removeInjectedPipelineTags(
  html: string,
  urls: Set<string>,
  filePath: string,
  warn: Logger['warn'],
): Promise<string> {
  const s = new MagicString(html)
  let modified = false
  await traverseHtml(html, filePath, warn, (node) => {
    if (!nodeIsElement(node) || !node.sourceCodeLocation) return
    if (node.nodeName !== 'script' && node.nodeName !== 'link') return
    const attrName = node.nodeName === 'script' ? 'src' : 'href'
    const attr = node.attrs.find(
      (a) => a.prefix === undefined && a.name === attrName,
    )
    if (!attr || !urls.has(attr.value)) return
    s.remove(
      node.sourceCodeLocation.startOffset,
      node.sourceCodeLocation.endOffset,
    )
    modified = true
  })
  return modified ? s.toString() : html
}

export function getScriptInfo(node: DefaultTreeAdapterMap['element']): {
  src: Token.Attribute | undefined
  srcSourceCodeLocation: Token.Location | undefined
  isModule: boolean
  isAsync: boolean
  isIgnored: boolean
} {
  let src: Token.Attribute | undefined
  let srcSourceCodeLocation: Token.Location | undefined
  let isModule = false
  let isAsync = false
  let isIgnored = false
  for (const p of node.attrs) {
    if (p.prefix !== undefined) continue
    if (p.name === 'src') {
      if (!src) {
        src = p
        srcSourceCodeLocation = node.sourceCodeLocation?.attrs!.src
      }
    } else if (p.name === 'type' && p.value === 'module') {
      isModule = true
    } else if (p.name === 'async') {
      isAsync = true
    } else if (p.name === 'vite-ignore') {
      isIgnored = true
    }
  }
  return { src, srcSourceCodeLocation, isModule, isAsync, isIgnored }
}

const attrValueStartRE = /=\s*(.)/

export function overwriteAttrValue(
  s: MagicString,
  sourceCodeLocation: Token.Location,
  newValue: string,
): MagicString {
  const srcString = s.slice(
    sourceCodeLocation.startOffset,
    sourceCodeLocation.endOffset,
  )
  const valueStart = attrValueStartRE.exec(srcString)
  if (!valueStart) {
    // overwrite attr value can only be called for a well-defined value
    throw new Error(
      `[vite:html] internal error, failed to overwrite attribute value`,
    )
  }
  const wrapOffset = valueStart[1] === '"' || valueStart[1] === "'" ? 1 : 0
  const valueOffset = valueStart.index! + valueStart[0].length - 1
  s.update(
    sourceCodeLocation.startOffset + valueOffset + wrapOffset,
    sourceCodeLocation.endOffset - wrapOffset,
    newValue,
  )
  return s
}

export function removeViteIgnoreAttr(
  s: MagicString,
  sourceCodeLocation: Token.Location,
): MagicString {
  const loc = (sourceCodeLocation as Token.LocationWithAttributes).attrs?.[
    'vite-ignore'
  ]
  if (loc) {
    s.remove(loc.startOffset, loc.endOffset)
  }
  return s
}

/**
 * Format parse5 @type {ParserError} to @type {RollupError}
 */
function formatParseError(parserError: ParserError, id: string, html: string) {
  const formattedError = {
    code: parserError.code,
    message: `parse5 error code ${parserError.code}`,
    frame: generateCodeFrame(
      html,
      parserError.startOffset,
      parserError.endOffset,
    ),
    loc: {
      file: id,
      line: parserError.startLine,
      column: parserError.startCol,
    },
  } satisfies RollupError
  return formattedError
}

function handleParseError(
  parserError: ParserError,
  errorCodes: typeof ErrorCodes,
  html: string,
  filePath: string,
  warnings: ParseWarnings,
) {
  switch (parserError.code) {
    case errorCodes.missingDoctype:
      // ignore missing DOCTYPE
      return
    case errorCodes.abandonedHeadElementChild:
      // Accept elements without closing tag in <head>
      return
    case errorCodes.duplicateAttribute:
      // Accept duplicate attributes #5966
      // The first attribute is used, browsers silently ignore duplicates
      return
    case errorCodes.nonVoidHtmlElementStartTagWithTrailingSolidus:
      // Allow self closing on non-void elements #10439
      return
    case errorCodes.unexpectedQuestionMarkInsteadOfTagName:
      // Allow <?xml> declaration and <?> empty elements
      // lit generates <?>: https://github.com/lit/lit/issues/2470
      return
  }
  const parseError = formatParseError(parserError, filePath, html)
  warnings[parseError.code] ??=
    `Unable to parse HTML; ${parseError.message}\n` +
    ` at ${parseError.loc.file}:${parseError.loc.line}:${parseError.loc.column}\n` +
    parseError.frame
}

/**
 * Collects CSS files for a chunk by traversing its imports depth-first,
 * using a cache to avoid re-analyzing chunks while still returning the
 * correct files when the same chunk is reached via different entry points.
 */
export function getCssFilesForChunk(
  chunk: OutputChunk,
  bundle: OutputBundle,
  analyzedImportedCssFiles: Map<OutputChunk, string[]>,
  seenChunks: Set<string> = new Set(),
  seenCss: Set<string> = new Set(),
): string[] {
  if (seenChunks.has(chunk.fileName)) {
    return []
  }
  seenChunks.add(chunk.fileName)

  if (analyzedImportedCssFiles.has(chunk)) {
    const files = analyzedImportedCssFiles.get(chunk)!
    const additionals = files.filter((file) => !seenCss.has(file))
    additionals.forEach((file) => seenCss.add(file))
    return additionals
  }

  // Collect all CSS from imports (unfiltered for caching, filtered for return)
  const allFiles: string[] = []
  const filteredFiles: string[] = []
  let complete = true
  chunk.imports.forEach((file) => {
    const importee = bundle[file]
    if (importee?.type === 'chunk') {
      const importeeCss = getCssFilesForChunk(
        importee,
        bundle,
        analyzedImportedCssFiles,
        seenChunks,
        seenCss,
      )
      filteredFiles.push(...importeeCss)
      // For cache: use the importee's full cached list
      if (analyzedImportedCssFiles.has(importee)) {
        allFiles.push(...analyzedImportedCssFiles.get(importee)!)
      } else {
        // The importee is still being analyzed (an import cycle), so its CSS
        // is not known yet. The returned list is still right for this entry,
        // which adds the importee's CSS further up the walk, but it must not
        // be cached for other entries.
        complete = false
      }
    }
  })

  chunk.viteMetadata!.importedCss.forEach((file) => {
    allFiles.push(file)
    if (!seenCss.has(file)) {
      seenCss.add(file)
      filteredFiles.push(file)
    }
  })

  if (complete) {
    analyzedImportedCssFiles.set(chunk, unique(allFiles))
  }

  return filteredFiles
}

/**
 * Compiles index.html into an entry js module
 */
export function buildHtmlPlugin(config: ResolvedConfig): Plugin {
  const [preHooks, normalHooks, postHooks] = resolveHtmlTransforms(
    config.plugins,
  )
  preHooks.unshift(injectCspNonceMetaTagHook(config))
  preHooks.unshift(preImportMapHook(config))
  preHooks.push(htmlEnvHook(config))
  postHooks.push(injectNonceAttributeTagHook(config))
  postHooks.push(postImportMapHook(config))
  const processedHtml = perEnvironmentState(() => new Map<string, string>())
  // Bundled dev only: pipeline tags pulled into the graph by the transform,
  // keyed by HTML id, so `generateBundle` can drop the duplicate. See #22864.
  const bundledDevInjectedTags = perEnvironmentState(
    () => new Map<string, Set<string>>(),
  )

  // Same reason with `htmlInlineProxyPlugin`
  isAsyncScriptMap.set(config, new Map())

  return {
    name: 'vite:build-html',

    applyToEnvironment(environment) {
      return environment.config.isBundled
    },

    transform: {
      filter: { id: /\.html$/ },
      async handler(html, id) {
        id = normalizePath(id)
        const relativeUrlPath = normalizePath(path.relative(config.root, id))
        const publicPath = `/${relativeUrlPath}`
        const publicBase = getBaseInHTML(relativeUrlPath, config)

        const publicToRelative = (filename: string) => publicBase + filename
        const toOutputPublicFilePath = (url: string, attribute = true) => {
          const filename = url.slice(1)
          const { file, postfix } = splitFileAndPostfix(filename)
          const rendered = renderHtmlAssetUrl(
            this,
            file,
            postfix,
            'public',
            relativeUrlPath,
          )
          if (rendered !== undefined) {
            return attribute ? escapeHtml(rendered) : rendered
          }
          return partialEncodeURIPath(
            toOutputFilePathInHtml(
              filename,
              'public',
              relativeUrlPath,
              'html',
              config,
              publicToRelative,
            ),
          )
        }
        // Determines true start position for the node, either the < character
        // position, or the newline at the end of the previous line's node.
        const nodeStartWithLeadingWhitespace = (
          node: DefaultTreeAdapterMap['node'],
        ) => {
          const startOffset = node.sourceCodeLocation!.startOffset
          if (startOffset === 0) return 0

          // Gets the offset for the start of the line including the
          // newline trailing the previous node.
          // Columns are one-based and offsets are zero-based, so their difference
          // is -1 on the first line. Clamp to 0 because there is no preceding newline.
          const lineStartOffset = Math.max(
            0,
            startOffset - node.sourceCodeLocation!.startCol,
          )

          // <previous-line-node></previous-line-node>
          // <target-node></target-node>
          //
          // Here we want to target the newline at the end of the previous line
          // as the start position for our target.
          //
          // <previous-node></previous-node>
          // <doubled-up-node></doubled-up-node><target-node></target-node>
          //
          // However, if there is content between our target node start and the
          // previous newline, we cannot strip it out without risking content deletion.
          let isLineEmpty = false
          try {
            const line = s.slice(lineStartOffset, startOffset)
            isLineEmpty = !line.trim()
          } catch {
            // magic-string may throw if there's some content removed in the sliced string,
            // which we ignore and assume the line is not empty
          }

          return isLineEmpty ? lineStartOffset : startOffset
        }

        // pre-transform
        html = await applyHtmlTransforms(html, preHooks, this, {
          path: publicPath,
          filename: id,
        })

        // Bundled dev serves bundle output only, so a default-order hook's
        // pipeline tags, injected in `generateBundle` once the graph is built,
        // could never be served. Collect them here so the scan picks them up.
        if (config.command === 'serve' && this.environment.config.isBundled) {
          const collected = await collectBundledDevPipelineTags(
            html,
            normalHooks,
            this,
            { path: publicPath, filename: id },
            id,
            config,
          )
          if (collected.tags.length) {
            bundledDevInjectedTags(this).set(id, collected.urls)
            html = injectHtmlTags(html, collected.tags, {
              path: publicPath,
              filename: id,
            })
          }
        }

        let js = ''
        const s = new MagicString(html)
        const scriptUrls: ScriptAssetsUrl[] = []
        const styleUrls: ScriptAssetsUrl[] = []
        let inlineModuleIndex = -1

        let everyScriptIsAsync = true
        let someScriptsAreAsync = false
        let someScriptsAreDefer = false

        const assetUrlsPromises: Promise<void>[] = []

        // for each encountered asset url, rewrite original html so that it
        // references the post-build location, ignoring empty attributes and
        // attributes that directly reference named output.
        const namedOutput = Object.keys(
          config.build.rolldownOptions.input || {},
        )
        const processAssetUrl = async (url: string, shouldInline?: boolean) => {
          if (
            url !== '' && // Empty attribute
            !namedOutput.includes(url) && // Direct reference to named output
            !namedOutput.includes(removeLeadingSlash(url)) // Allow for absolute references as named output can't be an absolute path
          ) {
            try {
              return await urlToBuiltUrl(this, url, id, shouldInline)
            } catch (e) {
              if (e.code !== 'ENOENT') {
                throw e
              }
            }
          }
          return url
        }

        const setModuleSideEffectPromises: Promise<void>[] = []
        await traverseHtml(html, id, config.logger.warn, (node) => {
          if (!nodeIsElement(node)) {
            return
          }

          let shouldRemove = false

          // script tags
          if (node.nodeName === 'script') {
            const { src, srcSourceCodeLocation, isModule, isAsync, isIgnored } =
              getScriptInfo(node)

            if (isIgnored) {
              removeViteIgnoreAttr(s, node.sourceCodeLocation!)
            } else {
              const url = src && src.value
              const isPublicFile = !!(url && checkPublicFile(url, config))
              if (isPublicFile) {
                // referencing public dir url, prefix with base
                overwriteAttrValue(
                  s,
                  srcSourceCodeLocation!,
                  toOutputPublicFilePath(url),
                )
              }

              if (isModule) {
                inlineModuleIndex++
                if (url && !isExcludedUrl(url) && !isPublicFile) {
                  const moduleId = htmlUrlToModuleId(url, config)
                  setModuleSideEffectPromises.push(
                    this.resolve(moduleId, id).then((resolved) => {
                      if (!resolved) {
                        return Promise.reject(
                          new Error(`Failed to resolve ${url} from ${id}`),
                        )
                      }
                      // set moduleSideEffects to keep the module even if `treeshake.moduleSideEffects=false` is set
                      const moduleInfo = this.getModuleInfo(resolved.id)
                      if (moduleInfo) {
                        moduleInfo.moduleSideEffects = true
                      } else if (!resolved.external) {
                        return this.load({
                          ...resolved,
                          moduleSideEffects: true,
                        }).then(() => {
                          // `this.load` ignores `moduleSideEffects` when another
                          // importer already started loading the module, so set it
                          // on the module info as well
                          const loadedInfo = this.getModuleInfo(resolved.id)
                          if (loadedInfo) {
                            loadedInfo.moduleSideEffects = true
                          }
                        })
                      }
                    }),
                  )
                  // <script type="module" src="..."/>
                  // add it as an import
                  js += `\nimport ${JSON.stringify(moduleId)}`
                  shouldRemove = true
                } else if (node.childNodes.length) {
                  const scriptNode =
                    node.childNodes.pop() as DefaultTreeAdapterMap['textNode']
                  const contents = scriptNode.value
                  // <script type="module">...</script>
                  const filePath = id.replace(normalizePath(config.root), '')
                  addToHTMLProxyCache(config, filePath, inlineModuleIndex, {
                    code: contents,
                  })
                  js += `\nimport ${JSON.stringify(`${id}?html-proxy&index=${inlineModuleIndex}.js`)}`
                  shouldRemove = true
                }

                everyScriptIsAsync &&= isAsync
                someScriptsAreAsync ||= isAsync
                someScriptsAreDefer ||= !isAsync
              } else if (url && !isPublicFile) {
                if (!isExcludedUrl(url)) {
                  config.logger.warn(
                    `<script src="${url}"> in "${publicPath}" can't be bundled without type="module" attribute`,
                  )
                }
              } else if (node.childNodes.length) {
                const scriptNode =
                  node.childNodes.pop() as DefaultTreeAdapterMap['textNode']
                scriptUrls.push(
                  ...extractImportExpressionFromClassicScript(scriptNode),
                )
              }
            }
          }

          // For asset references in index.html, also generate an import
          // statement for each - this will be handled by the asset plugin
          const assetAttributes = getNodeAssetAttributes(
            node,
            config.html?.additionalAssetSources,
          )
          for (const attr of assetAttributes) {
            if (attr.type === 'remove') {
              s.remove(attr.location.startOffset, attr.location.endOffset)
              continue
            } else if (attr.type === 'srcset') {
              assetUrlsPromises.push(
                (async () => {
                  const processedEncodedUrl = await processSrcSet(
                    attr.value,
                    async ({ url }) => {
                      const decodedUrl = decodeURIIfPossible(url)
                      if (
                        decodedUrl !== undefined &&
                        !isExcludedUrl(decodedUrl)
                      ) {
                        const result = await processAssetUrl(
                          decodedUrl,
                          getLinkShouldInline(node, attr.attributes),
                        )
                        return result !== decodedUrl
                          ? encodeURIPath(result)
                          : url
                      }
                      return url
                    },
                  )
                  if (processedEncodedUrl !== attr.value) {
                    overwriteAttrValue(s, attr.location, processedEncodedUrl)
                  }
                })(),
              )
            } else if (attr.type === 'src') {
              const url = decodeURIIfPossible(attr.value)
              if (url === undefined) {
                // ignore it
              } else if (checkPublicFile(url, config)) {
                overwriteAttrValue(
                  s,
                  attr.location,
                  toOutputPublicFilePath(url),
                )
              } else if (!isExcludedUrl(url)) {
                if (
                  node.nodeName === 'link' &&
                  isCSSRequest(url) &&
                  // should not be converted if following attributes are present (#6748)
                  !('media' in attr.attributes || 'disabled' in attr.attributes)
                ) {
                  // CSS references, convert to import
                  const moduleId = htmlUrlToModuleId(url, config)
                  const importExpression = `\nimport ${JSON.stringify(moduleId)}`
                  styleUrls.push({
                    url: moduleId,
                    start: nodeStartWithLeadingWhitespace(node),
                    end: node.sourceCodeLocation!.endOffset,
                  })
                  js += importExpression
                } else {
                  assetUrlsPromises.push(
                    (async () => {
                      const processedUrl = await processAssetUrl(
                        url,
                        getLinkShouldInline(node, attr.attributes),
                      )
                      if (processedUrl !== url) {
                        overwriteAttrValue(
                          s,
                          attr.location,
                          partialEncodeURIPath(processedUrl),
                        )
                      }
                    })(),
                  )
                }
              }
            }
          }

          const inlineStyle = findNeedTransformStyleAttribute(node)
          if (inlineStyle) {
            inlineModuleIndex++
            // replace `inline style` with __VITE_INLINE_CSS__**_**__
            // and import css in js code
            const code = inlineStyle.attr.value
            const filePath = id.replace(normalizePath(config.root), '')
            addToHTMLProxyCache(config, filePath, inlineModuleIndex, { code })
            // will transform with css plugin and cache result with css-post plugin
            js += `\nimport ${JSON.stringify(`${id}?html-proxy&inline-css&style-attr&index=${inlineModuleIndex}.css`)}`
            const hash = getHash(cleanUrl(id))
            // will transform in `applyHtmlTransforms`
            overwriteAttrValue(
              s,
              inlineStyle.location!,
              `__VITE_INLINE_CSS__${hash}_${inlineModuleIndex}__`,
            )
          }

          // <style>...</style>
          if (node.nodeName === 'style' && node.childNodes.length) {
            const styleNode =
              node.childNodes.pop() as DefaultTreeAdapterMap['textNode']
            const filePath = id.replace(normalizePath(config.root), '')
            inlineModuleIndex++
            addToHTMLProxyCache(config, filePath, inlineModuleIndex, {
              code: styleNode.value,
            })
            js += `\nimport ${JSON.stringify(`${id}?html-proxy&inline-css&index=${inlineModuleIndex}.css`)}`
            const hash = getHash(cleanUrl(id))
            // will transform in `applyHtmlTransforms`
            s.update(
              styleNode.sourceCodeLocation!.startOffset,
              styleNode.sourceCodeLocation!.endOffset,
              `__VITE_INLINE_CSS__${hash}_${inlineModuleIndex}__`,
            )
          }

          if (shouldRemove) {
            // remove the script tag from the html. we are going to inject new
            // ones in the end.
            s.remove(
              nodeStartWithLeadingWhitespace(node),
              node.sourceCodeLocation!.endOffset,
            )
          }
        })

        isAsyncScriptMap.get(config)!.set(id, everyScriptIsAsync)

        if (someScriptsAreAsync && someScriptsAreDefer) {
          config.logger.warn(
            `\nMixed async and defer script modules in ${id}, output script will fallback to defer. Every script, including inline ones, need to be marked as async for your output script to be async.`,
          )
        }

        await Promise.all(assetUrlsPromises)

        // emit <script>import("./aaa")</script> asset
        for (const { start, end, url } of scriptUrls) {
          if (checkPublicFile(url, config)) {
            s.update(start, end, toOutputPublicFilePath(url, false))
          } else if (!isExcludedUrl(url)) {
            s.update(
              start,
              end,
              partialEncodeURIPath(await urlToBuiltUrl(this, url, id)),
            )
          }
        }

        // ignore <link rel="stylesheet"> if its url can't be resolved
        const resolvedStyleUrls = await Promise.all(
          styleUrls.map(async (styleUrl) => ({
            ...styleUrl,
            resolved: await this.resolve(styleUrl.url, id),
          })),
        )
        for (const { start, end, url, resolved } of resolvedStyleUrls) {
          if (resolved == null) {
            config.logger.warnOnce(
              `\n${url} doesn't exist at build time, it will remain unchanged to be resolved at runtime`,
            )
            const importExpression = `\nimport ${JSON.stringify(url)}`
            js = js.replace(importExpression, '')
          } else {
            s.remove(start, end)
          }
        }

        processedHtml(this).set(id, s.toString())

        // inject module preload polyfill only when configured and needed
        const { modulePreload } = this.environment.config.build
        if (
          modulePreload !== false &&
          modulePreload.polyfill &&
          (someScriptsAreAsync || someScriptsAreDefer)
        ) {
          js = `import "${modulePreloadPolyfillId}";\n${js}`
        }

        await Promise.all(setModuleSideEffectPromises)

        // Force rollup to keep this module from being shared between other entry points.
        // If the resulting chunk is empty, it will be removed in generateBundle.
        return {
          code: js,
          map: { mappings: '' },
          moduleSideEffects: 'no-treeshake',
        }
      },
    },

    async generateBundle(options, bundle) {
      const analyzedImportedCssFiles = new Map<OutputChunk, string[]>()
      const inlineEntryChunk = new Set<string>()
      const getImportedChunks = (
        chunk: OutputChunk,
        preloadUrls: Map<string, string | false>,
        seen: Set<string> = new Set(),
      ): (OutputChunk | string)[] => {
        const chunks: (OutputChunk | string)[] = []
        const rewritten = getBuiltImportRewrites(this, chunk.fileName)
        chunk.imports.forEach((file) => {
          const importee = bundle[file]
          if (importee) {
            const url = rewritten.find(
              (rewrite) =>
                rewrite.type === 'static-import' && rewrite.target === file,
            )?.preloadUrl
            if (url !== undefined && !preloadUrls.has(file))
              preloadUrls.set(file, url)
            if (importee.type === 'chunk' && !seen.has(file)) {
              seen.add(file)

              // post-order traversal
              chunks.push(...getImportedChunks(importee, preloadUrls, seen))
              chunks.push(importee)
            }
          } else {
            // external imports
            chunks.push(file)
          }
        })
        return chunks
      }

      const toScriptTag = (
        chunkOrUrl: OutputChunk | string,
        toOutputPath: (filename: string) => string,
        isAsync: boolean,
      ): HtmlTagDescriptor => ({
        tag: 'script',
        attrs: {
          ...(isAsync ? { async: true } : {}),
          type: 'module',
          // crossorigin must be set not only for serving assets in a different origin
          // but also to make it possible to preload the script using `<link rel="preload">`.
          // `<script type="module">` used to fetch the script with credential mode `omit`,
          // however `crossorigin` attribute cannot specify that value.
          // https://developer.chrome.com/blog/modulepreload/#ok-so-why-doesnt-link-relpreload-work-for-modules:~:text=For%20%3Cscript%3E,of%20other%20modules.
          // Now `<script type="module">` uses `same origin`: https://github.com/whatwg/html/pull/3656#:~:text=Module%20scripts%20are%20always%20fetched%20with%20credentials%20mode%20%22same%2Dorigin%22%20by%20default%20and%20can%20no%20longer%0Ause%20%22omit%22
          crossorigin: true,
          src:
            typeof chunkOrUrl === 'string'
              ? chunkOrUrl
              : toOutputPath(chunkOrUrl.fileName),
        },
      })

      const toPreloadTag = (
        filename: string,
        toOutputPath: (filename: string) => string,
      ): HtmlTagDescriptor => ({
        tag: 'link',
        attrs: {
          rel: 'modulepreload',
          crossorigin: true,
          href: toOutputPath(filename),
        },
      })

      const toStyleSheetLinkTag = (
        file: string,
        toOutputPath: (filename: string) => string,
      ): HtmlTagDescriptor => ({
        tag: 'link',
        attrs: {
          rel: 'stylesheet',
          crossorigin: true,
          href: toOutputPath(file),
        },
      })

      const getCssTagsForChunk = (
        chunk: OutputChunk,
        toOutputPath: (filename: string) => string,
      ) =>
        getCssFilesForChunk(chunk, bundle, analyzedImportedCssFiles).map(
          (file) => toStyleSheetLinkTag(file, toOutputPath),
        )

      const entryChunkMap = new Map<string, OutputChunk>()
      for (const output of Object.values(bundle)) {
        if (
          output.type === 'chunk' &&
          output.isEntry &&
          output.facadeModuleId
        ) {
          const key = normalizePath(output.facadeModuleId)
          if (!entryChunkMap.has(key)) {
            entryChunkMap.set(key, output)
          }
        }
      }

      const sharedCssBundleName = !config.build.cssCodeSplit
        ? cssBundleNameCache.get(config)
        : undefined
      const sharedCssChunk =
        sharedCssBundleName &&
        (Object.values(bundle).find(
          (chunk) =>
            chunk.type === 'asset' && chunk.names.includes(sharedCssBundleName),
        ) as OutputAsset | undefined)

      for (const [normalizedId, html] of processedHtml(this)) {
        const relativeUrlPath = normalizePath(
          path.relative(config.root, normalizedId),
        )
        const assetsBase = getBaseInHTML(relativeUrlPath, config)
        const toOutputFilePath = (
          filename: string,
          type: 'asset' | 'public',
        ) => {
          if (isExternalUrl(filename)) {
            return filename
          } else {
            return toOutputFilePathInHtml(
              filename,
              type,
              relativeUrlPath,
              'html',
              config,
              (filename) => assetsBase + filename,
            )
          }
        }

        const toOutputAssetFilePath = (filename: string) =>
          (isExternalUrl(filename)
            ? undefined
            : renderHtmlAssetUrl(
                this,
                filename,
                '',
                'asset',
                relativeUrlPath,
              )) ?? toOutputFilePath(filename, 'asset')

        const isAsync = isAsyncScriptMap.get(config)!.get(normalizedId)!

        let result = html

        // find corresponding entry chunk
        const chunk = entryChunkMap.get(normalizedId)

        let canInlineEntry = false

        // inject chunk asset links
        if (chunk) {
          const preloadUrls = new Map<string, string | false>()
          const imports = getImportedChunks(chunk, preloadUrls)
          // an entry chunk can be inlined if
          //  - it's an ES module (e.g. not generated by the legacy plugin)
          //  - it contains no meaningful code other than import statements
          if (
            options.format === 'es' &&
            !preloadUrls.size &&
            isEntirelyImport(chunk.code)
          ) {
            canInlineEntry = true
          }

          // when not inlined, inject <script> for entry and modulepreload its dependencies
          // when inlined, discard entry chunk and inject <script> for everything in post-order
          let assetTags: HtmlTagDescriptor[]
          if (canInlineEntry) {
            assetTags = imports.map((chunk) =>
              toScriptTag(chunk, toOutputAssetFilePath, isAsync),
            )
          } else {
            const { modulePreload } = this.environment.config.build
            assetTags = [toScriptTag(chunk, toOutputAssetFilePath, isAsync)]
            if (modulePreload !== false) {
              const resolveDependencies =
                typeof modulePreload === 'object' &&
                modulePreload.resolveDependencies
              const importsFileNames = imports
                .filter((chunkOrUrl) => typeof chunkOrUrl !== 'string')
                .map((chunk) => chunk.fileName)
              const resolvedDeps = resolveDependencies
                ? resolveDependencies(chunk.fileName, importsFileNames, {
                    hostId: relativeUrlPath,
                    hostType: 'html',
                  })
                : importsFileNames
              assetTags.push(
                ...resolvedDeps
                  .filter((file) => preloadUrls.get(file) !== false)
                  .map((file) =>
                    toPreloadTag(file, (name) => {
                      const url = preloadUrls.get(name)
                      return url
                        ? rebaseBuiltImportUrl(url, relativeUrlPath)
                        : toOutputAssetFilePath(name)
                    }),
                  ),
              )
            }
          }
          assetTags.push(...getCssTagsForChunk(chunk, toOutputAssetFilePath))

          result = injectToHead(result, assetTags)
        }

        // prepend dev client runtime for bundled client build before other chunk scripts
        if (
          config.command === 'serve' &&
          this.environment.config.consumer === 'client'
        ) {
          result = injectToHead(
            result,
            [
              {
                tag: 'script',
                attrs: {
                  type: 'module',
                  src: path.posix.join(
                    config.base,
                    BUNDLED_DEV_CLIENT_FILENAME,
                  ),
                },
              },
            ],
            true,
          )
        }

        // inject css link when cssCodeSplit is false
        if (sharedCssChunk) {
          result = injectToHead(result, [
            {
              tag: 'link',
              attrs: {
                rel: 'stylesheet',
                crossorigin: true,
                href: toOutputAssetFilePath(sharedCssChunk.fileName),
              },
            },
          ])
        }

        // no use assets plugin because it will emit file
        let match: RegExpExecArray | null
        let s: MagicString | undefined
        inlineCSSRE.lastIndex = 0
        while ((match = inlineCSSRE.exec(result))) {
          s ||= new MagicString(result)
          const { 0: full, 1: scopedName } = match
          const cssTransformedCode = htmlProxyResult.get(scopedName)!
          s.update(match.index, match.index + full.length, cssTransformedCode)
        }
        if (s) {
          result = s.toString()
        }
        result = await applyHtmlTransforms(
          result,
          [...normalHooks, ...postHooks],
          this,
          {
            path: '/' + relativeUrlPath,
            filename: normalizedId,
            bundle,
            chunk,
          },
        )
        // The hook injected these tags again, but they are already bundled and
        // bundled dev does not serve `/@id/` or `/@fs/`.
        const injectedUrls = bundledDevInjectedTags(this).get(normalizedId)
        if (injectedUrls?.size) {
          result = await removeInjectedPipelineTags(
            result,
            injectedUrls,
            normalizedId,
            config.logger.warn,
          )
        }
        // resolve asset url references
        result = result.replace(assetUrlRE, (_, fileHash, urlId) => {
          const file = this.getFileName(fileHash)
          if (chunk) {
            chunk.viteMetadata!.importedAssets.add(cleanUrl(file))
          }
          const postfix = getAssetUrlPostfix(this.environment, urlId)
          return (
            renderHtmlAssetUrl(this, file, postfix, 'asset', relativeUrlPath) ??
            encodeURIPath(toOutputFilePath(file, 'asset')) + postfix
          )
        })

        result = result.replace(publicAssetUrlRE, (_, fileHash) => {
          const filename = getPublicAssetFilename(fileHash, config)!
          const { file, postfix } = splitFileAndPostfix(filename)
          const rendered = renderHtmlAssetUrl(
            this,
            file,
            postfix,
            'public',
            relativeUrlPath,
          )
          if (rendered !== undefined) return rendered
          const publicAssetPath = toOutputFilePath(filename, 'public')

          return encodeURIPath(
            URL.canParse(publicAssetPath)
              ? publicAssetPath
              : normalizePath(publicAssetPath),
          )
        })

        if (chunk && canInlineEntry) {
          inlineEntryChunk.add(chunk.fileName)
        }

        const shortEmitName = normalizePath(
          path.relative(config.root, normalizedId),
        )
        this.emitFile({
          type: 'asset',
          originalFileName: normalizedId,
          fileName: shortEmitName,
          source: result,
        })
      }

      for (const fileName of inlineEntryChunk) {
        // all imports from entry have been inlined to html, prevent rollup from outputting it
        delete bundle[fileName]
      }
    },
  }
}

export function parseRelAttr(attr: string): string[] {
  return attr.split(spaceRe).map((v) => v.toLowerCase())
}

// <tag style="... url(...) or image-set(...) ..."></tag>
// extract inline styles as virtual css
export function findNeedTransformStyleAttribute(
  node: DefaultTreeAdapterMap['element'],
): { attr: Token.Attribute; location?: Token.Location } | undefined {
  const attr = node.attrs.find(
    (prop) =>
      prop.prefix === undefined &&
      prop.name === 'style' &&
      // only url(...) or image-set(...) in css need to emit file
      (prop.value.includes('url(') || prop.value.includes('image-set(')),
  )
  if (!attr) return undefined
  const location = node.sourceCodeLocation?.attrs?.style
  return { attr, location }
}

export function extractImportExpressionFromClassicScript(
  scriptTextNode: DefaultTreeAdapterMap['textNode'],
): ScriptAssetsUrl[] {
  const startOffset = scriptTextNode.sourceCodeLocation!.startOffset
  const cleanCode = stripLiteral(scriptTextNode.value)

  const scriptUrls: ScriptAssetsUrl[] = []
  let match: RegExpExecArray | null
  inlineImportRE.lastIndex = 0
  while ((match = inlineImportRE.exec(cleanCode))) {
    const [, [urlStart, urlEnd]] = match.indices as Array<[number, number]>
    const start = urlStart + 1
    const end = urlEnd - 1
    scriptUrls.push({
      start: start + startOffset,
      end: end + startOffset,
      url: scriptTextNode.value.slice(start, end),
    })
  }
  return scriptUrls
}

export interface HtmlTagDescriptor {
  tag: string
  /**
   * attribute values will be escaped automatically if needed
   */
  attrs?: Record<string, string | boolean | undefined>
  children?: string | HtmlTagDescriptor[]
  /**
   * default: 'head-prepend'
   */
  injectTo?: 'head' | 'body' | 'head-prepend' | 'body-prepend'
}

export type IndexHtmlTransformResult =
  | string
  | HtmlTagDescriptor[]
  | {
      html: string
      tags: HtmlTagDescriptor[]
    }

export interface IndexHtmlTransformContext {
  /**
   * public path when served
   */
  path: string
  /**
   * filename on disk
   */
  filename: string
  server?: ViteDevServer
  bundle?: OutputBundle
  chunk?: OutputChunk
  originalUrl?: string
}

export type IndexHtmlTransformHook = (
  this: MinimalPluginContextWithoutEnvironment,
  html: string,
  ctx: IndexHtmlTransformContext,
) => IndexHtmlTransformResult | void | Promise<IndexHtmlTransformResult | void>

export type IndexHtmlTransform =
  | IndexHtmlTransformHook
  | {
      order?: 'pre' | 'post' | null
      handler: IndexHtmlTransformHook
    }

export function preImportMapHook(
  config: ResolvedConfig,
): IndexHtmlTransformHook {
  return (html, ctx) => {
    const importMapIndex = html.search(importMapRE)
    if (importMapIndex < 0) return

    const importMapAppendIndex = html.search(importMapAppendRE)
    if (importMapAppendIndex < 0) return

    if (importMapAppendIndex < importMapIndex) {
      const relativeHtml = normalizePath(
        path.relative(config.root, ctx.filename),
      )
      config.logger.warnOnce(
        colors.yellow(
          colors.bold(
            `(!) <script type="importmap"> should come before <script type="module"> and <link rel="modulepreload"> in /${relativeHtml}`,
          ),
        ),
      )
    }
  }
}

/**
 * Move importmap before the first module script and modulepreload link
 */
export function postImportMapHook(
  config: ResolvedConfig,
): IndexHtmlTransformHook {
  const decoder = new TextDecoder()
  return function (html, { bundle }) {
    const chunkImportMapEnabled =
      config.command === 'build' &&
      config.environments.client.build.chunkImportMap

    if (importMapAppendRE.test(html)) {
      let importMap: string | undefined
      html = html.replace(importMapRE, (match) => {
        importMap = match
        return ''
      })

      if (importMap) {
        html = html.replace(
          importMapAppendRE,
          (match) => `${importMap}\n${match}`,
        )
        if (chunkImportMapEnabled) {
          // https://caniuse.com/mdn-html_elements_script_type_importmap_multiple_import_maps
          this.warn(
            `The \`build.chunkImportMap\` option is enabled but an import map also exists in the input HTML file.` +
              ` This leads to multiple import maps generated in the output HTML, which is not supported by older browsers and Firefox.`,
          )
        }
      }
    }

    if (chunkImportMapEnabled) {
      const nonce = config.html?.cspNonce
      const importMap = bundle![
        getImportMapFilename(config.environments.client)
      ] as OutputAsset
      const importMapHtml = serializeTag({
        tag: 'script',
        attrs: { type: 'importmap', ...(nonce ? { nonce } : {}) },
        children: (typeof importMap.source === 'string'
          ? importMap.source
          : decoder.decode(importMap.source)
        ).replaceAll('<', '\\u003c'),
      })
      if (importMapAppendRE.test(html)) {
        // NOTE: insert before the existing import map so that our import map takes precedence
        html = html.replace(
          importMapAppendRE,
          (match) => `${importMapHtml}\n${match}`,
        )
      } else {
        html = `${importMapHtml}\n${html}`
      }
    }

    return html
  }
}

export function injectCspNonceMetaTagHook(
  config: ResolvedConfig,
): IndexHtmlTransformHook {
  return () => {
    if (!config.html?.cspNonce) return

    return [
      {
        tag: 'meta',
        injectTo: 'head',
        // use nonce attribute so that it's hidden
        // https://developer.mozilla.org/en-US/docs/Web/HTML/Global_attributes/nonce#accessing_nonces_and_nonce_hiding
        attrs: { property: 'csp-nonce', nonce: config.html.cspNonce },
      },
    ]
  }
}

/**
 * Support `%ENV_NAME%` syntax in html files
 */
export function htmlEnvHook(config: ResolvedConfig): IndexHtmlTransformHook {
  const pattern = /%(\S+?)%/g
  const envPrefix = resolveEnvPrefix({ envPrefix: config.envPrefix })
  const env: Record<string, any> = { ...config.env }

  // account for user env defines
  for (const key in config.define) {
    if (key.startsWith(`import.meta.env.`)) {
      const val = config.define[key]
      if (typeof val === 'string') {
        try {
          const parsed = JSON.parse(val)
          env[key.slice(16)] = typeof parsed === 'string' ? parsed : val
        } catch {
          env[key.slice(16)] = val
        }
      } else {
        env[key.slice(16)] = JSON.stringify(val)
      }
    }
  }
  return (html, ctx) => {
    return html.replace(pattern, (text, key) => {
      if (key in env) {
        return env[key]
      } else {
        if (envPrefix.some((prefix) => key.startsWith(prefix))) {
          const relativeHtml = normalizePath(
            path.relative(config.root, ctx.filename),
          )
          config.logger.warn(
            colors.yellow(
              colors.bold(
                `(!) ${text} is not defined in env variables found in /${relativeHtml}. ` +
                  `Is the variable mistyped?`,
              ),
            ),
          )
        }

        return text
      }
    })
  }
}

export function injectNonceAttributeTagHook(
  config: ResolvedConfig,
): IndexHtmlTransformHook {
  const processRelType = new Set(['stylesheet', 'modulepreload', 'preload'])

  return async (html, { filename }) => {
    const nonce = config.html?.cspNonce
    if (!nonce) return

    const s = new MagicString(html)

    await traverseHtml(html, filename, config.logger.warn, (node) => {
      if (!nodeIsElement(node)) {
        return
      }

      const { nodeName, attrs, sourceCodeLocation } = node

      if (
        nodeName === 'script' ||
        nodeName === 'style' ||
        (nodeName === 'link' &&
          attrs.some(
            (attr) =>
              attr.name === 'rel' &&
              parseRelAttr(attr.value).some((a) => processRelType.has(a)),
          ))
      ) {
        // If we already have a nonce attribute, we don't need to add another one
        if (attrs.some(({ name }) => name === 'nonce')) {
          return
        }

        const startTagEndOffset = sourceCodeLocation!.startTag!.endOffset

        // if the closing of the start tag includes a `/`, the offset should be 2 so the nonce
        // is appended prior to the `/`
        const appendOffset = html[startTagEndOffset - 2] === '/' ? 2 : 1

        s.appendRight(startTagEndOffset - appendOffset, ` nonce="${nonce}"`)
      }
    })

    return s.toString()
  }
}

export function resolveHtmlTransforms(
  plugins: readonly Plugin[],
): [
  IndexHtmlTransformHook[],
  IndexHtmlTransformHook[],
  IndexHtmlTransformHook[],
] {
  const preHooks: IndexHtmlTransformHook[] = []
  const normalHooks: IndexHtmlTransformHook[] = []
  const postHooks: IndexHtmlTransformHook[] = []

  for (const plugin of plugins) {
    const hook = plugin.transformIndexHtml
    if (!hook) continue

    const handler = getPluginHookHandler(plugin, 'transformIndexHtml')
    const order = typeof hook === 'function' ? undefined : hook.order
    if (order === 'pre') {
      preHooks.push(handler)
    } else if (order === 'post') {
      postHooks.push(handler)
    } else {
      normalHooks.push(handler)
    }
  }

  return [preHooks, normalHooks, postHooks]
}

// https://developer.mozilla.org/en-US/docs/Web/HTML/Element/head#see_also
const elementsAllowedInHead = new Set([
  'title',
  'base',
  'link',
  'style',
  'meta',
  'script',
  'noscript',
  'template',
])

function headTagInsertCheck(
  tags: HtmlTagDescriptor[],
  ctx: IndexHtmlTransformContext,
) {
  if (!tags.length) return
  const { logger } = ctx.server?.config || {}
  const disallowedTags = tags.filter(
    (tagDescriptor) => !elementsAllowedInHead.has(tagDescriptor.tag),
  )

  if (disallowedTags.length) {
    const dedupedTags = unique(
      disallowedTags.map((tagDescriptor) => `<${tagDescriptor.tag}>`),
    )
    logger?.warn(
      colors.yellow(
        colors.bold(
          `[${dedupedTags.join(',')}] can not be used inside the <head> Element, please check the 'injectTo' value`,
        ),
      ),
    )
  }
}

function injectHtmlTags(
  html: string,
  tags: HtmlTagDescriptor[],
  ctx: IndexHtmlTransformContext,
): string {
  let headTags: HtmlTagDescriptor[] | undefined
  let headPrependTags: HtmlTagDescriptor[] | undefined
  let bodyTags: HtmlTagDescriptor[] | undefined
  let bodyPrependTags: HtmlTagDescriptor[] | undefined

  for (const tag of tags) {
    switch (tag.injectTo) {
      case 'body':
        ;(bodyTags ??= []).push(tag)
        break
      case 'body-prepend':
        ;(bodyPrependTags ??= []).push(tag)
        break
      case 'head':
        ;(headTags ??= []).push(tag)
        break
      default:
        ;(headPrependTags ??= []).push(tag)
    }
  }
  headTagInsertCheck([...(headTags || []), ...(headPrependTags || [])], ctx)
  if (headPrependTags) html = injectToHead(html, headPrependTags, true)
  if (headTags) html = injectToHead(html, headTags)
  if (bodyPrependTags) html = injectToBody(html, bodyPrependTags, true)
  if (bodyTags) html = injectToBody(html, bodyTags)
  return html
}

export async function applyHtmlTransforms(
  html: string,
  hooks: IndexHtmlTransformHook[],
  pluginContext: MinimalPluginContextWithoutEnvironment,
  ctx: IndexHtmlTransformContext,
): Promise<string> {
  for (const hook of hooks) {
    const res = await hook.call(pluginContext, html, ctx)
    if (!res) {
      continue
    }
    if (typeof res === 'string') {
      html = res
    } else {
      let tags: HtmlTagDescriptor[]
      if (Array.isArray(res)) {
        tags = res
      } else {
        html = res.html || html
        tags = res.tags
      }
      html = injectHtmlTags(html, tags, ctx)
    }
  }

  return html
}

/**
 * An HTML `src`/`href` is a browser URL, not a module specifier. Plugins inject
 * the `/@id/`-wrapped form `wrapId()` produces for ids that are not valid import
 * specifiers, so unwrap it before resolving.
 */
function htmlUrlToModuleId(url: string, config: ResolvedConfig): string {
  if (!url.includes(VALID_ID_PREFIX)) {
    return url
  }
  return unwrapId(stripBase(url, config.decodedBase || config.base || '/'))
}

const isExcludedUrl = (url: string) =>
  url[0] === '#' || isExternalUrl(url) || isDataUrl(url)

/** The URL of a module script or stylesheet tag, if the tag is one. */
function modulePipelineTagUrl(tag: HtmlTagDescriptor): string | undefined {
  const attrs = tag.attrs
  if (!attrs) return undefined
  const url =
    tag.tag === 'script'
      ? attrs.type === 'module'
        ? attrs.src
        : undefined
      : tag.tag === 'link' && attrs.rel === 'stylesheet'
        ? attrs.href
        : undefined
  return typeof url === 'string' && url.length > 0 ? url : undefined
}

/** A module script or stylesheet tag only works if its module is bundled. */
function isModulePipelineTag(tag: HtmlTagDescriptor): boolean {
  const url = modulePipelineTagUrl(tag)
  return !!url && !isExcludedUrl(url)
}

interface BundledDevInjectedTags {
  /** to inject before the HTML scan */
  tags: HtmlTagDescriptor[]
  /** to drop from the emitted HTML again */
  urls: Set<string>
}

/**
 * Collects the pipeline tags of the default-order `transformIndexHtml` hooks.
 * Only the tags are used — the hooks still apply their HTML edits, and get
 * `bundle` and `chunk`, in `generateBundle`. A tag whose module does not resolve
 * is skipped so a broken injection behaves as it does today.
 */
async function collectBundledDevPipelineTags(
  html: string,
  hooks: IndexHtmlTransformHook[],
  pluginContext: TransformPluginContext,
  ctx: IndexHtmlTransformContext,
  id: string,
  config: ResolvedConfig,
): Promise<BundledDevInjectedTags> {
  const result: BundledDevInjectedTags = { tags: [], urls: new Set() }
  for (const hook of hooks) {
    const res = await hook.call(pluginContext, html, ctx)
    if (!res || typeof res === 'string') continue
    const tags = Array.isArray(res) ? res : res.tags
    for (const tag of tags) {
      if (!isModulePipelineTag(tag)) continue
      const url = modulePipelineTagUrl(tag)!
      if (await pluginContext.resolve(htmlUrlToModuleId(url, config), id)) {
        result.tags.push(tag)
        result.urls.add(url)
      }
    }
  }
  return result
}

const importOrCommentRE =
  /\s+|\/\*[\s\S]*?\*\/|\/\/[^\n]*(?:\n|$)|import\s*(?:"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*')\s*;*/y

function isEntirelyImport(code: string) {
  // only consider "side-effect" imports, which match <script type=module> semantics exactly
  // the regexes will remove too little in some exotic cases, but false-negatives are alright.
  // Consume one token at a time to avoid backtracking over the whole chunk.
  importOrCommentRE.lastIndex = 0
  while (importOrCommentRE.lastIndex < code.length) {
    if (!importOrCommentRE.test(code)) {
      return false
    }
  }
  return true
}

function renderHtmlAssetUrl(
  context: MinimalPluginContext,
  filename: string,
  postfix: string,
  type: 'asset' | 'public',
  hostId: string,
): string | undefined {
  return renderBuiltAssetUrl(
    context,
    filename,
    postfix,
    { type, hostId, hostType: 'html' },
    relativeBuiltUrl,
  )
}

/**
 * Render the URL of an emitted file for an HTML tag created by a plugin.
 * Pass the context and absolute HTML filename from `transformIndexHtml`.
 * Returns undefined outside a build.
 */
export function renderBuiltUrlForHtml(
  context: MinimalPluginContextWithoutEnvironment,
  filename: string,
  htmlFilename: string,
): string | undefined {
  const buildContext = context as MinimalPluginContext
  const { environment } = buildContext
  if (environment?.mode !== 'build') return
  const config = environment.getTopLevelConfig()
  const relativePath = normalizePath(path.relative(config.root, htmlFilename))
  return (
    renderHtmlAssetUrl(buildContext, filename, '', 'asset', relativePath) ??
    toOutputFilePathInHtml(
      filename,
      'asset',
      htmlFilename,
      'html',
      config,
      (file) => getBaseInHTML(relativePath, config) + file,
    )
  )
}

function getBaseInHTML(urlRelativePath: string, config: ResolvedConfig) {
  // Prefer explicit URL if defined for linking to assets and public files from HTML,
  // even when base relative is specified
  return config.base === './' || config.base === ''
    ? path.posix.join(
        path.posix.relative(urlRelativePath, '').slice(0, -2),
        './',
      )
    : config.base
}

const headInjectRE = /([ \t]*)<\/head>/i
const headPrependInjectRE = /([ \t]*)<head[^>]*>/i

const htmlInjectRE = /<\/html>/i
const htmlPrependInjectRE = /([ \t]*)<html[^>]*>/i

const bodyInjectRE = /([ \t]*)<\/body>/i
const bodyPrependInjectRE = /([ \t]*)<body[^>]*>/i

const doctypePrependInjectRE = /<!doctype html>/i

export function injectToHead(
  html: string,
  tags: HtmlTagDescriptor[],
  prepend = false,
): string {
  if (tags.length === 0) return html

  if (prepend) {
    // inject as the first element of head
    if (headPrependInjectRE.test(html)) {
      return html.replace(
        headPrependInjectRE,
        (match, p1) => `${match}\n${serializeTags(tags, incrementIndent(p1))}`,
      )
    }
  } else {
    // inject before head close
    if (headInjectRE.test(html)) {
      // respect indentation of head tag
      return html.replace(
        headInjectRE,
        (match, p1) => `${serializeTags(tags, incrementIndent(p1))}${match}`,
      )
    }
    // try to inject before the body tag
    if (bodyPrependInjectRE.test(html)) {
      return html.replace(
        bodyPrependInjectRE,
        (match, p1) => `${serializeTags(tags, p1)}\n${match}`,
      )
    }
  }
  // if no head tag is present, we prepend the tag for both prepend and append
  return prependInjectFallback(html, tags)
}

function injectToBody(
  html: string,
  tags: HtmlTagDescriptor[],
  prepend = false,
) {
  if (tags.length === 0) return html

  if (prepend) {
    // inject after body open
    if (bodyPrependInjectRE.test(html)) {
      return html.replace(
        bodyPrependInjectRE,
        (match, p1) => `${match}\n${serializeTags(tags, incrementIndent(p1))}`,
      )
    }
    // if no there is no body tag, inject after head or fallback to prepend in html
    if (headInjectRE.test(html)) {
      return html.replace(
        headInjectRE,
        (match, p1) => `${match}\n${serializeTags(tags, p1)}`,
      )
    }
    return prependInjectFallback(html, tags)
  } else {
    // inject before body close
    if (bodyInjectRE.test(html)) {
      return html.replace(
        bodyInjectRE,
        (match, p1) => `${serializeTags(tags, incrementIndent(p1))}${match}`,
      )
    }
    // if no body tag is present, append to the html tag, or at the end of the file
    if (htmlInjectRE.test(html)) {
      return html.replace(htmlInjectRE, `${serializeTags(tags)}\n$&`)
    }
    return html + `\n` + serializeTags(tags)
  }
}

function prependInjectFallback(html: string, tags: HtmlTagDescriptor[]) {
  // prepend to the html tag, append after doctype, or the document start
  if (htmlPrependInjectRE.test(html)) {
    return html.replace(htmlPrependInjectRE, `$&\n${serializeTags(tags)}`)
  }
  if (doctypePrependInjectRE.test(html)) {
    return html.replace(doctypePrependInjectRE, `$&\n${serializeTags(tags)}`)
  }
  return serializeTags(tags) + html
}

const unaryTags = new Set(['link', 'meta', 'base'])

function serializeTag(
  { tag, attrs, children }: HtmlTagDescriptor,
  indent: string = '',
): string {
  if (unaryTags.has(tag)) {
    return `<${tag}${serializeAttrs(attrs)}>`
  } else {
    return `<${tag}${serializeAttrs(attrs)}>${serializeTags(
      children,
      incrementIndent(indent),
    )}</${tag}>`
  }
}

function serializeTags(
  tags: HtmlTagDescriptor['children'],
  indent: string = '',
): string {
  if (typeof tags === 'string') {
    return tags
  } else if (tags && tags.length) {
    return tags.map((tag) => `${indent}${serializeTag(tag, indent)}\n`).join('')
  }
  return ''
}

function serializeAttrs(attrs: HtmlTagDescriptor['attrs']): string {
  let res = ''
  for (const key in attrs) {
    if (typeof attrs[key] === 'boolean') {
      res += attrs[key] ? ` ${key}` : ``
    } else {
      res += ` ${key}="${escapeHtml(attrs[key])}"`
    }
  }
  return res
}

function incrementIndent(indent: string = '') {
  return `${indent}${indent[0] === '\t' ? '\t' : '  '}`
}

export function getImportMapFilename(
  options: ResolvedEnvironmentOptions,
): string {
  const chunkImportMap =
    options.build.rolldownOptions.experimental?.chunkImportMap
  if (typeof chunkImportMap === 'object' && chunkImportMap.fileName) {
    return chunkImportMap.fileName
  }
  return 'importmap.json'
}

function getImportMapBaseUrl(
  options: ResolvedEnvironmentOptions & ResolvedConfig,
): string {
  // Vite overrides Rolldown's chunkImportMap.baseUrl with the resolved base.
  return options.base
}

const chunkImportMapAliases = new WeakMap<
  ResolvedEnvironmentOptions & ResolvedConfig,
  Set<string>
>()

export function clearChunkImportMapAliases(
  options: ResolvedEnvironmentOptions & ResolvedConfig,
): void {
  chunkImportMapAliases.delete(options)
}

/**
 * Read and parse the chunk import map asset from the bundle.
 * Returns `undefined` when the import map is not present in the bundle.
 */
export function getImportMap(
  bundle: OutputBundle,
  options: ResolvedEnvironmentOptions & ResolvedConfig,
):
  | {
      asset: OutputAsset
      content: { imports: Record<string, string> }
      addAlias: (specifier: string, target: string) => void
      /** import map entries with the base stripped (placeholder name -> real name) */
      mapping: Record<string, string>
    }
  | undefined {
  if (!options.build.chunkImportMap) return undefined

  const asset = bundle[getImportMapFilename(options)] as OutputAsset | undefined
  if (!asset) return undefined

  const content: { imports: Record<string, string> } = JSON.parse(
    typeof asset.source === 'string'
      ? asset.source
      : new TextDecoder().decode(asset.source),
  )
  const baseUrl = getImportMapBaseUrl(options)
  const aliases = chunkImportMapAliases.get(options) ?? new Set<string>()
  const mapping = Object.fromEntries(
    Object.entries(content.imports)
      .filter(([key]) => !aliases.has(key))
      .map(([k, v]) => [k.slice(baseUrl.length), v.slice(baseUrl.length)]),
  )
  return {
    asset,
    content,
    mapping,
    addAlias(specifier, target) {
      if (Object.hasOwn(content.imports, specifier)) return
      Object.defineProperty(content.imports, specifier, {
        value: target,
        enumerable: true,
        configurable: true,
      })
      aliases.add(specifier)
      chunkImportMapAliases.set(options, aliases)
    },
  }
}
