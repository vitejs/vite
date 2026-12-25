import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import convertSourceMap from 'convert-source-map'
import colors from 'picocolors'
import type { ExistingRawSourceMap, SourceMap } from 'rolldown'
import { cleanUrl, joinUrlSegments, slash } from '../../shared/utils'
import type { ResolvedConfig } from '../config'
import type { Logger } from '../logger'
import {
  blankReplacer,
  createDebugger,
  isExternalUrl,
  isParentDirectory,
  normalizePath,
} from '../utils'

const debug = createDebugger('vite:sourcemap', {
  onlyWhenFocused: true,
})

/**
 * Given a file path inside node_modules, returns the package root directory.
 * For scoped packages like `node_modules/@scope/pkg/dist/foo.js`, returns `node_modules/@scope/pkg`.
 * Returns `undefined` if the file is not inside node_modules.
 */
export function getNodeModulesPackageRoot(
  filePath: string,
): string | undefined {
  const normalized = normalizePath(filePath)
  const nodeModulesIndex = normalized.lastIndexOf('/node_modules/')
  if (nodeModulesIndex === -1) return undefined

  const packageStart = nodeModulesIndex + '/node_modules/'.length
  const rest = normalized.slice(packageStart)
  const firstSlash = rest.indexOf('/')

  let packageName: string
  if (rest.startsWith('@')) {
    // scoped package: @scope/pkg
    const secondSlash = rest.indexOf('/', firstSlash + 1)
    packageName = secondSlash === -1 ? rest : rest.slice(0, secondSlash)
  } else {
    packageName = firstSlash === -1 ? rest : rest.slice(0, firstSlash)
  }
  return normalized.slice(0, packageStart) + packageName
}

// Virtual modules should be prefixed with a null byte to avoid a
// false positive "missing source" warning. We also check for certain
// prefixes used for special handling in esbuildDepPlugin.
const virtualSourceRE = /^(?:dep:|browser-external:|virtual:)|\0/

export interface SourceMapLike {
  sources: (string | null)[]
  sourcesContent?: (string | null)[]
  sourceRoot?: string
}

export function getDevCssSourcemapSources(
  map: SourceMapLike,
  config: Pick<ResolvedConfig, 'root' | 'base' | 'server'>,
  cssFile?: string,
): string[] {
  if (map.sourceRoot) return map.sources

  const windows = /^[a-z]:\//i.test(config.root)
  const filePath = windows ? path.win32 : path
  const cssDir =
    cssFile && isParentDirectory(config.root, cssFile)
      ? filePath.dirname(cssFile)
      : undefined
  const base = joinUrlSegments(
    cssFile ? '' : (config.server.origin ?? ''),
    config.base,
  )

  return map.sources.map((source) => {
    // Keep plugin-provided URLs and virtual IDs intact.
    if (
      !source ||
      virtualSourceRE.test(source) ||
      isExternalUrl(source) ||
      !filePath.isAbsolute(source)
    ) {
      return source
    }
    // Outside the project, identify the file without giving it a Vite URL.
    // The source text is already embedded in the map.
    const file = windows ? slash(source) : source
    if (!isParentDirectory(config.root, file)) {
      return pathToFileURL(file, { windows: windows || undefined }).href
    }

    const relative = slash(filePath.relative(cssDir ?? config.root, file))
    const encoded = encodeURI(relative)
      .replaceAll('#', '%23')
      .replaceAll('?', '%3F')
    // Style tags inherit the page URL, so their sources need a fixed base.
    if (!cssDir) return joinUrlSegments(base, encoded)
    return /^[^/]+:/.test(encoded) ? './' + encoded : encoded
  })
}

async function computeSourceRoute(map: SourceMapLike, file: string) {
  let sourceRoot: string | undefined
  try {
    // The source root is undefined for virtual modules and permission errors.
    sourceRoot = await fsp.realpath(
      path.resolve(path.dirname(file), map.sourceRoot || ''),
    )
  } catch {}
  return sourceRoot
}

export async function injectSourcesContent(
  map: SourceMapLike,
  file: string,
  logger: Logger,
): Promise<void> {
  if (map.sourceRoot && isExternalUrl(map.sourceRoot)) {
    return
  }

  let sourceRootPromise: Promise<string | undefined>

  const packageRoot = getNodeModulesPackageRoot(file)
  const missingSources: string[] = []
  const sourcesContent = map.sourcesContent || []
  const sourcesContentPromises: Promise<void>[] = []
  for (let index = 0; index < map.sources.length; index++) {
    const sourcePath = map.sources[index]
    if (
      sourcesContent[index] == null &&
      sourcePath &&
      !isExternalUrl(sourcePath) &&
      !virtualSourceRE.test(sourcePath)
    ) {
      sourcesContentPromises.push(
        (async () => {
          // inject content from source file when sourcesContent is null
          sourceRootPromise ??= computeSourceRoute(map, file)
          const sourceRoot = await sourceRootPromise
          let resolvedSourcePath = cleanUrl(decodeURI(sourcePath))
          if (sourceRoot) {
            resolvedSourcePath = path.resolve(sourceRoot, resolvedSourcePath)
          }
          // Block path traversal outside the package boundary for node_modules
          // A malicious package may point to a sensitive file
          if (packageRoot) {
            const resolvedSourcePathNormalized = normalizePath(
              path.resolve(resolvedSourcePath),
            )
            if (!isParentDirectory(packageRoot, resolvedSourcePathNormalized)) {
              sourcesContent[index] = null
              logger.warnOnce(
                colors.yellow(
                  `Sourcemap for ${JSON.stringify(file)} points to a source file outside its package: ${JSON.stringify(resolvedSourcePathNormalized)}`,
                ),
              )
              return
            }
          }
          sourcesContent[index] = await fsp
            .readFile(resolvedSourcePath, 'utf-8')
            .catch(() => {
              missingSources.push(resolvedSourcePath)
              return null
            })
        })(),
      )
    }
  }

  await Promise.all(sourcesContentPromises)

  map.sourcesContent = sourcesContent

  // Use this command…
  //    DEBUG="vite:sourcemap" vite build
  // …to log the missing sources.
  if (missingSources.length) {
    logger.warnOnce(`Sourcemap for "${file}" points to missing source files`)
    debug?.(`Missing sources:\n  ` + missingSources.join(`\n  `))
  }
}

export function genSourceMapUrl(map: SourceMap | string): string {
  if (typeof map !== 'string') {
    map = JSON.stringify(map)
  }
  return `data:application/json;base64,${Buffer.from(map).toString('base64')}`
}

export function getCodeWithSourcemap(
  type: 'js' | 'css',
  code: string,
  map: SourceMap,
): string {
  if (debug) {
    code += `\n/*${JSON.stringify(map, null, 2).replace(/\*\//g, '*\\/')}*/\n`
  }

  if (type === 'js') {
    code += `\n//# sourceMappingURL=${genSourceMapUrl(map)}`
  } else if (type === 'css') {
    code += `\n/*# sourceMappingURL=${genSourceMapUrl(map)} */`
  }

  return code
}

export function applySourcemapIgnoreList(
  map: ExistingRawSourceMap,
  sourcemapPath: string,
  sourcemapIgnoreList: (sourcePath: string, sourcemapPath: string) => boolean,
  logger?: Logger,
): void {
  let { x_google_ignoreList } = map
  if (x_google_ignoreList === undefined) {
    x_google_ignoreList = []
  }
  // `ignoreList` is the standardized field and Chrome prefers it over the
  // deprecated `x_google_ignoreList` extension when both are present, so
  // the matched indexes are added to both to keep them in sync.
  // https://github.com/vitejs/vite/issues/24440
  let { ignoreList } = map
  if (ignoreList === undefined) {
    ignoreList = []
  }
  if (map.sources) {
    for (
      let sourcesIndex = 0;
      sourcesIndex < map.sources.length;
      ++sourcesIndex
    ) {
      const sourcePath = map.sources[sourcesIndex]
      if (!sourcePath) continue

      const shouldIgnore = sourcemapIgnoreList(
        path.isAbsolute(sourcePath)
          ? sourcePath
          : path.resolve(path.dirname(sourcemapPath), sourcePath),
        sourcemapPath,
      )
      if (logger && typeof shouldIgnore !== 'boolean') {
        logger.warn('sourcemapIgnoreList function must return a boolean.')
      }

      if (shouldIgnore) {
        if (!x_google_ignoreList.includes(sourcesIndex)) {
          x_google_ignoreList.push(sourcesIndex)
        }
        if (!ignoreList.includes(sourcesIndex)) {
          ignoreList.push(sourcesIndex)
        }
      }
    }

    if (x_google_ignoreList.length > 0) {
      if (!map.x_google_ignoreList)
        map.x_google_ignoreList = x_google_ignoreList
      if (!map.ignoreList) map.ignoreList = ignoreList
    }
  }
}

export function extractSourcemapFromFile(
  code: string,
  filePath: string,
  logger: Logger,
): { code: string; map: SourceMap } | undefined {
  const map = (
    convertSourceMap.fromSource(code) ||
    convertSourceMap.fromMapFileSource(
      code,
      createConvertSourceMapReadMap(filePath, logger),
    )
  )?.toObject()

  if (map) {
    return {
      code: code.replace(convertSourceMap.mapFileCommentRegex, blankReplacer),
      map,
    }
  }
}

function createConvertSourceMapReadMap(
  originalFileName: string,
  logger: Logger,
) {
  const packageRoot = getNodeModulesPackageRoot(originalFileName)
  return (filename: string) => {
    const resolvedPath = path.resolve(path.dirname(originalFileName), filename)
    if (
      packageRoot &&
      !isParentDirectory(packageRoot, normalizePath(resolvedPath))
    ) {
      logger.warnOnce(
        colors.yellow(
          `Sourcemap in "${originalFileName}" references a map file outside its package: "${filename}"`,
        ),
      )
      return '{}'
    }
    return fs.readFileSync(resolvedPath, 'utf-8')
  }
}
