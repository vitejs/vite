import path from 'node:path'
import MagicString from 'magic-string'
import type { PluginContext } from 'rolldown'
import { exactRegex } from 'rolldown/filter'
import { stripLiteral } from 'strip-literal'
import { escapePath } from 'tinyglobby'
import { cleanUrl, slash, withTrailingSlash } from '../../shared/utils'
import type { ResolvedConfig } from '../config'
import { CLIENT_ENTRY } from '../constants'
import { createBackCompatIdResolver } from '../idResolver'
import type { ResolveIdFn } from '../idResolver'
import type { Plugin } from '../plugin'
import {
  injectQuery,
  isDataUrl,
  isParentDirectory,
  normalizePath,
  transformStableResult,
  tryStatSync,
} from '../utils'
import { fileToUrl } from './asset'
import { hasViteIgnoreRE } from './importAnalysis'
import { preloadHelperId } from './importAnalysisBuild'
import type { InternalResolveOptions } from './resolve'
import { tryFsResolve } from './resolve'

/**
 * Convert `new URL('./foo.png', import.meta.url)` to its resolved built URL
 *
 * Supports template string with dynamic segments:
 * ```
 * new URL(`./dir/${name}.png`, import.meta.url)
 * // transformed to
 * import.meta.glob('./dir/**.png', { eager: true, import: 'default' })[`./dir/${name}.png`]
 * ```
 */
export const assetImportMetaUrlRE: RegExp =
  /\bnew\s+URL\s*\(\s*('[^']+'|"[^"]+"|`[^`]+`)\s*,\s*import\.meta\.url\s*(?:,\s*)?\)/dg

export function assetImportMetaUrlPlugin(config: ResolvedConfig): Plugin {
  const { publicDir } = config
  let assetResolver: ResolveIdFn

  const fsResolveOptions: InternalResolveOptions = {
    ...config.resolve,
    root: config.root,
    isProduction: config.isProduction,
    isBuild: config.command === 'build',
    packageCache: config.packageCache,
    asSrc: true,
  }

  return {
    name: 'vite:asset-import-meta-url',

    applyToEnvironment(environment) {
      return environment.config.consumer === 'client'
    },

    transform: {
      filter: {
        id: {
          exclude: [exactRegex(preloadHelperId), exactRegex(CLIENT_ENTRY)],
        },
        code: assetImportMetaUrlRE,
      },
      async handler(code, id) {
        let s: MagicString | undefined
        const re = new RegExp(assetImportMetaUrlRE)
        const cleanString = stripLiteral(code)

        let match: RegExpExecArray | null
        while ((match = re.exec(cleanString))) {
          const [[startIndex, endIndex], [urlStart, urlEnd]] =
            match.indices as Array<[number, number]>
          if (hasViteIgnoreRE.test(code.slice(startIndex, urlStart))) continue

          const rawUrl = code.slice(urlStart, urlEnd)

          if (!s) s = new MagicString(code)

          // potential dynamic template string
          if (rawUrl[0] === '`' && rawUrl.includes('${')) {
            const queryDelimiterIndex = getQueryDelimiterIndex(rawUrl)
            const hasQueryDelimiter = queryDelimiterIndex !== -1
            const pureUrl = hasQueryDelimiter
              ? rawUrl.slice(0, queryDelimiterIndex) + '`'
              : rawUrl
            const queryString = hasQueryDelimiter
              ? rawUrl.slice(queryDelimiterIndex, -1)
              : ''
            const ast = this.parse(pureUrl)
            const templateLiteral = (ast as any).body[0].expression
            if (templateLiteral.expressions.length) {
              let pattern = buildGlobPattern(templateLiteral)
              if (pattern[0] === '*') {
                // don't transform for patterns like this
                // because users won't intend to do that in most cases
                continue
              }

              // The keys of the `import.meta.glob` result are file paths, so an
              // alias or a subpath import has to be replaced in the lookup key too
              let lookupKey = pureUrl
              if (pattern[0] !== '.' && pattern[0] !== '/') {
                const aliasReplaced = await replaceAliasWithRelativePath(
                  this,
                  pattern,
                  pureUrl,
                  id,
                )
                if (aliasReplaced) {
                  ;({ pattern, lookupKey } = aliasReplaced)
                }
              }

              const globOptions = {
                eager: true,
                import: 'default',
                // A hack to allow 'as' & 'query' exist at the same time
                query: injectQuery(queryString, 'url'),
              }
              s.update(
                startIndex,
                endIndex,
                `new URL((import.meta.glob(${JSON.stringify(
                  pattern,
                )}, ${JSON.stringify(
                  globOptions,
                )}))[${lookupKey}], import.meta.url)`,
              )
              continue
            }
          }

          const url = rawUrl.slice(1, -1)
          if (isDataUrl(url)) {
            continue
          }
          let file: string | undefined
          if (url[0] === '.') {
            file = slash(path.resolve(path.dirname(id), url))
            file = tryFsResolve(file, fsResolveOptions) ?? file
          } else {
            assetResolver ??= createBackCompatIdResolver(config, {
              extensions: [],
              mainFields: [],
              tryIndex: false,
              preferRelative: true,
            })
            file = await assetResolver(this.environment, url, id)
            file ??=
              url[0] === '/'
                ? slash(path.join(publicDir, url))
                : slash(path.resolve(path.dirname(id), url))
          }

          // Get final asset URL. If the file does not exist,
          // we fall back to the initial URL and let it resolve in runtime
          let builtUrlExpr: string | undefined
          if (file) {
            try {
              if (publicDir && isParentDirectory(publicDir, file)) {
                const publicPath = '/' + path.posix.relative(publicDir, file)
                builtUrlExpr = await fileToUrl(this, publicPath, 'js')
              } else {
                builtUrlExpr = await fileToUrl(this, file, 'js')
                // during dev, builtUrl may point to a directory or a non-existing file
                const watchFile = cleanUrl(file)
                if (tryStatSync(watchFile)?.isFile()) {
                  this.addWatchFile(watchFile)
                }
              }
            } catch {
              // do nothing, we'll log a warning after this
            }
          }
          if (!builtUrlExpr) {
            const rawExp = code.slice(startIndex, endIndex)
            config.logger.warnOnce(
              `\n${rawExp} doesn't exist at build time, it will remain unchanged to be resolved at runtime. ` +
                `If this is intended, you can use the /* @vite-ignore */ comment to suppress this warning.`,
            )
            builtUrlExpr = JSON.stringify(url)
          }
          s.update(
            startIndex,
            endIndex,
            // NOTE: add `'' +` to opt-out rolldown's transform: https://github.com/rolldown/rolldown/issues/2745
            `new URL(${builtUrlExpr}, '' + import.meta.url)`,
          )
        }
        if (s) {
          return transformStableResult(s, id, this.environment.config)
        }
      },
    },
  }
}

function buildGlobPattern(ast: any) {
  let pattern = ''
  let lastIsGlob = false
  for (let i = 0; i < ast.quasis.length; i++) {
    const str = ast.quasis[i].value.raw
    if (str) {
      pattern += str
      lastIsGlob = false
    }

    if (ast.expressions[i] && !lastIsGlob) {
      pattern += '*'
      lastIsGlob = true
    }
  }
  return pattern
}

/**
 * Replaces the alias or the subpath import at the start of a glob pattern and its
 * lookup key with the file path relative to the importer.
 *
 * e.g. in `/root/src/main.js`, with `#images/*` pointing to `/root/images/*`
 * - pattern: `#images/*.png` -> `../images/*.png`
 * - lookup key: `#images/${name}.png` -> `../images/${name}.png`
 *
 * Returns `undefined` if the pattern does not point to a file path.
 */
async function replaceAliasWithRelativePath(
  ctx: PluginContext,
  pattern: string,
  lookupKey: string,
  importer: string,
): Promise<{ pattern: string; lookupKey: string } | undefined> {
  const target = await ctx.resolve(pattern, importer, {
    custom: {
      'vite:import-glob': { isSubImportsPattern: pattern[0] === '#' },
    },
  })
  if (!target) return

  const targetPath = normalizePath(target.id)
  const importerPath = normalizePath(cleanUrl(importer))
  if (!path.isAbsolute(targetPath) || !path.isAbsolute(importerPath)) return

  const staticPrefixLength = pattern.indexOf('*')
  const dynamicPart = pattern.slice(staticPrefixLength)
  const dynamicPartIndex = targetPath.lastIndexOf(dynamicPart)
  if (dynamicPartIndex === -1) return

  const dirEnd = targetPath.lastIndexOf('/', dynamicPartIndex)
  const dir = path.posix.relative(
    path.posix.dirname(importerPath),
    targetPath.slice(0, dirEnd) || '/',
  )
  const relativeDir = /^\.\.(?:\/|$)/.test(dir) ? dir : `./${dir}`
  const prefix =
    withTrailingSlash(relativeDir) +
    targetPath.slice(dirEnd + 1, dynamicPartIndex)
  const suffix = targetPath.slice(dynamicPartIndex + dynamicPart.length)

  return {
    pattern: escapePath(prefix) + dynamicPart + escapePath(suffix),
    lookupKey:
      '`' +
      escapeTemplateLiteral(prefix) +
      lookupKey.slice(1 + staticPrefixLength, -1) +
      escapeTemplateLiteral(suffix) +
      '`',
  }
}

function escapeTemplateLiteral(str: string): string {
  return str.replace(/[`\\]|\$\{/g, '\\$&')
}

function getQueryDelimiterIndex(rawUrl: string): number {
  let bracketsStack = 0
  for (let i = 0; i < rawUrl.length; i++) {
    if (rawUrl[i] === '{') {
      bracketsStack++
    } else if (rawUrl[i] === '}') {
      bracketsStack--
    } else if (rawUrl[i] === '?' && bracketsStack === 0) {
      return i
    }
  }
  return -1
}
