import path from 'node:path'
import colors from 'picocolors'
import type {
  ExternalOption,
  InputOption,
  InternalModuleFormat,
  LogLevel,
  LogOrStringHandler,
  MinimalPluginContext,
  ModuleFormat,
  OutputAsset,
  OutputBundle,
  OutputChunk,
  OutputOptions,
  PluginContext,
  RenderedBundle,
  RenderedChunk,
  RolldownBuild,
  RolldownOptions,
  RolldownOutput,
  RolldownWatcher,
  RollupError,
  RollupLog,
  WarningHandlerWithDefault,
  WatcherOptions,
} from 'rolldown'
import { viteLoadFallbackPlugin as nativeLoadFallbackPlugin } from 'rolldown/experimental'
import type { RollupCommonJSOptions } from '#dep-types/commonjs'
import type { RollupDynamicImportVarsOptions } from '#dep-types/dynamicImportVars'
import type { EsbuildTarget } from '#types/internal/esbuildOptions'
import type { AssetMetadata, ChunkMetadata } from '#types/metadata'
import { cleanUrl, joinUrlSegments } from '../shared/utils'
import type { PartialEnvironment } from './baseEnvironment'
import { BaseEnvironment } from './baseEnvironment'
import {
  isRelativeBuiltUrl,
  relativeBuiltUrl,
  renderBuiltAssetUrl,
} from './builtUrl'
import type {
  EnvironmentOptions,
  InlineConfig,
  ResolvedConfig,
  ResolvedEnvironmentOptions,
} from './config'
import { resolveConfig } from './config'
import {
  DEFAULT_ASSETS_INLINE_LIMIT,
  ESBUILD_BASELINE_WIDELY_AVAILABLE_TARGET,
  ROLLUP_HOOKS,
  VERSION,
  CSS_LANGS_RE,
} from './constants'
import {
  isFutureDeprecationEnabled,
  warnFutureDeprecation,
} from './deprecations'
import type { Environment } from './environment'
import { type Logger } from './logger'
import { findNearestMainPackageData, findNearestPackageData } from './packages'
import type { PackageCache } from './packages'
import { perEnvironmentPlugin } from './plugin'
import type { MinimalPluginContextWithoutEnvironment, Plugin } from './plugin'
import { getHookHandler, getPluginHookHandler } from './plugins'
import { buildEsbuildPlugin } from './plugins/esbuild'
import { buildImportAnalysisPlugin } from './plugins/importAnalysisBuild'
import { type LicenseOptions, licensePlugin } from './plugins/license'
import { type Manifest, manifestPlugin } from './plugins/manifest'
import { prepareOutDirPlugin } from './plugins/prepareOutDir'
import { renderBuiltImportsPlugin } from './plugins/renderBuiltImports'
import { buildReporterPlugin } from './plugins/reporter'
import { type TerserOptions, terserPlugin } from './plugins/terser'
import { webWorkerPostPlugin } from './plugins/worker'
import {
  BasicMinimalPluginContext,
  basePluginContextMeta,
} from './server/pluginContainer'
import { ssrManifestPlugin } from './ssr/ssrManifestPlugin'
import type { RollupPluginHooks } from './typeUtils'
import {
  arraify,
  asyncFlatten,
  createDebugger,
  displayTime,
  encodeURIPath,
  getPkgName,
  isInNodeModules,
  mergeConfig,
  mergeWithDefaults,
  normalizePath,
  partialEncodeURIPath,
  setupRollupOptionCompat,
  unique,
} from './utils'
import {
  convertToWatcherOptions,
  getResolvedOutDirs,
  resolveChokidarOptions,
  resolveEmptyOutDir,
} from './watch'

export interface BuildEnvironmentOptions {
  /**
   * Compatibility transform target. The transform is performed with Oxc
   * Transformer and the lowest supported target is es2015. Note this only
   * handles syntax transformation and does not cover polyfills
   *
   * Default: 'baseline-widely-available' - transpile targeting browsers that
   * are included in the Baseline Widely Available on 2026-01-01.
   * (Chrome 111+, Edge 111+, Firefox 114+, Safari 16.4+).
   *
   * Another special value is 'esnext' - which only performs minimal transpiling
   * (for minification compat).
   *
   * For custom targets, see the Oxc Transformer docs for more details:
   * https://oxc.rs/docs/guide/usage/transformer/lowering#target
   * @default 'baseline-widely-available'
   */
  target?: 'baseline-widely-available' | EsbuildTarget | false
  /**
   * whether to inject module preload polyfill.
   * Note: does not apply to library mode.
   * @default true
   * @deprecated use `modulePreload.polyfill` instead
   */
  polyfillModulePreload?: boolean
  /**
   * Configure module preload
   * Note: does not apply to library mode.
   * @default true
   */
  modulePreload?: boolean | ModulePreloadOptions
  /**
   * Directory relative from `root` where build output will be placed. If the
   * directory exists, it will be removed before the build.
   * @default 'dist'
   */
  outDir?: string
  /**
   * Directory relative from `outDir` where the built js/css/image assets will
   * be placed.
   * @default 'assets'
   */
  assetsDir?: string
  /**
   * Static asset files smaller than this number (in bytes) will be inlined as
   * base64 strings. If a callback is passed, a boolean can be returned to opt-in
   * or opt-out of inlining. If nothing is returned the default logic applies.
   *
   * Default limit is `4096` (4 KiB). Set to `0` to disable.
   * @default 4096
   */
  assetsInlineLimit?:
    | number
    | ((filePath: string, content: Buffer) => boolean | undefined)
  /**
   * Whether to code-split CSS. When enabled, CSS in async chunks will be
   * inlined as strings in the chunk and inserted via dynamically created
   * style tags when the chunk is loaded.
   * @default true
   */
  cssCodeSplit?: boolean
  /**
   * An optional separate target for CSS minification.
   * As targets can only be configured for mainstream browsers,
   * users may need this option when they are targeting
   * a niche browser that comes with most modern JavaScript features
   * but has poor CSS support, e.g. Android WeChat WebView, which
   * doesn't support the #RGBA syntax.
   * When `build.cssMinify` is `lightningcss` (the default), this
   * option takes precedence over `css.lightningcss.targets` for the
   * minification step.
   * @default target
   */
  cssTarget?: EsbuildTarget | false
  /**
   * Override CSS minification specifically instead of defaulting to `build.minify`,
   * so you can configure minification for JS and CSS separately.
   * @default 'lightningcss', but false if build.minify is disabled for client build
   */
  cssMinify?: boolean | 'lightningcss' | 'esbuild'
  /**
   * If `true`, a separate sourcemap file will be created. If 'inline', the
   * sourcemap will be appended to the resulting output file as data URI.
   * 'hidden' works like `true` except that the corresponding sourcemap
   * comments in the bundled files are suppressed.
   * @default false
   */
  sourcemap?: boolean | 'inline' | 'hidden'
  /**
   * Set to `false` to disable minification, or specify the minifier to use.
   * Available options are 'oxc' or 'terser' or 'esbuild'.
   * @default 'oxc' for client build, false for SSR build
   */
  minify?: boolean | 'oxc' | 'terser' | 'esbuild'
  /**
   * Options for terser
   * https://terser.org/docs/api-reference#minify-options
   *
   * In addition, you can also pass a `maxWorkers: number` option to specify the
   * max number of workers to spawn. Defaults to the number of CPUs minus 1.
   */
  terserOptions?: TerserOptions
  /**
   * Whether to use import maps feature to optimize chunk caching efficiency.
   * @default false
   * @experimental
   */
  chunkImportMap?: boolean
  /**
   * Alias to `rolldownOptions`
   * @deprecated Use `rolldownOptions` instead.
   */
  rollupOptions?: RolldownOptions
  /**
   * Will be merged with internal rolldown options.
   * https://rolldown.rs/reference/Interface.RolldownOptions
   */
  rolldownOptions?: RolldownOptions
  /**
   * Options to pass on to `@rollup/plugin-commonjs`
   * @deprecated This option is no-op and will be removed in future versions.
   */
  commonjsOptions?: RollupCommonJSOptions
  /**
   * Options to pass on to `@rollup/plugin-dynamic-import-vars`
   */
  dynamicImportVarsOptions?: RollupDynamicImportVarsOptions
  /**
   * Whether to write bundle to disk
   * @default true
   */
  write?: boolean
  /**
   * Empty outDir on write.
   * @default true when outDir is a sub directory of project root
   */
  emptyOutDir?: boolean | null
  /**
   * Copy the public directory to outDir on write.
   * @default true
   */
  copyPublicDir?: boolean
  /**
   * Whether to emit a `.vite/license.md` file that includes all bundled dependencies'
   * licenses. Pass an object to customize the output file name.
   * @default false
   */
  license?: boolean | LicenseOptions
  /**
   * Whether to emit a .vite/manifest.json in the output dir to map hash-less filenames
   * to their hashed versions. Useful when you want to generate your own HTML
   * instead of using the one generated by Vite.
   *
   * Example:
   *
   * ```json
   * {
   *   "main.js": {
   *     "file": "main.68fe3fad.js",
   *     "css": "main.e6b63442.css",
   *     "imports": [...],
   *     "dynamicImports": [...]
   *   }
   * }
   * ```
   * @default false
   */
  manifest?: boolean | string
  /**
   * Build in library mode. The value should be the global name of the lib in
   * UMD mode. This will produce esm + cjs + umd bundle formats with default
   * configurations that are suitable for distributing libraries.
   * @default false
   */
  lib?: LibraryOptions | false
  /**
   * Produce SSR oriented build. Note this requires specifying SSR entry via
   * `rolldownOptions.input`.
   * @default false
   */
  ssr?: boolean | string
  /**
   * Generate SSR manifest for determining style links and asset preload
   * directives in production.
   * @default false
   */
  ssrManifest?: boolean | string
  /**
   * Emit assets during SSR.
   * @default false
   */
  ssrEmitAssets?: boolean
  /**
   * Emit assets during build. Frameworks can set environments.ssr.build.emitAssets
   * By default, it is true for the client and false for other environments.
   */
  emitAssets?: boolean
  /**
   * Set to false to disable reporting compressed chunk sizes.
   * Can slightly improve build speed.
   * @default true
   */
  reportCompressedSize?: boolean
  /**
   * Adjust chunk size warning limit (in kB).
   * @default 500
   */
  chunkSizeWarningLimit?: number
  /**
   * Rollup watch options
   * https://rollupjs.org/configuration-options/#watch
   * @default null
   */
  watch?: WatcherOptions | null
  /**
   * create the Build Environment instance
   */
  createEnvironment?: (
    name: string,
    config: ResolvedConfig,
  ) => Promise<BuildEnvironment> | BuildEnvironment
}

export type BuildOptions = BuildEnvironmentOptions

export interface LibraryOptions {
  /**
   * Path of library entry.
   * Defaults to the top-level `input` option when omitted.
   */
  entry?: InputOption
  /**
   * The name of the exposed global variable. Required when the `formats` option includes
   * `umd` or `iife`
   */
  name?: string
  /**
   * Output bundle formats. Defaults to `['es', 'umd']` for a single entry, or
   * `['es', 'cjs']` for multiple entries (`umd` and `iife` do not support
   * multiple entries).
   * @default ['es', 'umd']
   */
  formats?: LibraryFormats[]
  /**
   * The name of the package file output. The default file name is the name option
   * of the project package.json. It can also be defined as a function taking the
   * format as an argument.
   */
  fileName?: string | ((format: ModuleFormat, entryName: string) => string)
  /**
   * The name of the CSS file output if the library imports CSS. Defaults to the
   * same value as `build.lib.fileName` if it's set a string, otherwise it falls
   * back to the name option of the project package.json.
   */
  cssFileName?: string
}

export type LibraryFormats = 'es' | 'cjs' | 'umd' | 'iife' // | 'system'

export interface ModulePreloadOptions {
  /**
   * Whether to inject a module preload polyfill.
   * Note: does not apply to library mode.
   * @default true
   */
  polyfill?: boolean
  /**
   * Resolve the list of dependencies to preload for a given dynamic import
   * @experimental
   */
  resolveDependencies?: ResolveModulePreloadDependenciesFn
}
export interface ResolvedModulePreloadOptions {
  polyfill: boolean
  resolveDependencies?: ResolveModulePreloadDependenciesFn
}

export type ResolveModulePreloadDependenciesFn = (
  filename: string,
  deps: string[],
  context: {
    hostId: string
    hostType: 'html' | 'js'
  },
) => string[]

export interface ResolvedBuildEnvironmentOptions extends Required<
  Omit<BuildEnvironmentOptions, 'polyfillModulePreload'>
> {
  modulePreload: false | ResolvedModulePreloadOptions
}

export interface ResolvedBuildOptions extends Required<
  Omit<BuildOptions, 'polyfillModulePreload'>
> {
  modulePreload: false | ResolvedModulePreloadOptions
}

const _buildEnvironmentOptionsDefaults = Object.freeze({
  target: 'baseline-widely-available',
  /** @deprecated */
  polyfillModulePreload: true,
  modulePreload: true,
  outDir: 'dist',
  assetsDir: 'assets',
  assetsInlineLimit: DEFAULT_ASSETS_INLINE_LIMIT,
  // cssCodeSplit
  // cssTarget
  // cssMinify
  sourcemap: false,
  // minify
  terserOptions: {},
  chunkImportMap: false,
  rolldownOptions: {},
  commonjsOptions: {
    include: [/node_modules/],
    extensions: ['.js', '.cjs'],
  },
  dynamicImportVarsOptions: {
    exclude: [/node_modules/],
  },
  write: true,
  emptyOutDir: null,
  copyPublicDir: true,
  license: false,
  manifest: false,
  lib: false,
  // ssr
  ssrManifest: false,
  ssrEmitAssets: false,
  // emitAssets
  reportCompressedSize: true,
  chunkSizeWarningLimit: 500,
  watch: null,
  // createEnvironment
} satisfies BuildEnvironmentOptions)
export const buildEnvironmentOptionsDefaults: Readonly<
  Partial<BuildEnvironmentOptions>
> = _buildEnvironmentOptionsDefaults

export function resolveBuildEnvironmentOptions(
  raw: BuildEnvironmentOptions,
  logger: Logger,
  consumer: 'client' | 'server' | undefined,
  isBundledDev: boolean,
  input?: InputOption,
  isSsrTargetWebworkerEnvironment?: boolean,
): ResolvedBuildEnvironmentOptions {
  const deprecatedPolyfillModulePreload = raw.polyfillModulePreload
  const { polyfillModulePreload, ...rest } = raw
  raw = rest
  if (deprecatedPolyfillModulePreload !== undefined) {
    logger.warn(
      'polyfillModulePreload is deprecated. Use modulePreload.polyfill instead.',
    )
  }
  if (
    deprecatedPolyfillModulePreload === false &&
    raw.modulePreload === undefined
  ) {
    raw.modulePreload = { polyfill: false }
  }

  const merged = mergeWithDefaults(
    {
      ..._buildEnvironmentOptionsDefaults,
      cssCodeSplit: !raw.lib,
      minify: consumer === 'server' || isBundledDev ? false : 'oxc',
      rollupOptions: {},
      rolldownOptions: undefined,
      ssr: consumer === 'server',
      emitAssets: consumer === 'client',
      createEnvironment: (name, config) => new BuildEnvironment(name, config),
    } satisfies BuildEnvironmentOptions,
    raw,
  )
  setupRollupOptionCompat(merged)
  if (isBundledDev) {
    merged.chunkImportMap = false
  }
  merged.rolldownOptions = {
    platform:
      consumer === 'client' || isSsrTargetWebworkerEnvironment
        ? 'browser'
        : 'node',
    ...merged.rolldownOptions,
  }
  if (merged.lib && merged.lib.entry == null && input != null) {
    // avoid mutating the user-provided lib options object
    merged.lib = { ...merged.lib, entry: input }
  }

  // handle special build targets
  if (merged.target === 'baseline-widely-available') {
    merged.target = ESBUILD_BASELINE_WIDELY_AVAILABLE_TARGET
  }
  // dedupe target
  if (Array.isArray(merged.target)) {
    // esbuild allowed duplicate targets but oxc does not
    merged.target = unique(merged.target)
  }

  // normalize false string into actual false
  if ((merged.minify as string) === 'false') {
    merged.minify = false
  } else if (merged.minify === true) {
    merged.minify = 'oxc'
  }

  const defaultModulePreload = {
    polyfill: true,
  }

  const resolved: ResolvedBuildEnvironmentOptions = {
    ...merged,
    cssTarget: merged.cssTarget ?? merged.target,
    cssMinify:
      merged.cssMinify ??
      (consumer === 'server' ? 'lightningcss' : !!merged.minify),
    // Resolve to false | object
    modulePreload:
      merged.modulePreload === false
        ? false
        : merged.modulePreload === true
          ? defaultModulePreload
          : {
              ...defaultModulePreload,
              ...merged.modulePreload,
            },
  }
  // The object spread above evaluates the `rollupOptions` getter set up on
  // `merged` and copies it as a plain data property.
  setupRollupOptionCompat(resolved)

  return resolved
}

export function resolveBuildPlugins(config: ResolvedConfig): {
  pre: Plugin[]
  post: Plugin[]
} {
  const isBuild = config.command === 'build'
  return {
    pre: [
      ...(isBuild && !config.isWorker ? [prepareOutDirPlugin()] : []),
      ...(isBuild ? [renderBuiltImportsPlugin()] : []),
      perEnvironmentPlugin(
        'vite:rollup-options-plugins',
        async (environment) => {
          if (!isBuild && !environment.config.isBundled) {
            return false
          }
          return (
            await asyncFlatten(
              arraify(environment.config.build.rolldownOptions.plugins),
            )
          ).filter(Boolean) as Plugin[]
        },
      ),
      ...(config.isWorker ? [webWorkerPostPlugin(config)] : []),
    ],
    post: [
      ...(isBuild ? buildImportAnalysisPlugin(config) : []),
      ...(isBuild && config.build.minify === 'esbuild'
        ? [buildEsbuildPlugin()]
        : []),
      ...(isBuild ? [terserPlugin(config)] : []),
      ...(isBuild && !config.isWorker
        ? [
            licensePlugin(),
            manifestPlugin(),
            ssrManifestPlugin(),
            buildReporterPlugin(config),
          ]
        : []),
      nativeLoadFallbackPlugin(),
    ],
  }
}

/**
 * Bundles a single environment for production.
 * Returns a Promise containing the build result.
 */
export async function build(
  inlineConfig: InlineConfig = {},
): Promise<RolldownOutput | RolldownOutput[] | RolldownWatcher> {
  const builder = await createBuilder(inlineConfig, true)
  const environment = Object.values(builder.environments)[0]
  if (!environment) throw new Error('No environment found')
  return builder.build(environment)
}

function resolveConfigToBuild(
  inlineConfig: InlineConfig = {},
  patchConfig?: (config: ResolvedConfig) => void,
  patchPlugins?: (resolvedPlugins: Plugin[]) => void,
): Promise<ResolvedConfig> {
  return resolveConfig(
    inlineConfig,
    'build',
    'production',
    'production',
    false,
    patchConfig,
    patchPlugins,
  )
}

export function resolveRolldownOptions(
  environment: Environment,
  chunkMetadataMap: ChunkMetadataMap,
): RolldownOptions {
  const { root, packageCache, base, build: options } = environment.config
  const libOptions = options.lib
  const { logger } = environment
  const ssr = environment.config.consumer === 'server'

  const resolve = (p: string) => path.resolve(root, p)
  const topLevelInput = environment.config.input
  if (libOptions && libOptions.entry == null) {
    throw new Error(
      `Either "build.lib.entry" or the top-level "input" option is required when "build.lib" is set.`,
    )
  }
  const input = libOptions
    ? options.rolldownOptions.input ||
      (typeof libOptions.entry === 'string'
        ? resolve(libOptions.entry)
        : Array.isArray(libOptions.entry)
          ? libOptions.entry.map(resolve)
          : Object.fromEntries(
              Object.entries(libOptions.entry!).map(([alias, file]) => [
                alias,
                resolve(file),
              ]),
            ))
    : typeof options.ssr === 'string'
      ? resolve(options.ssr)
      : options.rolldownOptions.input ||
        (topLevelInput ?? resolve('index.html'))

  if (ssr && typeof input === 'string' && input.endsWith('.html')) {
    throw new Error(
      `rolldownOptions.input should not be an html file when building for SSR. ` +
        `Please specify a dedicated SSR entry.`,
    )
  }
  if (options.cssCodeSplit === false) {
    const inputs =
      typeof input === 'string'
        ? [input]
        : Array.isArray(input)
          ? input
          : Object.values(input)
    if (inputs.some((input) => CSS_LANGS_RE.test(input))) {
      throw new Error(
        `When "build.cssCodeSplit: false" is set, "rolldownOptions.input" should not include CSS files.`,
      )
    }
  }

  const outDir = resolve(options.outDir)

  // inject environment and ssr arg to plugin load/transform hooks
  const plugins = environment.plugins.map((p) =>
    injectEnvironmentToHooks(environment, chunkMetadataMap, p),
  )

  const rolldownOptions: RolldownOptions = {
    preserveEntrySignatures: ssr
      ? 'allow-extension'
      : libOptions
        ? 'strict'
        : false,
    // cache: options.watch ? undefined : false,
    ...options.rolldownOptions,
    tsconfig: environment.config.tsconfig ?? options.rolldownOptions.tsconfig,
    resolve: environment.config.tsconfig
      ? {
          ...options.rolldownOptions.resolve,
          tsconfigFilename: undefined,
        }
      : options.rolldownOptions.resolve,
    input,
    plugins,
    onLog(level, log) {
      onRollupLog(level, log, environment)
    },
    transform: {
      target: options.target === false ? undefined : options.target,
      ...options.rolldownOptions.transform,
      define: {
        ...options.rolldownOptions.transform?.define,
        // disable builtin process.env.NODE_ENV replacement as it is handled by the define plugin
        'process.env.NODE_ENV': 'process.env.NODE_ENV',
      },
    },
    // TODO: remove this and enable rolldown's CSS support later
    moduleTypes: {
      ...options.rolldownOptions.moduleTypes,
      '.css': 'js',
    },
    experimental: {
      ...options.rolldownOptions.experimental,
      viteMode: true,
      importAttributes:
        environment.config.experimental.importAttributes ||
        options.rolldownOptions.experimental?.importAttributes,
      chunkImportMap: options.chunkImportMap
        ? {
            ...(typeof options.rolldownOptions.experimental?.chunkImportMap ===
            'object'
              ? options.rolldownOptions.experimental?.chunkImportMap
              : {}),
            baseUrl: base,
          }
        : options.rolldownOptions.experimental?.chunkImportMap,
    },
  }

  const isSsrTargetWebworkerEnvironment =
    environment.name === 'ssr' &&
    environment.getTopLevelConfig().ssr?.target === 'webworker'

  const buildOutputOptions = (output: OutputOptions = {}): OutputOptions => {
    // @ts-expect-error See https://github.com/vitejs/vite/issues/5812#issuecomment-984345618
    if (output.output) {
      logger.warn(
        `You've set "rolldownOptions.output.output" in your config. ` +
          `This is deprecated and will override all Vite.js default output options. ` +
          `Please use "rolldownOptions.output" instead.`,
      )
    }
    if (output.file) {
      throw new Error(
        `Vite does not support "rolldownOptions.output.file". ` +
          `Please use "rolldownOptions.output.dir" and "rolldownOptions.output.entryFileNames" instead.`,
      )
    }
    if (output.sourcemap) {
      logger.warnOnce(
        colors.yellow(
          `Vite does not support "rolldownOptions.output.sourcemap". ` +
            `Please use "build.sourcemap" instead.`,
        ),
      )
    }

    const format = output.format || 'es'
    const jsExt =
      (ssr && !isSsrTargetWebworkerEnvironment) || libOptions
        ? resolveOutputJsExtension(
            format,
            findNearestPackageData(root, packageCache)?.data.type,
          )
        : 'js'
    const resolvedMinify =
      options.minify === 'oxc'
        ? libOptions && (format === 'es' || format === 'esm')
          ? {
              compress: true,
              mangle: true,
              // Do not minify whitespace for ES lib output since that would remove
              // pure annotations and break tree-shaking
              codegen: false,
            }
          : true
        : options.minify === false
          ? 'dce-only'
          : false
    return {
      dir: outDir,
      // Default format is 'es' for regular and for SSR builds
      format,
      exports: 'auto',
      sourcemap: options.sourcemap,
      name: libOptions ? libOptions.name : undefined,
      // hoistTransitiveImports: libOptions ? false : undefined,
      // es2015 enables `generatedCode.symbols`
      // - #764 add `Symbol.toStringTag` when build es module into cjs chunk
      // - #1048 add `Symbol.toStringTag` for module default export
      generatedCode: {
        preset: 'es2015',
      },
      entryFileNames: ssr
        ? `[name].${jsExt}`
        : libOptions
          ? ({ name }) =>
              resolveLibFilename(
                libOptions,
                format,
                name,
                root,
                jsExt,
                packageCache,
              )
          : path.posix.join(options.assetsDir, `[name]-[hash].${jsExt}`),
      chunkFileNames: libOptions
        ? `[name]-[hash].${jsExt}`
        : path.posix.join(options.assetsDir, `[name]-[hash].${jsExt}`),
      assetFileNames: libOptions
        ? `[name].[ext]`
        : path.posix.join(options.assetsDir, `[name]-[hash].[ext]`),
      codeSplitting:
        output.codeSplitting ??
        (output.format === 'umd' ||
        output.format === 'iife' ||
        (isSsrTargetWebworkerEnvironment &&
          (typeof input === 'string' || Object.keys(input).length === 1))
          ? false
          : undefined),
      topLevelVar: true,
      ...output,
      minify:
        output.minify === undefined
          ? resolvedMinify
          : typeof output.minify === 'object' &&
              typeof resolvedMinify === 'object'
            ? { ...resolvedMinify, ...output.minify }
            : output.minify,
      comments:
        typeof output.comments === 'boolean'
          ? output.comments
          : {
              // Do not minify whitespace for ES lib output since that would remove
              // pure annotations and break tree-shaking
              annotation:
                !options.minify ||
                (libOptions && (format === 'es' || format === 'esm')),
              jsdoc: !options.minify,
              legal: !options.minify,
              ...output.comments,
            },
    }
  }

  // resolve lib mode outputs
  const outputs = resolveBuildOutputs(
    options.rolldownOptions.output,
    libOptions,
    logger,
  )

  if (Array.isArray(outputs)) {
    rolldownOptions.output = outputs.map(buildOutputOptions)
  } else {
    rolldownOptions.output = buildOutputOptions(outputs)
  }

  return rolldownOptions
}

/**
 * Build an App environment, or a App library (if libraryOptions is provided)
 **/
async function buildEnvironment(
  environment: BuildEnvironment,
): Promise<RolldownOutput | RolldownOutput[] | RolldownWatcher> {
  const { logger, config } = environment
  const { root, build: options } = config

  logger.info(
    colors.cyan(
      `vite v${VERSION} ${colors.green(
        `building ${environment.name} environment for ${environment.config.mode}...`,
      )}`,
    ),
  )

  let bundle: RolldownBuild | undefined
  let startTime: number | undefined
  try {
    const chunkMetadataMap = new ChunkMetadataMap()
    const rolldownOptions = resolveRolldownOptions(
      environment,
      chunkMetadataMap,
    )

    // watch file changes with rollup
    if (options.watch) {
      logger.info(colors.cyan(`\nwatching for file changes...`))

      const resolvedOutDirs = getResolvedOutDirs(
        root,
        options.outDir,
        options.rolldownOptions.output,
      )
      const emptyOutDir = resolveEmptyOutDir(
        options.emptyOutDir,
        root,
        resolvedOutDirs,
        logger,
      )
      const resolvedChokidarOptions = resolveChokidarOptions(
        {
          // @ts-expect-error chokidar option does not exist in rolldown but used for backward compat
          ...(rolldownOptions.watch || {}).chokidar,
          // @ts-expect-error chokidar option does not exist in rolldown but used for backward compat
          ...options.watch.chokidar,
        },
        resolvedOutDirs,
        emptyOutDir,
        environment.config.cacheDir,
      )

      const { watch } = await import('rolldown')
      const watcher = watch({
        ...rolldownOptions,
        watch: {
          ...rolldownOptions.watch,
          ...options.watch,
          watcher: convertToWatcherOptions(resolvedChokidarOptions),
        },
      })

      watcher.on('event', async (event) => {
        if (event.code === 'BUNDLE_START') {
          logger.info(colors.cyan(`\nbuild started...`))
          chunkMetadataMap.clearResetChunks()
        } else if (event.code === 'BUNDLE_END') {
          await event.result.close()
          logger.info(colors.cyan(`built in ${event.duration}ms.`))
        } else if (event.code === 'ERROR') {
          const e = event.error
          enhanceRollupError(e)
          clearLine()
          logger.error(e.message, { error: e })
          await event.result.close()
        }
      })

      return watcher
    }

    // write or generate files with rolldown
    const { rolldown } = await import('rolldown')
    startTime = Date.now()
    bundle = await rolldown(rolldownOptions)

    const res: RolldownOutput[] = []
    for (const output of arraify(rolldownOptions.output!)) {
      res.push(await bundle[options.write ? 'write' : 'generate'](output))
    }
    for (const output of res) {
      for (const chunk of output.output) {
        injectChunkMetadata(chunkMetadataMap, chunk)
      }
    }
    logger.info(
      `${colors.green(`✓ built in ${displayTime(Date.now() - startTime)}`)}`,
    )
    return Array.isArray(rolldownOptions.output) ? res : res[0]
  } catch (e) {
    enhanceRollupError(e)
    clearLine()
    if (startTime) {
      logger.error(
        `${colors.red('✗')} Build failed in ${displayTime(Date.now() - startTime)}`,
      )
      startTime = undefined
    }
    throw e
  } finally {
    if (bundle) await bundle.close()
  }
}

export function enhanceRollupError(e: RollupError): void {
  const stackOnly = extractStack(e)

  let msg = colors.red((e.plugin ? `[${e.plugin}] ` : '') + e.message)
  if (e.loc && e.loc.file && e.loc.file !== e.id) {
    msg += `\nfile: ${colors.cyan(
      `${e.loc.file}:${e.loc.line}:${e.loc.column}` +
        (e.id ? ` (${e.id})` : ''),
    )}`
  } else if (e.id) {
    msg += `\nfile: ${colors.cyan(
      e.id + (e.loc ? `:${e.loc.line}:${e.loc.column}` : ''),
    )}`
  }
  if (e.frame) {
    msg += `\n` + colors.yellow(normalizeCodeFrame(e.frame))
  }

  e.message = msg

  // We are rebuilding the stack trace to include the more detailed message at the top.
  // Previously this code was relying on mutating e.message changing the generated stack
  // when it was accessed, but we don't have any guarantees that the error we are working
  // with hasn't already had its stack accessed before we get here.
  if (stackOnly !== undefined) {
    e.stack = `${e.message}\n${stackOnly}`
  }
}

/**
 * The stack string usually contains a copy of the message at the start of the stack.
 * If the stack starts with the message, we remove it and just return the stack trace
 * portion. Otherwise the original stack trace is used.
 */
function extractStack(e: RollupError) {
  const { stack, name = 'Error', message } = e

  // If we don't have a stack, not much we can do.
  if (!stack) {
    return stack
  }

  const expectedPrefix = `${name}: ${message}\n`
  if (stack.startsWith(expectedPrefix)) {
    return stack.slice(expectedPrefix.length)
  }

  return stack
}

/**
 * Esbuild code frames have newlines at the start and end of the frame, rollup doesn't
 * This function normalizes the frame to match the esbuild format which has more pleasing padding
 */
function normalizeCodeFrame(frame: string) {
  const trimmedPadding = frame.replace(/^\n|\n$/g, '')
  return `\n${trimmedPadding}\n`
}

type JsExt = 'js' | 'cjs' | 'mjs'

function resolveOutputJsExtension(
  format: ModuleFormat,
  type: string = 'commonjs',
): JsExt {
  if (type === 'module') {
    return format === 'cjs' || format === 'umd' ? 'cjs' : 'js'
  } else {
    return format === 'es' ? 'mjs' : 'js'
  }
}

export function resolveLibFilename(
  libOptions: LibraryOptions,
  format: ModuleFormat,
  entryName: string,
  root: string,
  extension?: JsExt,
  packageCache?: PackageCache,
): string {
  if (typeof libOptions.fileName === 'function') {
    return libOptions.fileName(format, entryName)
  }

  const packageJson = findNearestMainPackageData(root, packageCache)?.data
  const name =
    libOptions.fileName ||
    (packageJson && typeof libOptions.entry === 'string'
      ? getPkgName(packageJson.name)
      : entryName)

  if (!name)
    throw new Error(
      'Name in package.json is required if option "build.lib.fileName" is not provided.',
    )

  extension ??= resolveOutputJsExtension(format, packageJson?.type)

  if (format === 'cjs' || format === 'es') {
    return `${name}.${extension}`
  }

  return `${name}.${format}.${extension}`
}

export function resolveBuildOutputs(
  outputs: OutputOptions | OutputOptions[] | undefined,
  libOptions: LibraryOptions | false,
  logger: Logger,
): OutputOptions | OutputOptions[] | undefined {
  if (libOptions) {
    const libHasMultipleEntries =
      typeof libOptions.entry !== 'string' &&
      libOptions.entry &&
      Object.values(libOptions.entry).length > 1
    const libFormats =
      libOptions.formats ||
      (libHasMultipleEntries ? ['es', 'cjs'] : ['es', 'umd'])

    if (!Array.isArray(outputs)) {
      if (libFormats.includes('umd') || libFormats.includes('iife')) {
        if (libHasMultipleEntries) {
          throw new Error(
            'Multiple entry points are not supported when output formats include "umd" or "iife".',
          )
        }

        if (!libOptions.name) {
          throw new Error(
            'Option "build.lib.name" is required when output formats include "umd" or "iife".',
          )
        }
      }

      return libFormats.map((format) => ({ ...outputs, format }))
    }

    // By this point, we know "outputs" is an Array.
    if (libOptions.formats) {
      logger.warn(
        colors.yellow(
          '"build.lib.formats" will be ignored because "build.rolldownOptions.output" is already an array format.',
        ),
      )
    }

    outputs.forEach((output) => {
      if (
        (output.format === 'umd' || output.format === 'iife') &&
        !output.name
      ) {
        throw new Error(
          'Entries in "build.rolldownOptions.output" must specify "name" when the format is "umd" or "iife".',
        )
      }
    })
  }

  return outputs
}

const warningIgnoreList = [`CIRCULAR_DEPENDENCY`, `THIS_IS_UNDEFINED`]
const dynamicImportWarningIgnoreList = [
  `Unsupported expression`,
  `statically analyzed`,
]

export function clearLine(): void {
  const tty = process.stdout.isTTY && !process.env.CI
  if (tty) {
    process.stdout.clearLine(0)
    process.stdout.cursorTo(0)
  }
}

export function onRollupLog(
  level: LogLevel,
  log: RollupLog,
  environment: Environment,
): void {
  const debugLogger = createDebugger('vite:build')
  const viteLog: LogOrStringHandler = (logLeveling, rawLogging) => {
    const logging =
      typeof rawLogging === 'object' ? rawLogging : { message: rawLogging }

    if (logging.code === 'UNRESOLVED_IMPORT') {
      const id = logging.id
      const exporter = logging.exporter
      // throw unless it's commonjs external...
      if (!id || !id.endsWith('?commonjs-external')) {
        throw new Error(
          `[vite]: Rolldown failed to resolve import "${exporter}" from "${id}".\n` +
            `This is most likely unintended because it can break your application at runtime.\n` +
            `If you do want to externalize this module explicitly add it to\n` +
            `\`build.rolldownOptions.external\``,
        )
      }
    }

    if (logLeveling === 'warn') {
      if (
        logging.plugin === 'rollup-plugin-dynamic-import-variables' &&
        dynamicImportWarningIgnoreList.some((msg) =>
          logging.message.includes(msg),
        )
      ) {
        return
      }

      if (warningIgnoreList.includes(logging.code!)) {
        return
      }
    }

    // append plugin name to align with Rollup's behavior
    let message = logging.message
    if (logging.plugin) {
      message = `[plugin ${logging.plugin}] ${message}`
    }

    switch (logLeveling) {
      case 'info':
        environment.logger.info(message)
        return
      case 'warn':
        environment.logger.warn(colors.yellow(message))
        return
      case 'error':
        environment.logger.error(colors.red(message))
        return
      case 'debug':
        debugLogger?.(message)
        return
      default:
        logLeveling satisfies never
        // fallback to info if a unknown log level is passed
        environment.logger.info(message)
        return
    }
  }

  clearLine()
  const userOnLog = environment.config.build.rolldownOptions?.onLog
  const userOnWarn = environment.config.build.rolldownOptions?.onwarn
  if (userOnLog) {
    if (userOnWarn) {
      const normalizedUserOnWarn = normalizeUserOnWarn(userOnWarn, viteLog)
      userOnLog(level, log, normalizedUserOnWarn)
    } else {
      userOnLog(level, log, viteLog)
    }
  } else if (userOnWarn) {
    const normalizedUserOnWarn = normalizeUserOnWarn(userOnWarn, viteLog)
    normalizedUserOnWarn(level, log)
  } else {
    viteLog(level, log)
  }
}

function normalizeUserOnWarn(
  userOnWarn: WarningHandlerWithDefault,
  defaultHandler: LogOrStringHandler,
): LogOrStringHandler {
  return (logLevel, logging) => {
    if (logLevel === 'warn') {
      userOnWarn(normalizeLog(logging), (log) =>
        defaultHandler('warn', typeof log === 'function' ? log() : log),
      )
    } else {
      defaultHandler(logLevel, logging)
    }
  }
}

const normalizeLog = (log: RollupLog | string): RollupLog =>
  typeof log === 'string' ? { message: log } : log

export function resolveUserExternal(
  user: ExternalOption,
  id: string,
  parentId: string | undefined,
  isResolved: boolean,
): boolean | null | void {
  if (typeof user === 'function') {
    return user(id, parentId, isResolved)
  } else if (Array.isArray(user)) {
    return user.some((test) => isExternal(id, test))
  } else {
    return isExternal(id, user)
  }
}

function isExternal(id: string, test: string | RegExp) {
  if (typeof test === 'string') {
    return id === test
  } else {
    return test.test(id)
  }
}

export class ChunkMetadataMap {
  private _inner = new Map<string, ChunkMetadata | AssetMetadata>()
  private _resetChunks = new Set<string>()

  private _getKey(chunk: RenderedChunk | OutputChunk | OutputAsset): string {
    return 'preliminaryFileName' in chunk
      ? chunk.preliminaryFileName
      : chunk.fileName
  }

  private _getDefaultValue(
    chunk: RenderedChunk | OutputChunk | OutputAsset,
  ): ChunkMetadata | AssetMetadata {
    return chunk.type === 'chunk'
      ? {
          importedAssets: new Set(),
          importedCss: new Set(),
          // NOTE: adding this as a workaround for now ideally we'd want to remove this workaround
          // use shared `chunk.modules` object to allow mutation on js side plugins
          __modules: chunk.modules,
        }
      : {
          importedAssets: new Set(),
          importedCss: new Set(),
        }
  }

  get(
    chunk: RenderedChunk | OutputChunk | OutputAsset,
  ): ChunkMetadata | AssetMetadata {
    const key = this._getKey(chunk)
    if (!this._inner.has(key)) {
      this._inner.set(key, this._getDefaultValue(chunk))
    }
    return this._inner.get(key)!
  }

  // reset chunk metadata on the first RenderChunk call for watch mode
  reset(chunk: RenderedChunk | OutputChunk | OutputAsset): void {
    const key = this._getKey(chunk)
    if (this._resetChunks.has(key)) return

    this._resetChunks.add(key)
    this._inner.set(key, this._getDefaultValue(chunk))
  }

  clearResetChunks(): void {
    this._resetChunks.clear()
  }
}

export function injectEnvironmentToHooks(
  environment: Environment,
  chunkMetadataMap: ChunkMetadataMap,
  plugin: Plugin,
): Plugin {
  const { resolveId, load, transform } = plugin
  const ssr = environment.config.consumer === 'server'
  const topLevelConfig = environment.getTopLevelConfig()
  const warnSsrConfig = isFutureDeprecationEnabled(
    topLevelConfig,
    'removePluginHookSsrArgument',
  )
    ? topLevelConfig
    : undefined

  // the plugin can be a class instance (e.g. native plugins)
  const clone: Plugin = Object.assign(
    Object.create(Object.getPrototypeOf(plugin)),
    plugin,
  )

  for (const hook of Object.keys(clone) as RollupPluginHooks[]) {
    switch (hook) {
      case 'resolveId':
        clone[hook] = wrapEnvironmentResolveId(
          environment,
          resolveId,
          plugin.name,
          ssr,
          warnSsrConfig,
        )
        break
      case 'load':
        clone[hook] = wrapEnvironmentLoad(
          environment,
          load,
          plugin.name,
          ssr,
          warnSsrConfig,
        )
        break
      case 'transform':
        clone[hook] = wrapEnvironmentTransform(
          environment,
          transform,
          plugin.name,
          ssr,
          warnSsrConfig,
        )
        break
      default:
        if (ROLLUP_HOOKS.includes(hook)) {
          ;(clone as any)[hook] = wrapEnvironmentHook(
            environment,
            chunkMetadataMap,
            plugin,
            hook,
          )
        }
        break
    }
  }

  return clone
}

type AbstractHook<Handler extends Function> = {
  handler: Handler
  filter?: unknown
  order?: unknown
}
const wrappedHookMap = new WeakMap<
  AbstractHook<Function>,
  Array<AbstractHook<Function>>
>()
function wrapHookObject<
  Handler extends Function,
  Hook extends AbstractHook<Handler>,
>(hook: Hook, handler: Handler): Hook {
  const newHook = {
    ...hook,
    handler,
  }

  if (!wrappedHookMap.has(hook)) {
    wrappedHookMap.set(hook, [])
    Object.defineProperty(hook, 'filter', {
      get() {
        return wrappedHookMap.get(hook)![0].filter
      },
      set(v) {
        for (const h of wrappedHookMap.get(hook)!) {
          h.filter = v
        }
      },
    })
    Object.defineProperty(hook, 'order', {
      get() {
        return wrappedHookMap.get(hook)![0].order
      },
      set(v) {
        for (const h of wrappedHookMap.get(hook)!) {
          h.order = v
        }
      },
    })
  }
  wrappedHookMap.get(hook)!.push(newHook)

  return newHook
}

function wrapEnvironmentResolveId(
  environment: Environment,
  hook: Plugin['resolveId'] | undefined,
  pluginName: string,
  ssr: boolean,
  warnSsrConfig: ResolvedConfig | undefined,
): Plugin['resolveId'] {
  if (!hook) return

  const fn = getHookHandler(hook)
  const handler: Plugin['resolveId'] = function (id, importer, options) {
    return fn.call(
      injectEnvironmentInContext(this, environment),
      id,
      importer,
      injectSsrFlag(options, ssr, warnSsrConfig, pluginName),
    )
  }

  if ('handler' in hook) {
    return wrapHookObject(hook, handler)
  } else {
    return handler
  }
}

const moduleWatchFiles = new WeakMap<
  Environment,
  Map<string, Map<Function, Set<string>>>
>()

export function getModuleWatchFiles(
  environment: Environment,
  moduleId: string,
): string[] {
  const fnMap = moduleWatchFiles.get(environment)?.get(moduleId)
  if (!fnMap) return []
  const files: string[] = []
  for (const set of fnMap.values()) {
    for (const file of set) {
      files.push(file)
    }
  }
  return files
}

function recordModuleWatchFile(
  environment: Environment,
  moduleId: string,
  hookFn: Function,
  watchId: string,
): void {
  if (watchId.startsWith('\0')) return
  const resolved = normalizePath(
    path.resolve(environment.config.root, cleanUrl(watchId)),
  )
  if (!isInNodeModules(resolved)) return

  let byModule = moduleWatchFiles.get(environment)
  if (!byModule) {
    byModule = new Map()
    moduleWatchFiles.set(environment, byModule)
  }
  let byFn = byModule.get(moduleId)
  if (!byFn) {
    byFn = new Map()
    byModule.set(moduleId, byFn)
  }
  let files = byFn.get(hookFn)
  if (!files) {
    files = new Set()
    byFn.set(hookFn, files)
  }
  files.add(resolved)
}

function shouldTrackModuleWatchFiles(
  environment: Environment,
  pluginName: string,
): boolean {
  if (
    environment.config.command !== 'build' ||
    pluginName === 'vite:worker' ||
    pluginName === 'vite:worker-import-meta-url'
  ) {
    return false
  }
  if (environment.config.build.license !== false) {
    return true
  }
  if (environment.config.isWorker) {
    return Object.values(environment.getTopLevelConfig().environments).some(
      (env) => env.build.license !== false,
    )
  }
  return false
}

function injectWatchFileTracker<Context extends PluginContext>(
  context: Context,
  environment: Environment,
  moduleId: string,
  hookFn: Function,
): Context {
  return new Proxy(context, {
    get(target, prop) {
      if (prop === 'addWatchFile') {
        return (watchId: string) => {
          recordModuleWatchFile(environment, moduleId, hookFn, watchId)
          return target.addWatchFile(watchId)
        }
      }
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

function wrapEnvironmentLoad(
  environment: Environment,
  hook: Plugin['load'] | undefined,
  pluginName: string,
  ssr: boolean,
  warnSsrConfig: ResolvedConfig | undefined,
): Plugin['load'] {
  if (!hook) return

  const fn = getHookHandler(hook)
  const trackWatchFiles = shouldTrackModuleWatchFiles(environment, pluginName)
  const handler: Plugin['load'] = function (id, options) {
    if (trackWatchFiles) {
      moduleWatchFiles.get(environment)?.get(id)?.delete(fn)
    }
    const context = injectEnvironmentInContext(this, environment)
    return fn.call(
      trackWatchFiles
        ? injectWatchFileTracker(context, environment, id, fn)
        : context,
      id,
      injectSsrFlag(options, ssr, warnSsrConfig, pluginName),
    )
  }

  if ('handler' in hook) {
    return wrapHookObject(hook, handler)
  } else {
    return handler
  }
}

function wrapEnvironmentTransform(
  environment: Environment,
  hook: Plugin['transform'] | undefined,
  pluginName: string,
  ssr: boolean,
  warnSsrConfig: ResolvedConfig | undefined,
): Plugin['transform'] {
  if (!hook) return

  const fn = getHookHandler(hook)
  const trackWatchFiles = shouldTrackModuleWatchFiles(environment, pluginName)
  const handler: Plugin['transform'] = function (code, importer, options) {
    if (trackWatchFiles) {
      moduleWatchFiles.get(environment)?.get(importer)?.delete(fn)
    }
    const context = injectEnvironmentInContext(this, environment)
    return fn.call(
      trackWatchFiles
        ? injectWatchFileTracker(context, environment, importer, fn)
        : context,
      code,
      importer,
      injectSsrFlag(options, ssr, warnSsrConfig, pluginName),
    )
  }

  if ('handler' in hook) {
    return wrapHookObject(hook, handler)
  } else {
    return handler
  }
}

function wrapEnvironmentHook<HookName extends keyof Plugin>(
  environment: Environment,
  chunkMetadataMap: ChunkMetadataMap,
  plugin: Plugin,
  hookName: HookName,
): Plugin[HookName] {
  const hook = plugin[hookName]
  if (!hook) return

  const fn = getHookHandler(hook)
  if (typeof fn !== 'function') return hook

  const handler: Plugin[HookName] = function (
    this: PluginContext,
    ...args: any[]
  ) {
    if (hookName === 'renderChunk') {
      injectChunkMetadata(chunkMetadataMap, args[1], true)
    }
    if (hookName === 'augmentChunkHash') {
      injectChunkMetadata(chunkMetadataMap, args[0])
    }
    if (
      hookName === 'renderBundle' ||
      hookName === 'generateBundle' ||
      hookName === 'writeBundle'
    ) {
      const bundle = args[1] as RenderedBundle | OutputBundle
      for (const chunk of Object.values(bundle)) {
        injectChunkMetadata(chunkMetadataMap, chunk)
      }
    }
    return fn.call(injectEnvironmentInContext(this, environment), ...args)
  }

  if ('handler' in hook) {
    return wrapHookObject(hook, handler)
  } else {
    return handler
  }
}

function injectChunkMetadata(
  chunkMetadataMap: ChunkMetadataMap,
  chunk: RenderedChunk | OutputChunk | OutputAsset,
  resetChunkMetadata = false,
) {
  if (resetChunkMetadata) {
    chunkMetadataMap.reset(chunk)
  }
  // define instead of assign to avoid detected as a change
  // https://github.com/rolldown/rolldown/blob/f4c5ff27799f2b0152c689c398e61bc7d30429ff/packages/rolldown/src/utils/transform-to-rollup-output.ts#L87
  Object.defineProperty(chunk, 'viteMetadata', {
    value: chunkMetadataMap.get(chunk),
    enumerable: true,
  })
  if (chunk.type === 'chunk') {
    Object.defineProperty(chunk, 'modules', {
      get() {
        return chunk.viteMetadata!.__modules
      },
      enumerable: true,
    })
  }
}

function injectEnvironmentInContext<Context extends MinimalPluginContext>(
  context: Context,
  environment: Environment,
) {
  context.meta.viteVersion ??= VERSION
  context.environment ??= environment
  return context
}

function defineDeprecatedSsr(
  target: Record<string, any>,
  initialSsr: boolean,
  topLevelConfig: ResolvedConfig,
  pluginName: string,
) {
  let ssr = initialSsr
  Object.defineProperty(target, 'ssr', {
    enumerable: true,
    configurable: true,
    get() {
      warnFutureDeprecation(
        topLevelConfig,
        'removePluginHookSsrArgument',
        `Used in plugin "${pluginName}".`,
      )
      return ssr
    },
    set(v) {
      ssr = v
    },
  })
}

function cloneOptionsWithSsr<T extends Record<string, any>>(
  options: T,
  ssr: boolean,
  warnSsrConfig: ResolvedConfig | undefined,
  pluginName: string,
): T & { ssr?: boolean } {
  const newOptions = {} as T & { ssr?: boolean }
  // spreading the options would drop non-enumerable properties (e.g. the lazy
  // `magicString` and `ast` getters rolldown attaches to the transform meta),
  // so copy the property descriptors instead. Plain data properties are
  // assigned directly because `Object.getOwnPropertyDescriptors` +
  // `Object.defineProperties` is several times slower on this hot path.
  let hasSsr = false
  for (const key of Reflect.ownKeys(options)) {
    if (key === 'ssr') {
      newOptions.ssr = ssr
      hasSsr = true
      continue
    }
    const descriptor = Reflect.getOwnPropertyDescriptor(options, key)!
    if (
      descriptor.writable &&
      descriptor.enumerable &&
      descriptor.configurable &&
      key !== '__proto__'
    ) {
      ;(newOptions as any)[key] = descriptor.value
    } else {
      Object.defineProperty(newOptions, key, descriptor)
    }
  }
  if (!hasSsr) {
    newOptions.ssr = ssr
  }
  if (warnSsrConfig) {
    defineDeprecatedSsr(newOptions, ssr, warnSsrConfig, pluginName)
  }
  return newOptions
}

function injectSsrFlag<T extends Record<string, any>>(
  options: T | undefined,
  ssr: boolean,
  warnSsrConfig: ResolvedConfig | undefined,
  pluginName: string,
): T & { ssr?: boolean } {
  if (!options) {
    if (!warnSsrConfig) return { ssr } as T & { ssr?: boolean }
    const newOptions = {} as T & { ssr?: boolean }
    defineDeprecatedSsr(newOptions, ssr, warnSsrConfig, pluginName)
    return newOptions
  }

  // Rolldown passes a fresh options object per hook call (with non-enumerable
  // lazy getters on transform meta), so mutate in place when safe.
  if (!('ssr' in options)) {
    try {
      if (warnSsrConfig) {
        defineDeprecatedSsr(options, ssr, warnSsrConfig, pluginName)
      } else {
        ;(options as Record<string, any>).ssr = ssr
      }
      return options as T & { ssr?: boolean }
    } catch {
      // non-extensible options object
    }
  }

  return cloneOptionsWithSsr(options, ssr, warnSsrConfig, pluginName)
}

/*
  The following functions are copied from rollup
  https://github.com/rollup/rollup/blob/ce6cb93098850a46fa242e37b74a919e99a5de28/src/ast/nodes/MetaProperty.ts#L155-L203

  https://github.com/rollup/rollup
  The MIT License (MIT)
  Copyright (c) 2017 [these people](https://github.com/rollup/rollup/graphs/contributors)
  Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:
  The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.
  THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
*/
const needsEscapeRegEx = /[\n\r'\\\u2028\u2029]/
const quoteNewlineRegEx = /([\n\r'\u2028\u2029])/g
const backSlashRegEx = /\\/g

function escapeId(id: string): string {
  if (!needsEscapeRegEx.test(id)) return id
  return id.replace(backSlashRegEx, '\\\\').replace(quoteNewlineRegEx, '\\$1')
}

const getResolveUrl = (path: string, URL = 'URL') => `new ${URL}(${path}).href`

const getRelativeUrlFromDocument = (relativeUrl: string, umd = false) =>
  getResolveUrl(
    `'${escapeId(relativeUrl)}', ${
      umd ? `typeof document === 'undefined' ? location.href : ` : ''
    }document.currentScript && document.currentScript.tagName.toUpperCase() === 'SCRIPT' && document.currentScript.src || document.baseURI`,
  )

const getFileUrlFromFullPath = (path: string) =>
  `require('u' + 'rl').pathToFileURL(${path}).href`

const getFileUrlFromRelativePath = (path: string) =>
  getFileUrlFromFullPath(`__dirname + '/${escapeId(path)}'`)

const getFileUrlFromRelativeUrl = (url: string) =>
  getResolveUrl(`'${escapeId(url)}', ${getFileUrlFromFullPath('__filename')}`)

const relativeUrlMechanisms: Record<
  InternalModuleFormat,
  (relativePath: string, encoded?: boolean) => string
> = {
  // amd: (relativePath) => {
  //   if (relativePath[0] !== '.') relativePath = './' + relativePath
  //   return getResolveUrl(
  //     `require.toUrl('${escapeId(relativePath)}'), document.baseURI`,
  //   )
  // },
  cjs: (relativePath, encoded) =>
    `(typeof document === 'undefined' ? ${
      encoded
        ? getFileUrlFromRelativeUrl(relativePath)
        : getFileUrlFromRelativePath(relativePath)
    } : ${getRelativeUrlFromDocument(encoded ? relativePath : partialEncodeURIPath(relativePath))})`,
  es: (relativePath, encoded) =>
    getResolveUrl(
      `'${escapeId(encoded ? relativePath : partialEncodeURIPath(relativePath))}', import.meta.url`,
    ),
  iife: (relativePath, encoded) =>
    getRelativeUrlFromDocument(
      encoded ? relativePath : partialEncodeURIPath(relativePath),
    ),
  // NOTE: make sure rollup generate `module` params
  // system: (relativePath) =>
  //   getResolveUrl(
  //     `'${escapeId(partialEncodeURIPath(relativePath))}', module.meta.url`,
  //   ),
  umd: (relativePath, encoded) =>
    `(typeof document === 'undefined' && typeof location === 'undefined' ? ${
      encoded
        ? getFileUrlFromRelativeUrl(relativePath)
        : getFileUrlFromRelativePath(relativePath)
    } : ${getRelativeUrlFromDocument(encoded ? relativePath : partialEncodeURIPath(relativePath), true)})`,
}
/* end of copy */

const customRelativeUrlMechanisms = {
  ...relativeUrlMechanisms,
  'worker-iife': (relativePath, encoded = false) =>
    getResolveUrl(
      `'${escapeId(encoded ? relativePath : partialEncodeURIPath(relativePath))}', self.location.href`,
    ),
} as const satisfies Record<
  string,
  (relativePath: string, encoded?: boolean) => string
>

export type RenderBuiltAssetUrl = (
  filename: string,
  type: {
    type: 'asset' | 'public'
    hostId: string
    hostType: 'js' | 'css' | 'html'
    ssr: boolean
  },
) => string | { relative?: boolean; runtime?: string } | undefined

export function toOutputFilePathInJS(
  environment: PartialEnvironment,
  filename: string,
  type: 'asset' | 'public',
  hostId: string,
  hostType: 'js' | 'css' | 'html',
  toRelative: (
    filename: string,
    hostType: string,
  ) => string | { runtime: string },
): string | { runtime: string } {
  const { experimental, base, decodedBase } = environment.config
  const ssr = environment.config.consumer === 'server' // was !!environment.config.build.ssr
  const { renderBuiltUrl } = experimental
  let relative = base === '' || base === './'
  if (renderBuiltUrl) {
    const result = renderBuiltUrl(filename, {
      hostId,
      hostType,
      type,
      ssr,
    })
    if (typeof result === 'object') {
      if (result.runtime) {
        return { runtime: result.runtime }
      }
      if (typeof result.relative === 'boolean') {
        relative = result.relative
      }
    } else if (result) {
      return result
    }
  }
  if (relative && !ssr) {
    return toRelative(filename, hostId)
  }
  return joinUrlSegments(decodedBase, filename)
}

export function renderAssetOutputUrlInJS(
  context: PluginContext,
  filename: string,
  postfix: string,
  type: 'asset' | 'public',
  hostId: string,
  format: InternalModuleFormat,
): string | { runtime: string } {
  const { environment } = context
  const isWorker = environment.config.isWorker
  const rendered = renderBuiltAssetUrl(
    context,
    filename,
    postfix,
    { type, hostId, hostType: 'js' },
    relativeBuiltUrl,
  )
  if (rendered !== undefined) {
    if (!isRelativeBuiltUrl(rendered)) return rendered
    const formatKey = isWorker && format === 'iife' ? 'worker-iife' : format
    return { runtime: customRelativeUrlMechanisms[formatKey](rendered, true) }
  }
  const url = toOutputFilePathInJS(
    environment,
    filename + postfix,
    type,
    hostId,
    'js',
    createToImportMetaURLBasedRelativeRuntime(format, isWorker),
  )
  return typeof url === 'string' ? encodeURIPath(url) : url
}

export function createToImportMetaURLBasedRelativeRuntime(
  format: InternalModuleFormat,
  isWorker: boolean,
): (filename: string, importer: string) => { runtime: string } {
  const formatLong = isWorker && format === 'iife' ? 'worker-iife' : format
  const toRelativePath = customRelativeUrlMechanisms[formatLong]
  return (filename, importer) => ({
    runtime: toRelativePath(
      path.posix.relative(path.dirname(importer), filename),
    ),
  })
}

export function toOutputFilePathWithoutRuntime(
  filename: string,
  type: 'asset' | 'public',
  hostId: string,
  hostType: 'js' | 'css' | 'html',
  config: ResolvedConfig,
  toRelative: (filename: string, hostId: string) => string,
): string {
  const { renderBuiltUrl } = config.experimental
  let relative = config.base === '' || config.base === './'
  if (renderBuiltUrl) {
    const result = renderBuiltUrl(filename, {
      hostId,
      hostType,
      type,
      ssr: !!config.build.ssr,
    })
    if (typeof result === 'object') {
      if (result.runtime) {
        throw new Error(
          `{ runtime: "${result.runtime}" } is not supported for assets in ${hostType} files: ${filename}`,
        )
      }
      if (typeof result.relative === 'boolean') {
        relative = result.relative
      }
    } else if (result) {
      return result
    }
  }
  if (relative && !config.build.ssr) {
    return toRelative(filename, hostId)
  } else {
    return joinUrlSegments(config.decodedBase, filename)
  }
}

export const toOutputFilePathInCss: typeof toOutputFilePathWithoutRuntime =
  toOutputFilePathWithoutRuntime
export const toOutputFilePathInHtml: typeof toOutputFilePathWithoutRuntime =
  toOutputFilePathWithoutRuntime

export class BuildEnvironment extends BaseEnvironment {
  mode = 'build' as const

  isBuilt = false

  /**
   * The build manifest for this environment. It is populated once the
   * environment has been built and is available regardless of the
   * `build.manifest` option, which only controls whether the manifest file is
   * written to disk. This allows accessing the manifest in the `buildApp` hook
   * without reading it from the file system.
   *
   * @experimental
   */
  manifest?: Manifest

  constructor(
    name: string,
    config: ResolvedConfig,
    setup?: {
      options?: EnvironmentOptions
    },
  ) {
    let options = config.environments[name]
    if (!options) {
      throw new Error(`Environment "${name}" is not defined in the config.`)
    }
    if (setup?.options) {
      options = mergeConfig(
        options,
        setup.options,
      ) as ResolvedEnvironmentOptions
    }
    super(name, config, options)
  }

  async init(): Promise<void> {
    if (this._initiated) {
      return
    }
    this._initiated = true
  }
}

export interface ViteBuilder {
  environments: Record<string, BuildEnvironment>
  config: ResolvedConfig
  buildApp(): Promise<void>
  build(
    environment: BuildEnvironment,
  ): Promise<RolldownOutput | RolldownOutput[] | RolldownWatcher>
  runDevTools(): Promise<void>
}

export interface BuilderOptions {
  /**
   * Whether to share the config instance among environments to align with the behavior of dev server.
   *
   * @default false
   * @experimental
   */
  sharedConfigBuild?: boolean
  /**
   * Whether to share the plugin instances among environments to align with the behavior of dev server.
   *
   * @default false
   * @experimental
   */
  sharedPlugins?: boolean
  buildApp?: (builder: ViteBuilder) => Promise<void>
}

const _builderOptionsDefaults = Object.freeze({
  sharedConfigBuild: false,
  sharedPlugins: false,
  // buildApp
} satisfies BuilderOptions)
export const builderOptionsDefaults: Readonly<Partial<BuilderOptions>> =
  _builderOptionsDefaults

export function resolveBuilderOptions(
  options: BuilderOptions | undefined,
): ResolvedBuilderOptions | undefined {
  if (!options) return
  return mergeWithDefaults(
    { ..._builderOptionsDefaults, buildApp: async () => {} },
    options,
  )
}

export type ResolvedBuilderOptions = Required<BuilderOptions>

/**
 * Creates a ViteBuilder to orchestrate building multiple environments.
 * @experimental
 */
export async function createBuilder(
  inlineConfig: InlineConfig = {},
  useLegacyBuilder: null | boolean = false,
): Promise<ViteBuilder> {
  const patchConfig = (resolved: ResolvedConfig) => {
    if (!(useLegacyBuilder ?? !resolved.builder)) return

    // Until the ecosystem updates to use `environment.config.build` instead of `config.build`,
    // we need to make override `config.build` for the current environment.
    // We can deprecate `config.build` in ResolvedConfig and push everyone to upgrade, and later
    // remove the default values that shouldn't be used at all once the config is resolved
    const environmentName = resolved.build.ssr ? 'ssr' : 'client'
    ;(resolved.build as ResolvedBuildOptions) = {
      ...resolved.environments[environmentName].build,
    }
  }
  const config = await resolveConfigToBuild(inlineConfig, patchConfig)
  useLegacyBuilder ??= !config.builder
  const configBuilder = config.builder ?? resolveBuilderOptions({})!

  const environments: Record<string, BuildEnvironment> = {}

  const builder: ViteBuilder = {
    environments,
    config,
    async buildApp() {
      const pluginContext = new BasicMinimalPluginContext(
        { ...basePluginContextMeta, watchMode: false },
        config.logger,
      )

      // order 'pre' and 'normal' hooks are run first, then config.builder.buildApp, then 'post' hooks
      let configBuilderBuildAppCalled = false
      for (const p of config.getSortedPlugins('buildApp')) {
        const hook = p.buildApp
        if (
          !configBuilderBuildAppCalled &&
          typeof hook === 'object' &&
          hook.order === 'post'
        ) {
          configBuilderBuildAppCalled = true
          await configBuilder.buildApp(builder)
        }
        const handler = getPluginHookHandler(p, 'buildApp')
        await handler.call(pluginContext, builder)
      }
      if (!configBuilderBuildAppCalled) {
        await configBuilder.buildApp(builder)
      }
      // fallback to building all environments if no environments have been built
      if (
        Object.values(builder.environments).every(
          (environment) => !environment.isBuilt,
        )
      ) {
        for (const environment of Object.values(builder.environments)) {
          await builder.build(environment)
        }
      }
    },
    async build(
      environment: BuildEnvironment,
    ): Promise<RolldownOutput | RolldownOutput[] | RolldownWatcher> {
      const output = await buildEnvironment(environment)
      environment.isBuilt = true
      return output
    },
    async runDevTools() {
      if (config.devtools) {
        try {
          const { runDevTools } = await import('@vitejs/devtools/integration')
          await runDevTools(builder)
        } catch (e) {
          config.logger.error(
            colors.red(
              `Failed to run Vite DevTools: ${e?.message || e?.stack}`,
            ),
            { error: e },
          )
        }
      }
    },
  }

  async function setupEnvironment(name: string, config: ResolvedConfig) {
    const environment = await config.build.createEnvironment(name, config)
    await environment.init()
    environments[name] = environment
  }

  if (useLegacyBuilder) {
    await setupEnvironment(config.build.ssr ? 'ssr' : 'client', config)
  } else {
    const environmentConfigs: [string, ResolvedConfig][] = []
    for (const environmentName of Object.keys(config.environments)) {
      // We need to resolve the config again so we can properly merge options
      // and get a new set of plugins for each build environment. The ecosystem
      // expects plugins to be run for the same environment once they are created
      // and to process a single bundle at a time (contrary to dev mode where
      // plugins are built to handle multiple environments concurrently).
      let environmentConfig = config
      if (!configBuilder.sharedConfigBuild) {
        const patchConfig = (resolved: ResolvedConfig) => {
          // Until the ecosystem updates to use `environment.config.build` instead of `config.build`,
          // we need to make override `config.build` for the current environment.
          // We can deprecate `config.build` in ResolvedConfig and push everyone to upgrade, and later
          // remove the default values that shouldn't be used at all once the config is resolved
          ;(resolved.build as ResolvedBuildOptions) = {
            ...resolved.environments[environmentName].build,
          }
        }
        const patchPlugins = (resolvedPlugins: Plugin[]) => {
          // Force opt-in shared plugins
          let j = 0
          for (let i = 0; i < resolvedPlugins.length; i++) {
            const environmentPlugin = resolvedPlugins[i]
            if (
              configBuilder.sharedPlugins ||
              environmentPlugin.sharedDuringBuild
            ) {
              for (let k = j; k < config.plugins.length; k++) {
                if (environmentPlugin.name === config.plugins[k].name) {
                  resolvedPlugins[i] = config.plugins[k]
                  j = k + 1
                  break
                }
              }
            }
          }
        }
        environmentConfig = await resolveConfigToBuild(
          inlineConfig,
          patchConfig,
          patchPlugins,
        )
      }
      environmentConfigs.push([environmentName, environmentConfig])
    }
    await Promise.all(
      environmentConfigs.map(
        async ([environmentName, environmentConfig]) =>
          await setupEnvironment(environmentName, environmentConfig),
      ),
    )
  }

  return builder
}

export type BuildAppHook = (
  this: MinimalPluginContextWithoutEnvironment,
  builder: ViteBuilder,
) => Promise<void>
