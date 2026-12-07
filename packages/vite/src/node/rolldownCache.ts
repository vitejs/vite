import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import colors from 'picocolors'
import type { ResolvedConfig } from './config'
import { VERSION } from './constants'
import type { Environment } from './environment'
import { findInstalledStateFile, findPatchesDir } from './optimizer'
import { findNearestPackageData } from './packages'
import { getPostcssConfigFile } from './plugins/css'
import { isResolveDetailsDebugEnabled } from './plugins/resolve'
import { searchForWorkspaceRoot } from './server/searchRoot'
import { isSourcemapDebugEnabled } from './server/sourcemap'
import { isParentDirectory, normalizePath } from './utils'

/** The `experimental.cache` option of Rolldown. */
export interface RolldownCacheOptions {
  dir: string
  maxAge?: number
  cacheKey: string
  buildDependencies: string[]
  assumeUnchanged?: string[]
}

export function resolveRolldownCacheOptions(
  environment: Environment,
): RolldownCacheOptions | undefined {
  const config = environment.getTopLevelConfig()
  const userOptions = config.experimental.cache
  if (!userOptions) return
  if (config.configFileDependenciesUnknown) {
    // The files that the config file imports must be build dependencies.
    config.logger.warnOnce(
      colors.yellow(
        "`experimental.cache` is off: Vite cannot find the files that the config file imports with `configLoader: 'native'` on this runtime. Use another `configLoader` to turn the cache on.",
      ),
    )
    return
  }
  if (isResolveDetailsDebugEnabled) {
    // A mark in the hook stops only the saving. A result that a run without
    // the flag saved prints no debug lines, and this run would reuse it.
    config.logger.warnOnce(
      colors.yellow(
        '`experimental.cache` is off: `DEBUG=vite:resolve-details` prints debug lines in hooks that the cache skips.',
      ),
    )
    return
  }
  if (
    config.command === 'serve' &&
    isSourcemapDebugEnabled &&
    environment.config.dev.sourcemap.css
  ) {
    // A mark in the hook stops only the saving. A result that a run without
    // the flag saved has no comment, and this run would reuse it.
    config.logger.warnOnce(
      colors.yellow(
        '`experimental.cache` is off: `DEBUG=vite:sourcemap` adds the source map to the code of CSS modules as a comment.',
      ),
    )
    return
  }

  const {
    dir,
    maxAge,
    cacheKey,
    buildDependencies = [],
  } = userOptions === true ? {} : userOptions
  const { root } = config
  // A file above the workspace root can belong to another project, and an
  // install in this project does not change it.
  const installedStateFile = findInstalledStateFile(
    root,
    searchForWorkspaceRoot(root),
  )
  if (!installedStateFile) {
    // Without it, no build dependency covers the packages that the config
    // file imports by name: `configFileDependencies` leaves them out.
    config.logger.warnOnce(
      colors.yellow(
        '`experimental.cache` is off: Vite cannot find a file in which the package manager records the installed packages, such as `node_modules/.package-lock.json` or `node_modules/.pnpm/lock.yaml`.',
      ),
    )
    return
  }
  // A patch changes files under node_modules without changing that file.
  const patchesDir = findPatchesDir(installedStateFile)
  const patchFiles = patchesDir ? listFiles(patchesDir) : []
  // `resolveConfig` loads the PostCSS config when the cache is on.
  const postcssConfigFile = getPostcssConfigFile(config)

  const dependencies = new Set<string>()
  for (const file of [
    config.configFile,
    ...config.configFileDependencies,
    ...getLinkedPackageFiles(config),
    installedStateFile,
    ...patchFiles,
    postcssConfigFile,
    ...buildDependencies,
  ]) {
    if (file) dependencies.add(normalizePath(path.resolve(root, file)))
  }

  const options: RolldownCacheOptions = {
    dir: normalizePath(
      dir
        ? path.resolve(root, dir)
        : path.join(config.cacheDir, 'rolldown-cache'),
    ),
    cacheKey: getConfigCacheKey(environment, cacheKey, postcssConfigFile),
    buildDependencies: [...dependencies],
  }
  if (maxAge !== undefined) options.maxAge = maxAge
  // Safe only when module paths are real paths.
  if (!environment.config.resolve.preserveSymlinks) {
    // Only the files of installed packages, including the ones in
    // `node_modules/.pnpm/<package>/node_modules/<package>`. Tools write
    // folders such as `node_modules/.prisma` without an install, so the
    // installed-packages file does not cover them.
    options.assumeUnchanged = ['**/node_modules/{@*/*,[!.]*}/**']
  }
  return options
}

/**
 * The files of the packages outside `node_modules` (workspace or linked
 * packages) that the config file imports by name. The config loaders keep
 * such an import external, so `configFileDependencies` leaves it out, and an
 * edit to the package changes no installed-packages file.
 */
function getLinkedPackageFiles(config: ResolvedConfig): string[] {
  const files: string[] = []
  const packageDirs = new Set<string>()
  for (const file of config.configFileLinkedPackageImports) {
    const dir = findNearestPackageData(
      path.dirname(file),
      config.packageCache,
    )?.dir
    const normalizedDir = dir && normalizePath(dir)
    // A package that holds the project itself: list only the imported file,
    // not the whole project.
    if (
      !normalizedDir ||
      normalizedDir === config.root ||
      isParentDirectory(normalizedDir, config.root)
    ) {
      files.push(file)
    } else {
      packageDirs.add(normalizedDir)
    }
  }
  for (const dir of packageDirs) {
    files.push(...listPackageFiles(dir))
  }
  return files
}

/** Leaves out installed packages and folders of tools, such as `.turbo`. */
function listPackageFiles(dir: string): string[] {
  const files: string[] = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue
    const file = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      files.push(...listPackageFiles(file))
    } else if (entry.isFile()) {
      files.push(file)
    }
  }
  return files
}

// Runtime state, not config. `webSocketToken` is random in each process.
// `environments` holds the other environments; this one is read through
// the proxy below.
const skippedConfigKeys = new Set([
  'environments',
  'logger',
  'customLogger',
  'packageCache',
  'webSocketToken',
  'safeModulePaths',
  'mainConfig',
])

export function getConfigCacheKey(
  environment: Environment,
  userCacheKey: string | undefined,
  postcssConfigFile?: string | null,
): string {
  const config = environment.config
  // `environment.config` is a proxy: the keys of the environment options,
  // then the top-level config for the rest.
  const keys = new Set([
    ...Object.keys(environment.getTopLevelConfig()),
    ...Object.keys(config),
  ])
  const normalizedConfig: Record<string, unknown> = {}
  for (const key of keys) {
    if (skippedConfigKeys.has(key)) continue
    normalizedConfig[key] = config[key as keyof typeof config]
  }
  // `cacheKey` and `buildDependencies` are inputs of their own, and `dir`
  // and `maxAge` do not change results.
  normalizedConfig.experimental = { ...config.experimental, cache: undefined }
  normalizedConfig.inlineConfig = {
    ...config.inlineConfig,
    customLogger: undefined,
    experimental: config.inlineConfig.experimental && {
      ...config.inlineConfig.experimental,
      cache: undefined,
    },
  }

  return hashForCacheKey({
    environment: environment.name,
    config: normalizedConfig,
    // The define plugin reads it when it runs.
    nodeEnv: process.env.NODE_ENV,
    viteVersion: VERSION,
    userCacheKey,
    // A build dependency covers the content of the file. The path covers a
    // file that is created, removed, or found in another directory.
    postcssConfigFile,
  })
}

// Callbacks into the host never change a result. Like Rolldown's options
// hash, it does not matter whether they are set.
const callbackKeys = new Set(['onLog', 'onwarn', 'onInvalidate'])

/**
 * Hashes a value by the rules of Rolldown's options hash: plain values are
 * hashed, object keys in sorted order, a RegExp by its source and flags, and
 * a function as a fixed tag. Plugins in a `plugins` array add only their
 * names. A class instance that is not a known data type is runtime state and
 * adds only its class name.
 */
export function hashForCacheKey(value: unknown): string {
  const out: string[] = []
  write(value, out, [])
  return crypto.createHash('sha256').update(out.join('')).digest('hex')
}

function write(value: unknown, out: string[], ancestors: object[]): void {
  switch (typeof value) {
    case 'undefined':
      out.push('u')
      return
    case 'boolean':
      out.push(value ? 't' : 'f')
      return
    case 'number':
    case 'bigint':
      out.push(`${typeof value}:${value};`)
      return
    case 'string':
      out.push(JSON.stringify(value))
      return
    case 'symbol':
      out.push('<symbol>')
      return
    case 'function':
      out.push('<function>')
      return
  }
  if (value == null || typeof value !== 'object') {
    out.push('null')
    return
  }

  const cycleIndex = ancestors.indexOf(value)
  if (cycleIndex !== -1) {
    out.push(`<cycle:${ancestors.length - cycleIndex}>`)
    return
  }
  if (value instanceof RegExp) {
    out.push(`regexp:${JSON.stringify(value.source)}${value.flags};`)
    return
  }
  if (value instanceof Date) {
    out.push(`date:${value.getTime()};`)
    return
  }
  if (ArrayBuffer.isView(value)) {
    const bytes = Buffer.from(value.buffer, value.byteOffset, value.byteLength)
    out.push(`bytes:${bytes.toString('base64')};`)
    return
  }
  if (typeof (value as any).then === 'function') {
    out.push('<promise>')
    return
  }

  ancestors.push(value)
  const proto = Object.getPrototypeOf(value)
  if (Array.isArray(value)) {
    out.push('[')
    for (const item of value) {
      write(item, out, ancestors)
      out.push(',')
    }
    out.push(']')
  } else if (proto === Map.prototype || proto === Set.prototype) {
    const entries = [...(value as Map<unknown, unknown> | Set<unknown>)].map(
      (entry) => {
        const entryOut: string[] = []
        write(entry, entryOut, ancestors)
        return entryOut.join('')
      },
    )
    out.push(proto === Map.prototype ? 'map{' : 'set{')
    out.push(entries.sort().join(','), '}')
  } else if (proto === Object.prototype || proto == null) {
    const record = value as Record<string, unknown>
    out.push('{')
    for (const key of Object.keys(record).sort()) {
      const item = record[key]
      if (item === undefined || callbackKeys.has(key)) continue
      out.push(JSON.stringify(key), ':')
      if (key === 'plugins' && Array.isArray(item)) {
        writePlugins(item, out, ancestors)
      } else {
        write(item, out, ancestors)
      }
      out.push(',')
    }
    out.push('}')
  } else {
    out.push(`<instance:${proto?.constructor?.name}>`)
  }
  ancestors.pop()
}

function writePlugins(
  plugins: unknown[],
  out: string[],
  ancestors: object[],
): void {
  out.push('plugins[')
  for (const plugin of plugins.flat(Infinity)) {
    const name =
      plugin && typeof plugin === 'object' && 'name' in plugin
        ? plugin.name
        : undefined
    if (typeof name === 'string') {
      out.push(JSON.stringify(name))
    } else {
      write(plugin, out, ancestors)
    }
    out.push(',')
  }
  out.push(']')
}

function listFiles(dir: string): string[] {
  return fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name))
    .sort()
}
