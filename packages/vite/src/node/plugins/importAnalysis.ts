import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { makeLegalIdentifier } from '@rollup/pluginutils'
import type {
  Export,
  Import,
  ParseError as EsModuleLexerParseError,
} from 'es-module-lexer'
import MagicString from 'magic-string'
import type { StaticImport } from 'mlly'
import { ESM_STATIC_IMPORT_RE, parseStaticImport } from 'mlly'
import colors from 'picocolors'
import type { PartialResolvedId, RollupError } from 'rolldown'
import { parseAst } from 'rolldown/parseAst'
import type { ESTree } from 'rolldown/utils'
import { stringifyModuleId } from 'rolldown/utils'
import { stripLiteral } from 'strip-literal'
import {
  cleanUrl,
  moduleUrlToBrowserUrl,
  withTrailingSlash,
} from '../../shared/utils'
import type { ResolvedConfig } from '../config'
import {
  CLIENT_DIR,
  CLIENT_PUBLIC_PATH,
  DEP_VERSION_RE,
  SPECIAL_QUERY_RE,
} from '../constants'
import { initEsModuleLexer, parseWithEsModuleLexer } from '../es-module-lexer'
import { shouldExternalize } from '../external'
import {
  optimizedDepInfoFromFile,
  optimizedDepNeedsInterop,
} from '../optimizer'
import type { Plugin } from '../plugin'
import { checkPublicFile } from '../publicDir'
import type { DevEnvironment } from '../server/environment'
import {
  debugHmr,
  handlePrunedModules,
  lexAcceptedHmrDeps,
  lexAcceptedHmrExports,
} from '../server/hmr'
import type { EnvironmentModuleNode } from '../server/moduleGraph'
import { isModuleTypeOverride } from '../server/moduleType'
import {
  browserUrlToModuleUrl,
  resolvedIdToModuleUrl,
} from '../server/moduleUrl'
import type { TransformPluginContext } from '../server/pluginContainer'
import {
  createDebugger,
  generateCodeFrame,
  getFileStartIndex,
  getHash,
  injectQuery,
  isBuiltin,
  isCSSRequest,
  isDataUrl,
  isDefined,
  isExternalUrl,
  isFilePathESM,
  isFilePathFormatExplicit,
  isInNodeModules,
  isJSRequest,
  moduleListContains,
  normalizePath,
  prettifyUrl,
  removeImportQuery,
  removeTimestampQuery,
  stripBomTag,
  timeFrom,
  transformStableResult,
  tryStatSync,
  urlRE,
} from '../utils'
import { isDirectCSSRequest } from './css'
import { serializeDefine } from './define'
import {
  getStaticPropertyName,
  parseDynamicImportOptions,
  parseImportAttributeObject,
} from './importAttributes'
import { throwOutdatedRequest } from './optimizedDeps'
import { getAliasPatternMatcher } from './preAlias'
import { browserExternalId } from './resolve'
import { WORKER_FILE_ID } from './worker'

const debug = createDebugger('vite:import-analysis')

const clientDir = normalizePath(CLIENT_DIR)

const skipRE = /\.(?:map|json)(?:$|\?)/
export const canSkipImportAnalysis = (id: string): boolean =>
  skipRE.test(id) || isDirectCSSRequest(id)

const optimizedDepChunkRE = /\/chunk-[A-Z\d]{8}\.js/

export const hasViteIgnoreRE: RegExp = /\/\*\s*@vite-ignore\s*\*\//

const urlIsStringRE = /^(?:'.*'|".*"|`.*`)$/

const templateLiteralRE = /^\s*`(.*)`\s*$/

const importDeferPrefixRE = /^import\s+(?=defer\s*\*)/

interface UrlPosition {
  url: string
  start: number
  end: number
}

export function isExplicitImportRequired(url: string): boolean {
  return !isJSRequest(url) && !isCSSRequest(url)
}

export function parseDynamicImportAttributes(
  source: string,
): Record<string, string> | undefined {
  const properties = parseDynamicImportOptions(source)?.properties
  if (!properties) return
  if (properties.length === 0) return {}
  if (properties.length !== 1) return

  const [withProperty] = properties
  if (
    withProperty.type !== 'Property' ||
    getStaticPropertyName(withProperty) !== 'with'
  ) {
    return
  }

  return parseImportAttributeObject(withProperty.value)
}

function extractImportedBindings(
  id: string,
  source: string,
  importSpec: Import,
  importedBindings: Map<string, Set<string>>,
) {
  let bindings = importedBindings.get(id)
  if (!bindings) {
    bindings = new Set<string>()
    importedBindings.set(id, bindings)
  }

  const isDynamic = importSpec.type === 'dynamic'
  const isMeta = importSpec.type === 'import-meta'
  if (isDynamic || isMeta) {
    // this basically means the module will be impacted by any change in its dep
    bindings.add('*')
    return
  }

  const exp = source.slice(importSpec.importStart, importSpec.importEnd)
  ESM_STATIC_IMPORT_RE.lastIndex = 0
  const match = ESM_STATIC_IMPORT_RE.exec(exp)
  if (!match) {
    return
  }

  const staticImport: StaticImport = {
    type: 'static',
    code: match[0],
    start: match.index,
    end: match.index + match[0].length,
    imports: match.groups!.imports,
    specifier: match.groups!.specifier,
  }
  const parsed = parseStaticImport(staticImport)
  if (parsed.namespacedImport) {
    bindings.add('*')
  }
  if (parsed.defaultImport) {
    bindings.add('default')
  }
  if (parsed.namedImports) {
    for (const name of Object.keys(parsed.namedImports)) {
      bindings.add(name)
    }
  }
}

/**
 * Dev-only plugin that lexes, resolves, rewrites and analyzes url imports.
 *
 * - Imports are resolved to ensure they exist on disk
 *
 * - Lexes HMR accept calls and updates import relationships in the module graph
 *
 * - Bare module imports are resolved (by @rollup-plugin/node-resolve) to
 * absolute file paths, e.g.
 *
 *     ```js
 *     import 'foo'
 *     ```
 *     is rewritten to
 *     ```js
 *     import '/@fs//project/node_modules/foo/dist/foo.js'
 *     ```
 *
 * - CSS imports are appended with `.js` since both the js module and the actual
 * css (referenced via `<link>`) may go through the transform pipeline:
 *
 *     ```js
 *     import './style.css'
 *     ```
 *     is rewritten to
 *     ```js
 *     import './style.css.js'
 *     ```
 */
export function importAnalysisPlugin(config: ResolvedConfig): Plugin {
  const { root, base } = config
  const clientPublicPath = path.posix.join(base, CLIENT_PUBLIC_PATH)
  const { hmrPartialAccept: enablePartialAccept, preserveImportDefer } =
    config.experimental
  const enableImportAttributes = !!config.experimental.importAttributes
  const matchAlias = getAliasPatternMatcher(config.resolve.alias)

  let _env: string | undefined
  let _ssrEnv: string | undefined
  function getEnv(ssr: boolean) {
    if (!_ssrEnv || !_env) {
      const importMetaEnvKeys: Record<string, any> = {}
      const userDefineEnv: Record<string, any> = {}
      for (const key in config.env) {
        importMetaEnvKeys[key] = JSON.stringify(config.env[key])
      }
      for (const key in config.define) {
        // non-import.meta.env.* is handled in `clientInjection` plugin
        if (key.startsWith('import.meta.env.')) {
          userDefineEnv[key.slice(16)] = config.define[key]
        }
      }
      const env = `import.meta.env = ${serializeDefine({
        ...importMetaEnvKeys,
        SSR: '__vite_ssr__',
        ...userDefineEnv,
      })};`
      _ssrEnv = env.replace('__vite_ssr__', 'true')
      _env = env.replace('__vite_ssr__', 'false')
    }
    return ssr ? _ssrEnv : _env
  }

  return {
    name: 'vite:import-analysis',

    applyToEnvironment(environment) {
      return !environment.config.isBundled
    },

    async transform(
      source,
      importer,
      { rawId: rawImporter, attributes: importerAttributes },
    ) {
      const environment = this.environment as DevEnvironment
      const ssr = environment.config.consumer === 'server'
      const moduleGraph = environment.moduleGraph

      if (canSkipImportAnalysis(rawImporter)) {
        debug?.(colors.dim(`[skipped] ${prettifyUrl(rawImporter, root)}`))
        return null
      }

      const msAtStart = debug ? performance.now() : 0
      await initEsModuleLexer()
      let imports!: readonly Import[]
      let exports!: readonly Export[]
      source = stripBomTag(source)
      try {
        ;[imports, exports] = parseWithEsModuleLexer(source)
      } catch (_e: unknown) {
        const e = _e as EsModuleLexerParseError
        const { message, showCodeFrame } = createParseErrorInfo(
          rawImporter,
          source,
        )
        this.error(message, showCodeFrame ? e.idx : undefined)
      }
      const exportNames = exports.flatMap((e) =>
        e.type === 'reexport-all' || e.typeOnly ? [] : [e.name],
      )

      const depsOptimizer = environment.depsOptimizer

      // since we are already in the transform phase of the importer, it must
      // have been loaded so its entry is guaranteed in the module graph.
      const importerModule = moduleGraph.getModuleById(importer)
      if (!importerModule) {
        // This request is no longer valid. It could happen for optimized deps
        // requests. A full reload is going to request this id again.
        // Throwing an outdated error so we properly finish the request with a
        // 504 sent to the browser.
        throwOutdatedRequest(rawImporter)
      }

      if (
        !imports.length &&
        !(this as unknown as TransformPluginContext)._addedImports
      ) {
        const prunedImports = await moduleGraph.updateModuleInfo(
          importerModule,
          new Set(),
          null,
          new Set(),
          null,
          false,
        )
        if (prunedImports) {
          handlePrunedModules(prunedImports, environment)
        }
        debug?.(
          `${timeFrom(msAtStart)} ${colors.dim(
            `[no imports] ${prettifyUrl(rawImporter, root)}`,
          )}`,
        )
        return source
      }

      let hasHMR = false
      let isSelfAccepting = false
      let hasEnv = false
      let needQueryInjectHelper = false
      let s: MagicString | undefined
      const str = () => s || (s = new MagicString(source))
      let isPartiallySelfAccepting = false
      const importedBindings = enablePartialAccept
        ? new Map<string, Set<string>>()
        : null

      const resolveId = async (
        specifier: string,
        pos: number,
        attributes?: Record<string, string>,
        allowUnresolved = false,
      ): Promise<PartialResolvedId | null> => {
        let importerFile = rawImporter

        if (
          depsOptimizer &&
          moduleListContains(depsOptimizer.options.exclude, specifier)
        ) {
          await depsOptimizer.scanProcessing

          // if the dependency encountered in the optimized file was excluded from the optimization
          // the dependency needs to be resolved starting from the original source location of the optimized file
          // because starting from node_modules/.vite will not find the dependency if it was not hoisted
          // (that is, if it is under node_modules directory in the package source of the optimized file)
          for (const optimizedModule of depsOptimizer.metadata.depInfoList) {
            if (!optimizedModule.src) continue // Ignore chunks
            if (optimizedModule.file === importerModule.file) {
              importerFile = optimizedModule.src
            }
          }
        }

        const resolved = await this.resolve(
          specifier,
          { rawId: importerFile, attributes: importerAttributes },
          { attributes },
        ).catch((e) => {
          if (e instanceof Error) {
            ;(e as RollupError).pos ??= pos
          }
          throw e
        })

        // NOTE: resolved.meta is undefined in dev
        if (!resolved || resolved.meta?.['vite:alias']?.noResolved) {
          // in ssr, we should let node handle the missing modules
          if (ssr || (allowUnresolved && !resolved)) {
            return null
          }
          // fix#9534, prevent the importerModuleNode being stopped from propagating updates
          importerModule.isSelfAccepting = false
          moduleGraph._hasResolveFailedErrorModules.add(importerModule)
          return this.error(
            `Failed to resolve import "${specifier}" from "${normalizePath(
              path.relative(process.cwd(), importerFile),
            )}". Does the file exist?`,
            pos,
          )
        }

        // Compatibility: plugin-resolved remote URLs are rewritten as-is.
        if (isExternalUrl(resolved.id)) {
          return { ...resolved, external: true }
        }
        // Compatibility: dev plugins can mark an ID external while relying on
        // import analysis to rewrite it and track it as a local dependency.
        if (resolved.external) {
          return { ...resolved, external: false }
        }
        return resolved
      }

      const resolveImport = async (
        specifier: string,
        pos: number,
        attributes?: Record<string, string>,
      ): Promise<PartialResolvedId | null> => {
        // Optimization: @vite/client already uses its BrowserURL
        if (specifier === clientPublicPath) {
          return { id: specifier, external: true }
        }
        // Compatibility: remote and data imports without aliases bypass resolver
        // hooks, even if a plugin could resolve them to local modules.
        if (
          ((isExternalUrl(specifier) && !specifier.startsWith('file://')) ||
            isDataUrl(specifier)) &&
          !matchAlias(specifier)
        ) {
          return { id: specifier, external: true }
        }
        if (ssr && !matchAlias(specifier)) {
          if (shouldExternalize(environment, specifier, rawImporter)) {
            return { id: specifier, external: true }
          }
          if (isBuiltin(environment.config.resolve.builtins, specifier)) {
            return { id: specifier, external: true }
          }
        }

        // warn imports to non-asset /public files
        if (
          specifier[0] === '/' &&
          !(
            config.assetsInclude(cleanUrl(specifier)) || urlRE.test(specifier)
          ) &&
          checkPublicFile(specifier, config)
        ) {
          return this.error(
            `Cannot import non-asset file ${specifier} which is inside /public. ` +
              `JS/CSS files inside /public are copied as-is on build and ` +
              `can only be referenced via <script src> or <link href> in html. ` +
              `If you want to get the URL of that file, use ${injectQuery(
                specifier,
                'url',
              )} instead.`,
            pos,
          )
        }

        return resolveId(specifier, pos, attributes)
      }

      const getImportModule = async (
        specifier: string,
        resolved: PartialResolvedId | null,
        pos: number,
        forceSkipImportAnalysis: boolean = false,
      ): Promise<{
        moduleUrl: string
        module?: EnvironmentModuleNode
      }> => {
        if (!resolved) {
          return { moduleUrl: browserUrlToModuleUrl(specifier, base) }
        }
        let moduleUrl = resolvedIdToModuleUrl(
          environment,
          resolved.id,
          resolved.attributes,
        )

        let depModule: EnvironmentModuleNode
        try {
          // delay setting `isSelfAccepting` until the file is actually used (#7870)
          // We use an internal function to avoid resolving the url again
          depModule = await moduleGraph._ensureEntryFromUrl(
            moduleUrl,
            canSkipImportAnalysis(moduleUrl) || forceSkipImportAnalysis,
            resolved,
          )
          // check if the dep has been hmr updated. If yes, we need to attach
          // its last updated timestamp to force the browser to fetch the most
          // up-to-date version of this module.
          if (
            environment.config.consumer === 'client' &&
            depModule.lastHMRTimestamp > 0
          ) {
            moduleUrl = injectQuery(
              moduleUrl,
              `t=${depModule.lastHMRTimestamp}`,
            )
          }
        } catch (e: any) {
          // it's possible that the dep fails to resolve (non-existent import)
          // attach location to the missing import
          e.pos = pos
          throw e
        }

        // make the URL browser-valid
        if (environment.config.consumer === 'client') {
          const isRelative = moduleUrl[0] === '.'
          const isSelfImport =
            stringifyModuleId(cleanUrl(resolved.id), resolved.attributes) ===
            stringifyModuleId(cleanUrl(rawImporter), importerAttributes)

          // mark non-js/css imports with `?import`
          if (isExplicitImportRequired(moduleUrl)) {
            moduleUrl = injectQuery(moduleUrl, 'import')
          } else if (
            (isRelative || isSelfImport) &&
            !DEP_VERSION_RE.test(moduleUrl)
          ) {
            // If the ModuleURL isn't a request for a pre-bundled common chunk,
            // for relative js/css imports, or self-module virtual imports
            // (e.g. vue blocks), inherit importer's version query
            // do not do this for unknown type imports, otherwise the appended
            // query can break 3rd party plugin's extension checks.
            const versionMatch = DEP_VERSION_RE.exec(rawImporter)
            if (versionMatch) {
              moduleUrl = injectQuery(moduleUrl, versionMatch[1])
            }
          }
        }

        return {
          moduleUrl,
          module: depModule,
        }
      }

      const orderedImportedUrls: Array<string | undefined> = Array.from({
        length: imports.length,
      })
      const orderedAcceptedUrls: Array<Set<UrlPosition> | undefined> =
        Array.from({ length: imports.length })
      const orderedAcceptedExports: Array<Set<string> | undefined> = Array.from(
        { length: imports.length },
      )

      let _isNodeModeResult = config.legacy?.inconsistentCjsInterop
        ? false
        : undefined
      const isNodeMode = () => {
        _isNodeModeResult ??= isFilePathESM(rawImporter, config.packageCache)
        return _isNodeModeResult
      }
      let _isNodeModeForDynamicImportResult = config.legacy
        ?.inconsistentCjsInterop
        ? false
        : undefined
      const isNodeModeForDynamicImport = () => {
        _isNodeModeForDynamicImportResult ??= isFilePathFormatExplicit(
          rawImporter,
          config.packageCache,
        )
        return _isNodeModeForDynamicImportResult
      }

      await Promise.all(
        imports.map(async (importSpecifier, index) => {
          const {
            start,
            end,
            importStart: expStart,
            importEnd: expEnd,
          } = importSpecifier

          // #2083 User may use escape path, so use the decoded specifier.
          let specifier =
            importSpecifier.type === 'dynamic' && importSpecifier.glob
              ? undefined
              : (importSpecifier.specifier ?? undefined)

          const rawUrl = source.slice(start, end)

          // check import.meta usage
          if (importSpecifier.type === 'import-meta') {
            const prop = source.slice(end, end + 4)
            if (prop === '.hot') {
              hasHMR = true
              const endHot = end + 4 + (source[end + 4] === '?' ? 1 : 0)
              if (source.slice(endHot, endHot + 7) === '.accept') {
                // further analyze accepted modules
                if (source.slice(endHot, endHot + 14) === '.acceptExports') {
                  const importAcceptedExports = (orderedAcceptedExports[index] =
                    new Set<string>())
                  lexAcceptedHmrExports(
                    source,
                    source.indexOf('(', endHot + 14) + 1,
                    importAcceptedExports,
                  )
                  isPartiallySelfAccepting = true
                } else {
                  const importAcceptedUrls = (orderedAcceptedUrls[index] =
                    new Set<UrlPosition>())
                  if (
                    lexAcceptedHmrDeps(
                      source,
                      source.indexOf('(', endHot + 7) + 1,
                      importAcceptedUrls,
                    )
                  ) {
                    isSelfAccepting = true
                  }
                }
              }
            } else if (prop === '.env') {
              hasEnv = true
            }
            return
          } else if (
            specifier === undefined &&
            templateLiteralRE.test(rawUrl)
          ) {
            // If the import has backticks but isn't transformed as a glob import
            // (as there's nothing to glob), check if it's simply a plain string.
            // If so, we can replace the specifier as a plain string to prevent
            // an incorrect "cannot be analyzed" warning.
            if (!(rawUrl.includes('${') && rawUrl.includes('}'))) {
              specifier = rawUrl.replace(templateLiteralRE, '$1')
            }
          }

          const isDynamicImport = importSpecifier.type === 'dynamic'
          const hasViteIgnore =
            isDynamicImport &&
            hasViteIgnoreRE.test(source.slice(expStart, expEnd))
          const isDeferredImport =
            importSpecifier.type === 'static' &&
            importSpecifier.phase === 'defer'

          if (isDeferredImport && !preserveImportDefer) {
            const prefix = source.slice(expStart, start - 1)
            const match = importDeferPrefixRE.exec(stripLiteral(prefix))
            if (match) {
              const deferStart = expStart + match[0].length
              str().remove(deferStart, deferStart + 'defer'.length)
              this.warn(
                '`import defer` is currently lowered to a normal import in unbundled dev mode. ' +
                  'This changes execution timing because side effects run immediately ' +
                  'instead of when the deferred import is first used.',
                deferStart,
              )
            }
          }

          // static import or valid string in dynamic import
          // If resolvable, let's resolve it
          if (specifier !== undefined) {
            let attributes: Record<string, string> | undefined
            if (enableImportAttributes) {
              if (importSpecifier.attributes) {
                attributes = Object.fromEntries(importSpecifier.attributes)
              } else if (
                isDynamicImport &&
                importSpecifier.attributesStart > -1 &&
                // With a trailing comma alone, the lexer points at the closing `)`.
                importSpecifier.attributesStart < expEnd - 1
              ) {
                attributes = parseDynamicImportAttributes(
                  source.slice(expStart, expEnd),
                )
                if (
                  !isInNodeModules(rawImporter) &&
                  !attributes &&
                  !hasViteIgnore
                ) {
                  this.warn(
                    'Vite cannot statically analyze these dynamic import options. ' +
                      'Use a literal `with` object with string-valued attributes or add ' +
                      '`/* @vite-ignore */` inside the import() call to suppress this warning.',
                    importSpecifier.attributesStart,
                  )
                }
              }
            }
            const resolved = await resolveImport(specifier, start, attributes)
            if (
              !isDynamicImport &&
              importSpecifier.attributesStart > -1 &&
              (!enableImportAttributes || (resolved && !resolved.external))
            ) {
              str().remove(end + 1, expEnd)
            }
            if (resolved?.external) {
              if (resolved.id !== specifier) {
                str().overwrite(
                  isDynamicImport ? start : start - 1,
                  isDynamicImport ? end : end + 1,
                  JSON.stringify(resolved.id),
                  { contentOnly: true },
                )
              }
              return
            }
            if (isDynamicImport && attributes && resolved) {
              str().update(
                end,
                expEnd - 1,
                getLineBreaks(source.slice(end, expEnd - 1)),
              )
            }
            const id = resolved?.id
            const { moduleUrl, module } = await getImportModule(
              specifier,
              resolved,
              start,
            )
            const browserUrl = resolved
              ? moduleUrlToBrowserUrl(moduleUrl, ssr ? '' : base)
              : specifier
            if (id != null) {
              environment.safeModulePaths.addId(id)
            }

            if (browserUrl !== specifier) {
              let rewriteDone = false
              // optimizer-emitted imports resolve to the sibling file they
              // name; imports injected by plugins (e.g. @rollup/plugin-inject)
              // still need interop
              const isOptimizerEmittedImport =
                depsOptimizer?.isOptimizedDepFile(rawImporter) &&
                specifier[0] === '.'
              if (
                !preserveImportDefer &&
                !isOptimizerEmittedImport &&
                id != null &&
                depsOptimizer?.isOptimizedDepFile(id) &&
                !optimizedDepChunkRE.test(id)
              ) {
                // for optimized cjs deps, support named imports by rewriting named imports to const assignments.
                // internal optimized chunks don't need es interop and are excluded

                // The browserHash in the resolved ID could be stale in which case there will be a full
                // page reload. We could return a 404 in that case but it is safe to return the request
                const file = cleanUrl(id) // Remove ?v={hash}

                const depInfo = optimizedDepInfoFromFile(
                  depsOptimizer.metadata,
                  file,
                )
                const needsInterop = await optimizedDepNeedsInterop(
                  environment,
                  depsOptimizer.metadata,
                  file,
                )

                if (needsInterop === undefined) {
                  // Non-entry dynamic imports from dependencies will reach here as there isn't
                  // optimize info for them, but they don't need es interop. If the request isn't
                  // a dynamic import, then it is an internal Vite error
                  if (depInfo?.isDynamicEntry) {
                    config.logger.error(
                      colors.red(
                        `Vite Error, ${browserUrl} optimized info should be defined`,
                      ),
                    )
                  }
                } else if (needsInterop) {
                  debug?.(`${browserUrl} needs interop`)
                  interopNamedImports(
                    str(),
                    importSpecifier,
                    browserUrl,
                    index,
                    rawImporter,
                    isDynamicImport
                      ? isNodeModeForDynamicImport()
                      : isNodeMode(),
                    config,
                  )
                  rewriteDone = true
                }
              }
              // If source code imports builtin modules via named imports, the stub proxy export
              // would fail as it's `export default` only. Apply interop for builtin modules to
              // correctly throw the error message.
              else if (
                !preserveImportDefer &&
                id?.startsWith(browserExternalId) &&
                source.slice(expStart, start).includes('{')
              ) {
                interopNamedImports(
                  str(),
                  importSpecifier,
                  browserUrl,
                  index,
                  rawImporter,
                  isNodeMode(),
                  config,
                )
                rewriteDone = true
              }
              if (!rewriteDone) {
                const rewrittenUrl = JSON.stringify(browserUrl)
                const s = isDynamicImport ? start : start - 1
                const e = isDynamicImport ? end : end + 1
                str().overwrite(s, e, rewrittenUrl, {
                  contentOnly: true,
                })
              }
            }

            // record for HMR import chain analysis
            // This check is needed until all remote and data URLs are marked
            // external during resolution and skipped before reaching here.
            const isLocalImport =
              !isExternalUrl(moduleUrl) && !isDataUrl(moduleUrl)
            if (isLocalImport) {
              orderedImportedUrls[index] = moduleUrl
            }

            if (enablePartialAccept && importedBindings) {
              extractImportedBindings(
                module?.id ?? specifier,
                source,
                importSpecifier,
                importedBindings,
              )
            }

            if (
              !isDynamicImport &&
              isLocalImport &&
              environment.config.dev.preTransformRequests
            ) {
              // pre-transform known direct imports
              // These requests will also be registered in transformRequest to be awaited
              // by the deps optimizer
              const url = removeImportQuery(moduleUrl)
              environment.warmupRequest(url)
            }
          } else if (!rawImporter.startsWith(withTrailingSlash(clientDir))) {
            if (!isInNodeModules(rawImporter) && !hasViteIgnore) {
              this.warn(
                `\n` +
                  colors.cyan(importerModule.file) +
                  `\n` +
                  colors.reset(generateCodeFrame(source, start, end)) +
                  colors.yellow(
                    `\nThe above dynamic import cannot be analyzed by Vite.\n` +
                      `See ${colors.blue(
                        `https://vite.dev/guide/features#dynamic-import`,
                      )} ` +
                      `for supported dynamic import formats. ` +
                      `If this is intended to be left as-is, you can use the ` +
                      `/* @vite-ignore */ comment inside the import() call to suppress this warning.\n`,
                  ),
              )
            }

            if (!ssr) {
              if (
                !urlIsStringRE.test(rawUrl) ||
                isExplicitImportRequired(rawUrl.slice(1, -1))
              ) {
                needQueryInjectHelper = true
                str().overwrite(
                  start,
                  end,
                  `__vite__injectQuery(${rawUrl}, 'import')`,
                  { contentOnly: true },
                )
              }
            }
          }
        }),
      )

      const _orderedImportedUrls = orderedImportedUrls.filter(isDefined)
      const importedUrls = new Set<string | EnvironmentModuleNode>(
        _orderedImportedUrls,
      )
      // `importedUrls` will be mixed with watched files for the module graph,
      // `staticImportedUrls` will only contain the static top-level imports and
      // dynamic imports
      const staticImportedUrls = new Set(
        _orderedImportedUrls.map((url) => removeTimestampQuery(url)),
      )
      const acceptedUrls = mergeAcceptedUrls(orderedAcceptedUrls)
      const acceptedExports = mergeAcceptedUrls(orderedAcceptedExports)

      // While we always expect to work with ESM, a classic worker is the only
      // case where it's not ESM and we need to avoid injecting ESM-specific code
      const isClassicWorker =
        rawImporter.includes(WORKER_FILE_ID) &&
        rawImporter.includes('type=classic')

      if (hasEnv && !isClassicWorker) {
        // inject import.meta.env
        str().prepend(getEnv(ssr))
      }

      if (hasHMR && !ssr && !isClassicWorker) {
        debugHmr?.(
          `${
            isSelfAccepting
              ? `[self-accepts]`
              : isPartiallySelfAccepting
                ? `[accepts-exports]`
                : acceptedUrls.size
                  ? `[accepts-deps]`
                  : `[detected api usage]`
          } ${prettifyUrl(rawImporter, root)}`,
        )
        // inject hot context
        str().prepend(
          `import { createHotContext as __vite__createHotContext } from "${clientPublicPath}";` +
            `import.meta.hot = __vite__createHotContext(${JSON.stringify(
              importerModule.url,
            )});`,
        )
      }

      if (needQueryInjectHelper) {
        if (isClassicWorker) {
          str().append('\n' + __vite__injectQuery.toString())
        } else {
          str().prepend(
            `import { injectQuery as __vite__injectQuery } from "${clientPublicPath}";`,
          )
        }
      }

      // normalize and rewrite accepted urls
      const normalizedAcceptedUrls = new Set<string>()
      for (const { url, start, end } of acceptedUrls) {
        const resolved = await resolveId(url, start).catch(() => null)
        if (!resolved || resolved.external) {
          this.error({
            message: `Failed to resolve ${JSON.stringify(url)} from ${rawImporter}.`,
            pos: start,
          })
        }
        const { module: mod } = await getImportModule(url, resolved, start)
        if (!mod) {
          this.error(
            `module was not found for ${JSON.stringify(resolved.id)}`,
            start,
          )
        }
        normalizedAcceptedUrls.add(mod.url)
        str().overwrite(start, end, JSON.stringify(mod.url), {
          contentOnly: true,
        })
      }

      // update the module graph for HMR analysis.
      // The CSS analysis plugin updates the graph for stylesheets.
      // Handle CSS imports with ?raw, ?url, or a built-in import attribute
      // loader here because they produce JavaScript modules.
      if (
        !isCSSRequest(rawImporter) ||
        SPECIAL_QUERY_RE.test(rawImporter) ||
        isModuleTypeOverride(importerAttributes.type)
      ) {
        // attached by pluginContainer.addWatchFile
        const pluginImports = (this as unknown as TransformPluginContext)
          ._addedImports
        if (pluginImports) {
          const fileOnlyImports = new Set<string>()
          const modules = await Promise.all(
            [...pluginImports].map(async (specifier) => {
              const file = path.resolve(specifier)
              const resolved = await resolveId(specifier, 0, undefined, true)
              // a directory can also resolve to its index file
              if (!resolved || tryStatSync(file)?.isDirectory()) {
                fileOnlyImports.add(file)
              }
              if (!resolved || resolved.external) return
              const { moduleUrl } = await getImportModule(
                specifier,
                resolved,
                0,
                true,
              )
              return moduleUrl
            }),
          )
          for (const mod of modules) {
            if (mod != null) importedUrls.add(mod)
          }
          for (const file of fileOnlyImports) {
            importedUrls.add(moduleGraph.createFileOnlyEntry(file))
          }
        }
        // HMR transforms are no-ops in SSR, so an `accept` call will
        // never be injected. Avoid updating the `isSelfAccepting`
        // property for our module node in that case.
        if (ssr && importerModule.isSelfAccepting) {
          isSelfAccepting = true
        }
        // a partially accepted module that accepts all its exports
        // behaves like a self-accepted module in practice
        if (
          !isSelfAccepting &&
          isPartiallySelfAccepting &&
          acceptedExports.size >= exportNames.length &&
          exportNames.every((name) => acceptedExports.has(name))
        ) {
          isSelfAccepting = true
        }
        const prunedImports = await moduleGraph.updateModuleInfo(
          importerModule,
          importedUrls,
          importedBindings,
          normalizedAcceptedUrls,
          isPartiallySelfAccepting ? acceptedExports : null,
          isSelfAccepting,
          staticImportedUrls,
        )
        if (prunedImports) {
          handlePrunedModules(prunedImports, environment)
        }
      }

      debug?.(
        `${timeFrom(msAtStart)} ${colors.dim(
          `[${importedUrls.size} imports rewritten] ${prettifyUrl(
            rawImporter,
            root,
          )}`,
        )}`,
      )

      if (s) {
        return transformStableResult(s, importer, config)
      } else {
        return source
      }
    },
  }
}

function mergeAcceptedUrls<T>(orderedUrls: Array<Set<T> | undefined>) {
  const acceptedUrls = new Set<T>()
  for (const urls of orderedUrls) {
    if (!urls) continue
    for (const url of urls) acceptedUrls.add(url)
  }
  return acceptedUrls
}

export function createParseErrorInfo(
  importer: string,
  source: string,
): { message: string; showCodeFrame: boolean } {
  const isVue = importer.endsWith('.vue')
  const isJsx = importer.endsWith('.jsx') || importer.endsWith('.tsx')
  const maybeJSX = !isVue && isJSRequest(importer)
  const probablyBinary = source.includes(
    '\ufffd' /* unicode replacement character */,
  )

  const msg = isVue
    ? `Install @vitejs/plugin-vue to handle .vue files.`
    : maybeJSX
      ? isJsx
        ? `If you use tsconfig.json, make sure to not set jsx to preserve.`
        : `If you are using JSX, make sure to name the file with the .jsx or .tsx extension.`
      : `You may need to install appropriate plugins to handle the ${path.extname(
          importer,
        )} file format, or if it's an asset, add "**/*${path.extname(
          importer,
        )}" to \`assetsInclude\` in your configuration.`

  return {
    message:
      `Failed to parse source for import analysis because the content ` +
      `contains invalid JS syntax. ` +
      msg,
    showCodeFrame: !probablyBinary,
  }
}

const interopHelper = (m: any, n: boolean) =>
  n || !m?.__esModule
    ? {
        ...((typeof m === 'object' && !Array.isArray(m)) ||
        typeof m === 'function'
          ? m
          : {}),
        default: m,
      }
    : m
const interopHelperStr = interopHelper.toString().replaceAll('\n', '')

export function interopNamedImports(
  str: MagicString,
  importSpecifier: Import,
  rewrittenUrl: string,
  importIndex: number,
  importer: string,
  isNodeMode: boolean,
  config: ResolvedConfig,
): void {
  const source = str.original
  const {
    start,
    end,
    importStart: expStart,
    importEnd: expEnd,
  } = importSpecifier
  if (importSpecifier.type === 'dynamic') {
    // rewrite `import('package')` to expose the default directly
    str.overwrite(
      start,
      end,
      JSON.stringify(rewrittenUrl) + getLineBreaks(source.slice(start, end)),
      { contentOnly: true },
    )
    str.appendLeft(
      expEnd,
      `.then(m => (${interopHelperStr})(m.default, ${+isNodeMode}))`,
    )
  } else {
    const exp = source.slice(expStart, expEnd)
    const rawUrl = source.slice(start, end)
    const rewritten = transformCjsImport(
      exp,
      rewrittenUrl,
      rawUrl,
      importIndex,
      importer,
      isNodeMode,
      config,
    )
    if (rewritten) {
      str.overwrite(
        expStart,
        expEnd,
        rewritten.importLine + getLineBreaks(exp),
        { contentOnly: true },
      )
      if (rewritten.hoistedAssignments) {
        str.appendLeft(
          getFileStartIndex(source),
          rewritten.hoistedAssignments + ';',
        )
      }
    } else {
      // #1439 export * from '...'
      str.overwrite(
        start - 1,
        end + 1,
        JSON.stringify(rewrittenUrl) + getLineBreaks(source.slice(start, end)),
        {
          contentOnly: true,
        },
      )
    }
  }
}

// get line breaks to preserve line count for not breaking source maps
function getLineBreaks(str: string) {
  return str.includes('\n') ? '\n'.repeat(str.split('\n').length - 1) : ''
}

type ImportNameSpecifier = { importedName: string; localName: string }

/**
 * Detect import statements to a known optimized CJS dependency and provide
 * ES named imports interop. We do this by rewriting named imports to a variable
 * assignment to the corresponding property on the `module.exports` of the cjs
 * module. Note this doesn't support dynamic re-assignments from within the cjs
 * module.
 *
 * Note that es-module-lexer treats `export * from '...'` as an import as well,
 * so, we may encounter ExportAllDeclaration here, in which case `undefined`
 * will be returned.
 *
 * Credits \@csr632 via #837
 */
export function transformCjsImport(
  importExp: string,
  url: string,
  rawUrl: string,
  importIndex: number,
  importer: string,
  isNodeMode: boolean,
  config: ResolvedConfig,
): { importLine: string; hoistedAssignments?: string } | undefined {
  const node = parseAst(importExp).body[0]

  // `export * from '...'` may cause unexpected problem, so give it a warning
  if (
    config.command === 'serve' &&
    node.type === 'ExportAllDeclaration' &&
    !node.exported
  ) {
    config.logger.warn(
      colors.yellow(
        `\nUnable to interop \`${importExp}\` in ${importer}, this may lose module exports. Please export "${rawUrl}" as ESM or use named exports instead, e.g. \`export { A, B } from "${rawUrl}"\``,
      ),
    )
  } else if (
    node.type === 'ImportDeclaration' ||
    node.type === 'ExportNamedDeclaration'
  ) {
    if (!node.specifiers.length) {
      return { importLine: `import ${JSON.stringify(url)}` }
    }

    const importNames: ImportNameSpecifier[] = []
    const exportNames: string[] = []
    let defaultExports: string = ''
    for (const spec of node.specifiers) {
      if (spec.type === 'ImportSpecifier') {
        const importedName = getIdentifierNameOrLiteralValue(spec.imported)
        const localName = spec.local.name
        importNames.push({ importedName, localName })
      } else if (spec.type === 'ImportDefaultSpecifier') {
        importNames.push({
          importedName: 'default',
          localName: spec.local.name,
        })
      } else if (spec.type === 'ImportNamespaceSpecifier') {
        importNames.push({ importedName: '*', localName: spec.local.name })
      } else if (spec.type === 'ExportSpecifier') {
        // for ExportSpecifier, local name is same as imported name
        // prefix the variable name to avoid clashing with other local variables
        const importedName = getIdentifierNameOrLiteralValue(spec.local)
        // we want to specify exported name as variable and re-export it
        const exportedName = getIdentifierNameOrLiteralValue(spec.exported)
        if (exportedName === 'default') {
          defaultExports = makeLegalIdentifier(
            `__vite__cjsExportDefault_${importIndex}`,
          )
          importNames.push({ importedName, localName: defaultExports })
        } else {
          const localName = `__vite__cjsExport${
            spec.exported.type === 'Literal'
              ? `L_${getHash(spec.exported.value)}`
              : 'I_' + spec.exported.name
          }`
          importNames.push({ importedName, localName })
          exportNames.push(
            `${localName} as ${spec.exported.type === 'Literal' ? JSON.stringify(exportedName) : exportedName}`,
          )
        }
      }
    }

    // If there is multiple import for same id in one file,
    // importIndex will prevent the cjsModuleName to be duplicate
    const cjsModuleName = makeLegalIdentifier(
      `__vite__cjsImport${importIndex}_${rawUrl}`,
    )
    const importLine = `import ${cjsModuleName} from ${JSON.stringify(url)}`
    const lines: string[] = []
    importNames.forEach(({ importedName, localName }) => {
      if (importedName === '*') {
        lines.push(
          `const ${localName} = (${interopHelperStr})(${cjsModuleName}, ${+isNodeMode})`,
        )
      } else if (importedName === 'default') {
        if (isNodeMode) {
          lines.push(`const ${localName} = ${cjsModuleName}`)
        } else {
          lines.push(
            `const ${localName} = !${cjsModuleName}.__esModule ? ${cjsModuleName} : ${cjsModuleName}.default`,
          )
        }
      } else {
        lines.push(
          `const ${localName} = ${cjsModuleName}[${JSON.stringify(importedName)}]`,
        )
      }
    })
    if (defaultExports) {
      lines.push(`export default ${defaultExports}`)
    }
    if (exportNames.length) {
      lines.push(`export { ${exportNames.join(', ')} }`)
    }

    return { importLine, hoistedAssignments: lines.join('; ') }
  }
}

function getIdentifierNameOrLiteralValue(node: ESTree.ModuleExportName) {
  return node.type === 'Identifier' ? node.name : node.value
}

// Copied from `client/client.ts`. Only needed so we can inline inject this function for classic workers.
function __vite__injectQuery(url: string, queryToInject: string): string {
  // skip urls that won't be handled by vite
  if (url[0] !== '.' && url[0] !== '/') {
    return url
  }

  // can't use pathname from URL since it may be relative like ../
  const pathname = url.replace(/[?#].*$/, '')
  const { search, hash } = new URL(url, 'http://vite.dev')

  return `${pathname}?${queryToInject}${search ? `&` + search.slice(1) : ''}${
    hash || ''
  }`
}
