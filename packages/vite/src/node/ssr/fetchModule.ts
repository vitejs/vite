import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { SourceMap } from 'rolldown'
import type { FetchResult } from 'vite/module-runner'
import type { TransformResult } from '..'
import {
  BUNDLED_DEV_HMR_PATCH_FILENAME,
  MODULE_RUNNER_SOURCEMAPPING_SOURCE,
  SOURCEMAPPING_URL,
} from '../../shared/constants'
import type { ViteFetchResult } from '../../shared/invokeMethods'
import { encodeSourceURL, unwrapId } from '../../shared/utils'
import { tryNodeResolve } from '../plugins/resolve'
import type { BundledDev, BundledDevPayload } from '../server/bundledDev'
import type { DevEnvironment } from '../server/environment'
import { genSourceMapUrl } from '../server/sourcemap'
import {
  isBuiltin,
  isExternalUrl,
  isFilePathESM,
  normalizePath,
} from '../utils'
import { ssrTransform } from './ssrTransform'

export interface FetchModuleOptions {
  cached?: boolean
  inlineSourceMap?: boolean
  separateSourceMap?: boolean
  startOffset?: number
}

/**
 * Fetch module information for Vite module runner.
 * @experimental
 */
export async function fetchModule(
  environment: DevEnvironment,
  url: string,
  importer?: string,
  options: FetchModuleOptions = {},
): Promise<FetchResult> {
  if (
    url.startsWith('data:') ||
    isBuiltin(environment.config.resolve.builtins, url)
  ) {
    return { externalize: url, type: 'builtin' }
  }

  // handle file urls from not statically analyzable dynamic import
  const isFileUrl = url.startsWith('file://')

  if (isExternalUrl(url) && !isFileUrl) {
    return { externalize: url, type: 'network' }
  }

  // if there is no importer, the file is an entry point
  // entry points are always internalized
  if (
    !isFileUrl &&
    importer &&
    url[0] !== '.' &&
    url[0] !== '/' &&
    !isBundledChunkUrl(environment, url)
  ) {
    const { isProduction, root } = environment.config
    const { externalConditions, dedupe, preserveSymlinks } =
      environment.config.resolve

    const resolved = tryNodeResolve(url, importer, {
      mainFields: ['main'],
      conditions: externalConditions,
      externalConditions,
      external: [],
      noExternal: [],
      extensions: ['.js', '.cjs', '.json'],
      dedupe,
      preserveSymlinks,
      tsconfigPaths: false,
      isBuild: false,
      isProduction,
      root,
      packageCache: environment.config.packageCache,
      builtins: environment.config.resolve.builtins,
    })
    if (!resolved) {
      const err: any = new Error(
        `Cannot find module '${url}' imported from '${importer}'`,
      )
      err.code = 'ERR_MODULE_NOT_FOUND'
      throw err
    }
    const file = pathToFileURL(resolved.id).toString()
    const type = isFilePathESM(resolved.id, environment.config.packageCache)
      ? 'module'
      : 'commonjs'
    return { externalize: file, type }
  }

  url = unwrapId(url)

  const bundledDev = environment.bundledDev

  if (bundledDev) {
    return fetchBundledModule(environment, bundledDev, url, importer, options)
  }

  const mod = await environment.moduleGraph.ensureEntryFromUrl(url)
  const cached = !!mod.transformResult

  // if url is already cached, we can just confirm it's also cached on the server
  if (options.cached && cached) {
    return { cache: true }
  }

  let result = await environment.transformRequest(url)

  if (!result) {
    throw new Error(
      `[vite] transform failed for module '${url}'${
        importer ? ` imported from '${importer}'` : ''
      }.`,
    )
  }

  // with `sourcemapForDebugger` on, the map stays inlined: the server writes it
  // into the shared transform result once instead of every runner encoding it
  const separate =
    options.inlineSourceMap !== false &&
    !!options.separateSourceMap &&
    !environment.config.dev.sourcemapForDebugger

  if (options.inlineSourceMap !== false && !separate) {
    result = inlineSourceMap(mod.id!, result, options.startOffset)
  }

  // remove shebang
  if (result.code[0] === '#')
    result.code = result.code.replace(/^#!.*/, (s) => ' '.repeat(s.length))

  const separated = separate
    ? separateSourceMap(mod.id!, result, options.startOffset)
    : undefined

  return {
    code: separated?.code ?? result.code,
    file: mod.file,
    id: mod.id!,
    url: mod.url,
    invalidate: !cached,
    ...(separated && { sourceMap: separated.sourceMap }),
  }
}

async function fetchBundledModule(
  environment: DevEnvironment,
  bundledDev: BundledDev,
  url: string,
  importer: string | undefined,
  options: FetchModuleOptions,
) {
  await bundledDev._waitForInitialBuildSuccess()

  const outDir = normalizePath(
    path.resolve(environment.config.root, environment.config.build.outDir),
  )

  if (url.startsWith(`/${BUNDLED_DEV_HMR_PATCH_FILENAME}?`)) {
    const { payload } = await bundledDev.renderPatch(
      url.slice(BUNDLED_DEV_HMR_PATCH_FILENAME.length + 2),
    )
    // relative imports and the map's sources in the payload resolve like
    // those in the output chunks
    const file = normalizePath(
      path.resolve(outDir, BUNDLED_DEV_HMR_PATCH_FILENAME),
    )
    return transformBundledPayload(
      payload,
      url,
      // unique per request; a stack trace names the payload by this id, so its
      // map sources resolve against outDir
      file + url.slice(BUNDLED_DEV_HMR_PATCH_FILENAME.length + 1),
      file,
      options,
    )
  }

  let fileName: string
  let facadeId: string | undefined

  // Assume this is an entry point that was specified in rolldownOptions.input
  if (!importer) {
    const resolvedEntry = await resolveBundledEntryFilename(
      bundledDev,
      environment.config.root,
      url,
    )
    if (!resolvedEntry) {
      const entrypoints = [...bundledDev.facadeToChunk.keys()]
      throw new Error(
        `[vite] Entrypoint '${url}' was not defined in the config. ` +
          (entrypoints.length
            ? `Available entry points: \n- ${[...bundledDev.facadeToChunk.keys()].join('\n- ')}`
            : `The build did not produce any chunks. Did it finish successfully? See the logs for more information.`),
      )
    }
    ;[facadeId, fileName] = resolvedEntry
  } else if (url[0] === '.') {
    // Importer is reported as a full path on the file system.
    // This happens because we provide the `file` attribute.
    if (importer.startsWith(outDir)) {
      importer = importer.slice(outDir.length + 1)
    }
    fileName = path.posix.join(path.posix.dirname(importer), url)
  } else {
    fileName = url
  }

  const memoryFile = bundledDev.memoryFiles.get(fileName)
  // read with the file: both change only when a new output is stored
  const generation = bundledDev.outputGeneration
  const code = memoryFile?.source
  if (code == null) {
    throw new Error(
      `[vite] the module '${url}' (chunk '${fileName}') ${
        importer ? ` imported from '${importer}'` : ''
      } was not bundled. Is server established?`,
    )
  }
  const map = memoryFile?.sourcemapPath
    ? bundledDev.memoryFiles.get(memoryFile.sourcemapPath)?.source.toString()
    : undefined
  const result: ViteFetchResult = {
    code: code.toString(),
    // To make sure dynamic imports resolve assets correctly.
    // (Dynamic import resolves relative urls with importer url)
    url: fileName,
    id: fileName,
    // The potential position on the file system.
    // We don't actually keep it there, it's virtual.
    file: normalizePath(path.resolve(outDir, fileName)),
    // chunks cannot be invalidated manually
    invalidate: false,
    // TODO: seems like rolldown uses `process.cwd()` instead of `config.root`
    // We need this because __rolldown_runtime__ keeps modules internally
    // And after HMR there is no other way to receive the updated exports
    rolldownModuleId: facadeId
      ? normalizePath(path.relative(process.cwd(), facadeId))
      : undefined,
    rolldownGeneration: generation,
  }
  // TODO: this should be done in rolldown, there is already a function for it
  // output.format = 'module-runner'
  // See https://github.com/rolldown/rolldown/issues/8376
  const ssrResult = await ssrTransform(
    result.code,
    map ? JSON.parse(map) : null,
    result.file!,
    result.code,
  )
  if (!ssrResult) {
    throw new Error(`[vite] cannot apply ssr transform to '${url}'.`)
  }
  result.code = ssrResult.code
  if (options.inlineSourceMap !== false) {
    result.code = inlineSourceMap(
      result.id,
      ssrResult,
      options.startOffset,
    ).code
  }

  // remove shebang
  if (result.code[0] === '#')
    result.code = result.code.replace(/^#!.*/, (s) => ' '.repeat(s.length))

  return result
}

async function transformBundledPayload(
  payload: BundledDevPayload,
  url: string,
  id: string,
  file: string,
  options: FetchModuleOptions,
): Promise<ViteFetchResult> {
  // See https://github.com/rolldown/rolldown/issues/8376
  const ssrResult = await ssrTransform(
    payload.code,
    payload.map ? JSON.parse(payload.map) : null,
    file,
    payload.code,
  )
  if (!ssrResult) {
    throw new Error(`[vite] cannot apply ssr transform to '${url}'.`)
  }
  let resultCode = ssrResult.code
  if (options.inlineSourceMap !== false) {
    resultCode = inlineSourceMap(id, ssrResult, options.startOffset).code
  }
  return { code: resultCode, url, id, file, invalidate: false }
}

const OTHER_SOURCE_MAP_REGEXP = new RegExp(
  `//# ${SOURCEMAPPING_URL}=data:application/json[^,]+base64,[A-Za-z0-9+/=]+$`,
  'gm',
)

const INLINED_MAP_PREFIX = `${MODULE_RUNNER_SOURCEMAPPING_SOURCE}\n//# ${SOURCEMAPPING_URL}=`

function inlineSourceMap(
  id: string,
  result: TransformResult,
  startOffset: number | undefined,
) {
  const map = result.map

  if (
    !map ||
    !('version' in map) ||
    result.code.includes(MODULE_RUNNER_SOURCEMAPPING_SOURCE)
  )
    return result

  result.code = `${withSourceURL(id, result.code)}${INLINED_MAP_PREFIX}${genSourceMapUrl(offsetSourceMap(map, startOffset))}\n`

  return result
}

interface SeparatedSourceMap {
  startOffset: number | undefined
  code: string
  sourceMap: string
}

// Runners share a transform result until the module is invalidated, so the map
// is separated once per result. Unlike `inlineSourceMap`, this can't cache by
// writing to `result`, because runners that want the map inlined read it too.
const separatedSourceMaps = new WeakMap<TransformResult, SeparatedSourceMap>()

function separateSourceMap(
  id: string,
  result: TransformResult,
  startOffset: number | undefined,
): SeparatedSourceMap | undefined {
  const map = result.map
  if (!map || !('version' in map)) return

  const cached = separatedSourceMaps.get(result)
  if (cached && cached.startOffset === startOffset) return cached

  // if a runner with inline maps fetched this transform result first, the code
  // already ends with the sourceURL and the trailer `inlineSourceMap` wrote
  const code = result.code
  const trailer = code.lastIndexOf(INLINED_MAP_PREFIX)
  const isInlined =
    trailer !== -1 &&
    code.indexOf('\n', trailer + INLINED_MAP_PREFIX.length) === code.length - 1

  const separated = {
    startOffset,
    code: isInlined ? code.slice(0, trailer) : withSourceURL(id, code),
    // runners only map positions, so they don't need a copy of the sources
    sourceMap: JSON.stringify({
      ...offsetSourceMap(map, startOffset),
      sourcesContent: undefined,
    }),
  }
  separatedSourceMaps.set(result, separated)
  return separated
}

function withSourceURL(id: string, code: string) {
  // to reduce the payload size, we only keep vite node source map, because it's also the only one we use
  OTHER_SOURCE_MAP_REGEXP.lastIndex = 0
  if (OTHER_SOURCE_MAP_REGEXP.test(code))
    code = code.replace(OTHER_SOURCE_MAP_REGEXP, '')

  return `${code.trimEnd()}\n//# sourceURL=${encodeSourceURL(id)}\n`
}

function offsetSourceMap(map: SourceMap, startOffset: number | undefined) {
  return startOffset
    ? { ...map, mappings: ';'.repeat(startOffset) + map.mappings }
    : map
}

function isBundledChunkUrl(environment: DevEnvironment, url: string) {
  return environment.bundledDev?.memoryFiles.has(url)
}

async function resolveBundledEntryFilename(
  environment: BundledDev,
  root: string,
  url: string,
): Promise<[facadeId: string | undefined, chunkName: string] | undefined> {
  if (environment.memoryFiles.has(url)) {
    return [undefined, url]
  }
  // Already resolved by the user to be a url
  if (environment.facadeToChunk.has(url)) {
    return [url, environment.facadeToChunk.get(url)!]
  }
  const facadeId = await environment.resolveEntryFacade(url)
  if (facadeId && environment.facadeToChunk.has(facadeId)) {
    return [facadeId, environment.facadeToChunk.get(facadeId)!]
  }
  const moduleId = normalizePath(
    url.startsWith('file://')
      ? // new URL(path)
        fileURLToPath(url)
      : // ./index.js
        // NOTE: we don't try to find it if extension is not passed
        // It will throw an error instead
        path.resolve(root, url),
  )
  if (environment.facadeToChunk.get(moduleId)) {
    return [moduleId, environment.facadeToChunk.get(moduleId)!]
  }
  if (url[0] === '/') {
    const tryAbsoluteUrl = path.posix.join(root, url)
    const absoluteChunk = environment.facadeToChunk.get(tryAbsoluteUrl)
    if (absoluteChunk) {
      return [tryAbsoluteUrl, absoluteChunk]
    }
  }
}
