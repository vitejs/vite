import crypto from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type {
  PluginItem as BabelPlugin,
  types as BabelTypes,
} from '@babel/core'
import browserslist from 'browserslist'
import corejsPkg from 'core-js/package.json' with { type: 'json' }
import MagicString from 'magic-string'
import colors from 'picocolors'
import * as vite from 'vite'
import type {
  BuildOptions,
  HtmlTagDescriptor,
  MinimalPluginContextWithoutEnvironment,
  Plugin,
  ResolvedConfig,
  Rollup,
} from 'vite'
import {
  createModernChunkLegacyGuard,
  detectModernBrowserCode,
  dynamicFallbackInlineCode,
  legacyEntryId,
  legacyPolyfillId,
  safari10NoModuleFix,
  systemJSInlineCode,
} from './snippets'
import type { Options } from './types'

// lazy load babel since it's not used during dev
let babel: Promise<typeof import('@babel/core')> | undefined
async function loadBabel() {
  return (babel ??= import('@babel/core'))
}

async function loadPolyfillPlugins(): Promise<BabelPlugin[]> {
  return [
    [
      (await import('babel-plugin-polyfill-corejs3')).default,
      {
        method: 'usage-global',
        version: corejsPkg.version,
        shippedProposals: true,
      },
    ],
    [
      (await import('babel-plugin-polyfill-regenerator')).default,
      {
        method: 'usage-global',
      },
    ],
  ]
}

// The requested module 'browserslist' is a CommonJS module
// which may not support all module.exports as named exports
const { loadConfig: browserslistLoadConfig } = browserslist

// Keep this fallback for Vite releases that do not export renderBuiltUrlForHtml.
function toOutputFilePathInHtml(
  filename: string,
  type: 'asset' | 'public',
  hostId: string,
  hostType: 'js' | 'css' | 'html',
  config: ResolvedConfig,
  toRelative: (filename: string, importer: string) => string,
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
    // @ts-expect-error `decodedBase` is internal
    return joinUrlSegments(config.decodedBase, filename)
  }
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
function joinUrlSegments(a: string, b: string): string {
  if (!a || !b) {
    return a || b || ''
  }
  if (a.endsWith('/')) {
    a = a.substring(0, a.length - 1)
  }
  if (b[0] !== '/') {
    b = '/' + b
  }
  return a + b
}

function toAssetPathFromHtml(
  context: MinimalPluginContextWithoutEnvironment,
  filename: string,
  htmlPath: string,
  config: ResolvedConfig,
): string {
  if (typeof vite.renderBuiltUrlForHtml === 'function') {
    const rendered = vite.renderBuiltUrlForHtml(context, filename, htmlPath)
    if (rendered !== undefined) return rendered
  }
  const relativeUrlPath = vite.normalizePath(
    path.relative(config.root, htmlPath),
  )
  const toRelative = (filename: string, _hostId: string) =>
    getBaseInHTML(relativeUrlPath, config) + filename
  return toOutputFilePathInHtml(
    filename,
    'asset',
    htmlPath,
    'html',
    config,
    toRelative,
  )
}

const legacyEnvVarMarker = `__VITE_IS_LEGACY__`
const modernEnvVarMarker = `__VITE_IS_MODERN__`

// Legacy Oxc minification requires coordinated support
// between plugin-legacy and Vite core.
const legacyOxcMinificationSupportedVersion = '8.1.4'

function parseVersionCore(v: string): number[] {
  return v
    .split('-', 1)[0]
    .split('.')
    .map((part) => Number.parseInt(part, 10) || 0)
}

/** Minimal `>=` comparison for `major.minor.patch(-prerelease)?` version strings */
function isVersionGte(version: string, minVersion: string): boolean {
  const core = parseVersionCore(version)
  const minCore = parseVersionCore(minVersion)
  for (let i = 0; i < 3; i++) {
    if (core[i] !== minCore[i]) return core[i] > minCore[i]
  }
  // a prerelease (e.g. `8.1.2-beta.0`) ranks lower than the corresponding release (`8.1.2`)
  return !version.includes('-') || minVersion.includes('-')
}

const nonLeadingHashInFileNameRE = /[^/]+\[hash(?::\d+)?\]/
const prefixedHashInFileNameRE = /\W?\[hash(?::\d+)?\]/
export const modulePreloadLinkRE: RegExp =
  /<link(?![\w-])[^>]*?\srel=(['"])modulepreload\1[^>]*>/g

// browsers supporting dynamic import + import.meta.resolve + async generator
const modernTargetsEsbuild = [
  'es2020',
  'edge105',
  'firefox106',
  'chrome105',
  'safari16.4',
  'ios16.4',
]
// same with above but by browserslist syntax
// es2020 = chrome 80+, safari 13.1+, firefox 72+, edge 80+
// https://github.com/evanw/esbuild/issues/121#issuecomment-646956379
const modernTargetsBabel =
  'edge>=105, firefox>=106, chrome>=105, safari>=16.4, chromeAndroid>=105, iOS>=16.4'

// Include versions with prefixed syntax such as IE 10 flexbox.
const legacyCssFallbackTargets = [
  'chrome4',
  'edge12',
  'firefox3.6',
  'ie10',
  'ios8.1',
  'opera9',
  'safari3.1',
]

const outputOptionsForLegacyChunks =
  new WeakSet<Rollup.NormalizedOutputOptions>()

function resolveLegacyOutputMinify(
  minify: BuildOptions['minify'],
  supportsOxc: boolean | undefined,
  target?: BuildOptions['target'],
): Rollup.OutputOptions['minify'] {
  const usesOxc = supportsOxc && (minify === 'oxc' || minify === true)
  if (!usesOxc) return false
  if (target === undefined || target === false) return true
  return { compress: { target } }
}

function resolveLegacyBuildMinify(
  minify: BuildOptions['minify'],
  supportsOxc: boolean | undefined,
): BuildOptions['minify'] {
  const usesOxc = supportsOxc && (minify === 'oxc' || minify === true)
  return usesOxc ? 'oxc' : minify ? 'terser' : false
}

function viteLegacyPlugin(options: Options = {}): Plugin[] {
  let config: ResolvedConfig
  let targets: Options['targets']
  const modernTargets: Options['modernTargets'] =
    options.modernTargets || modernTargetsBabel
  const resolveLegacyTargets = (root: string) =>
    options.targets ||
    browserslistLoadConfig({ path: root }) ||
    'last 2 versions and not dead, > 0.3%, Firefox ESR'

  const genLegacy = options.renderLegacyChunks !== false
  const genModern = options.renderModernChunks !== false
  if (!genLegacy && !genModern) {
    throw new Error(
      '`renderLegacyChunks` and `renderModernChunks` cannot be both false',
    )
  }

  const debugFlags = (process.env.DEBUG || '').split(',')
  const isDebug =
    debugFlags.includes('vite:*') || debugFlags.includes('vite:legacy')

  const assumptions = options.assumptions || {}

  const facadeToLegacyChunkMap = new Map()
  const facadeToLegacyImportMap = new Map<string | null, Rollup.OutputAsset>()
  const facadeToLegacyPolyfillMap = new Map()
  const facadeToModernPolyfillMap = new Map()
  const modernPolyfills = new Set<string>()
  const legacyPolyfills = new Set<string>()
  // When discovering polyfills in `renderChunk`, the hook may be non-deterministic, so we group the
  // modern and legacy polyfills in a sorted chunks map for each rendered outputs before merging them.
  const outputToChunkFileNameToPolyfills = new WeakMap<
    Rollup.NormalizedOutputOptions,
    Map<string, { modern: Set<string>; legacy: Set<string> }> | null
  >()

  if (Array.isArray(options.modernPolyfills) && genModern) {
    options.modernPolyfills.forEach((i) => {
      modernPolyfills.add(
        i.includes('/') ? `core-js/${i}` : `core-js/modules/${i}.js`,
      )
    })
  }
  if (Array.isArray(options.additionalModernPolyfills)) {
    options.additionalModernPolyfills.forEach((i) => {
      modernPolyfills.add(i)
    })
  }
  if (Array.isArray(options.polyfills)) {
    options.polyfills.forEach((i) => {
      legacyPolyfills.add(resolvePolyfillSpecifier(i))
    })
  }
  if (Array.isArray(options.additionalLegacyPolyfills)) {
    options.additionalLegacyPolyfills.forEach((i) => {
      legacyPolyfills.add(i)
    })
  }
  const isModernPolyfillExcluded = createPolyfillExcludeFilter(
    options.excludeModernPolyfills,
  )
  const isLegacyPolyfillExcluded = createPolyfillExcludeFilter(
    options.excludeLegacyPolyfills,
  )

  let overriddenBuildTarget = false
  let overriddenBuildTargetOnlyModern = false
  let overriddenDefaultModernTargets = false
  const legacyConfigPlugin: Plugin = {
    name: 'vite:legacy-config',

    async config(config, env) {
      if (env.command === 'build' && !config.build?.ssr) {
        if (!config.build) {
          config.build = {}
        }

        if (genLegacy) {
          // Vite's default target browsers are **not** the same.
          // See https://github.com/vitejs/vite/pull/10052#issuecomment-1242076461
          overriddenBuildTarget = config.build.target !== undefined
          overriddenDefaultModernTargets = options.modernTargets !== undefined
        } else {
          overriddenBuildTargetOnlyModern = config.build.target !== undefined
        }

        if (options.modernTargets) {
          // Package is ESM only
          const { default: browserslistToEsbuild } =
            await import('browserslist-to-esbuild')
          config.build.target = browserslistToEsbuild(options.modernTargets)
        } else {
          config.build.target = modernTargetsEsbuild
        }

        if (genLegacy) {
          // Apply the legacy browser targets to the CSS as it's shared by both builds.
          const legacyTargets = resolveLegacyTargets(
            path.resolve(config.root ?? ''),
          )
          const objectTargets =
            typeof legacyTargets === 'object' && !Array.isArray(legacyTargets)
          if (objectTargets) {
            this.warn(
              `plugin-legacy is using fallback CSS targets for object-form 'targets'. Pass a Browserslist string or array to the plugin's 'targets' option to choose legacy browsers.`,
            )
            config.build.cssTarget = legacyCssFallbackTargets
          } else {
            if (config.build.cssTarget !== undefined) {
              this.warn(
                `plugin-legacy overrode 'build.cssTarget'. Pass a Browserslist string or array to the plugin's 'targets' option to choose legacy browsers.`,
              )
            }
            const { default: browserslistToEsbuild } =
              await import('browserslist-to-esbuild')
            config.build.cssTarget = browserslistToEsbuild(legacyTargets)
          }
        }
      }

      return {
        define: {
          'import.meta.env.LEGACY':
            env.command === 'serve' || config.build?.ssr
              ? false
              : legacyEnvVarMarker,
        },
      }
    },
    configResolved(config) {
      if (overriddenBuildTarget) {
        config.logger.warn(
          colors.yellow(
            `plugin-legacy overrode 'build.target'. You should pass 'targets' as an option to this plugin with the list of legacy browsers to support instead.`,
          ),
        )
      }
      if (overriddenBuildTargetOnlyModern) {
        config.logger.warn(
          colors.yellow(
            `plugin-legacy overrode 'build.target'. You should pass 'modernTargets' as an option to this plugin with the list of browsers to support instead.`,
          ),
        )
      }
      if (overriddenDefaultModernTargets) {
        config.logger.warn(
          colors.yellow(
            `plugin-legacy 'modernTargets' option overrode the builtin targets of modern chunks. Some versions of browsers between legacy and modern may not be supported.`,
          ),
        )
      }
      if (config.isWorker) {
        config.logger.warn(
          colors.yellow(
            `plugin-legacy should not be passed to 'worker.plugins'. Pass to 'plugins' instead. Note that generating legacy chunks for workers are not supported by plugin-legacy.`,
          ),
        )
      }
    },
  }

  let supportsLegacyOxcMinification: boolean | undefined
  const legacyGenerateBundlePlugin: Plugin = {
    name: 'vite:legacy-generate-polyfill-chunk',
    apply: 'build',

    async generateBundle(opts, bundle) {
      if (config.build.ssr) {
        return
      }

      const chunkFileNameToPolyfills =
        outputToChunkFileNameToPolyfills.get(opts)
      if (chunkFileNameToPolyfills == null) {
        throw new Error(
          'Internal @vitejs/plugin-legacy error: discovered polyfills should exist',
        )
      }

      if (!isLegacyBundle(bundle)) {
        // Merge discovered modern polyfills to `modernPolyfills`
        const excludedModernPolyfills = mergeDetectedPolyfills(
          modernPolyfills,
          [...chunkFileNameToPolyfills.values()].flatMap(({ modern }) => [
            ...modern,
          ]),
          isModernPolyfillExcluded,
        )
        if (isDebug && options.excludeModernPolyfills?.length) {
          console.log(
            `[@vitejs/plugin-legacy] excluded modern polyfills:`,
            excludedModernPolyfills,
          )
        }
        if (!modernPolyfills.size) {
          return
        }
        if (isDebug) {
          console.log(
            `[@vitejs/plugin-legacy] modern polyfills:`,
            modernPolyfills,
          )
        }
        await buildPolyfillChunk(
          this,
          config.mode,
          modernPolyfills,
          bundle,
          facadeToModernPolyfillMap,
          config.build,
          'es',
          opts,
          true,
          genLegacy,
          supportsLegacyOxcMinification,
        )
        return
      }

      if (!genLegacy) {
        return
      }

      const discoveredLegacyPolyfills = new Set<string>()
      for (const { legacy } of chunkFileNameToPolyfills.values()) {
        legacy.forEach((p) => discoveredLegacyPolyfills.add(p))
      }

      // legacy bundle
      if (options.polyfills !== false) {
        // check if the target needs Promise polyfill because SystemJS relies on it
        // https://github.com/systemjs/systemjs#ie11-support
        await detectPolyfills(
          `Promise.resolve(); Promise.all();`,
          targets,
          assumptions,
          discoveredLegacyPolyfills,
        )
      }

      // Merge discovered legacy polyfills to `legacyPolyfills`
      const excludedLegacyPolyfills = mergeDetectedPolyfills(
        legacyPolyfills,
        discoveredLegacyPolyfills,
        isLegacyPolyfillExcluded,
      )
      if (isDebug && options.excludeLegacyPolyfills?.length) {
        console.log(
          `[@vitejs/plugin-legacy] excluded legacy polyfills:`,
          excludedLegacyPolyfills,
        )
      }

      if (legacyPolyfills.size || !options.externalSystemJS) {
        if (isDebug) {
          console.log(
            `[@vitejs/plugin-legacy] legacy polyfills:`,
            legacyPolyfills,
          )
        }

        await buildPolyfillChunk(
          this,
          config.mode,
          legacyPolyfills,
          bundle,
          facadeToLegacyPolyfillMap,
          // Legacy polyfill chunks may fallback to terser depending on
          // configured minifier support.
          config.build,
          'iife',
          opts,
          options.externalSystemJS,
          false,
          supportsLegacyOxcMinification,
          // Don't use newer syntax for legacy polyfill chunks
          'es2015',
        )
      }
    },
  }

  const legacyPostPlugin: Plugin = {
    name: 'vite:legacy-post-process',
    enforce: 'post',
    apply: 'build',

    renderStart(opts) {
      // Empty the nested map for this output
      outputToChunkFileNameToPolyfills.set(opts, null)
    },

    configResolved(_config) {
      if (_config.build.lib) {
        throw new Error('@vitejs/plugin-legacy does not support library mode.')
      }
      config = _config

      const viteVersion = this.meta.viteVersion
      supportsLegacyOxcMinification =
        !!viteVersion &&
        isVersionGte(viteVersion, legacyOxcMinificationSupportedVersion)

      if (!supportsLegacyOxcMinification && config.build.minify === 'oxc') {
        config.logger.warn(
          colors.yellow(
            `'oxc' minifier is not supported for legacy chunks by Vite version ${viteVersion}. ` +
              `Please upgrade to Vite version ${legacyOxcMinificationSupportedVersion} or later.`,
          ),
        )
      }

      if (isDebug) {
        console.log(`[@vitejs/plugin-legacy] modernTargets:`, modernTargets)
      }

      if (!genLegacy || config.build.ssr) {
        return
      }

      targets = resolveLegacyTargets(config.root)
      if (isDebug) {
        console.log(`[@vitejs/plugin-legacy] targets:`, targets)
      }

      const getLegacyOutputFileName = (
        fileNames:
          | string
          | ((chunkInfo: Rollup.PreRenderedChunk) => string)
          | undefined,
        defaultFileName = '[name]-legacy-[hash].js',
      ): string | ((chunkInfo: Rollup.PreRenderedChunk) => string) => {
        if (!fileNames) {
          return path.posix.join(config.build.assetsDir, defaultFileName)
        }

        return (chunkInfo) => {
          let fileName =
            typeof fileNames === 'function' ? fileNames(chunkInfo) : fileNames

          if (fileName.includes('[name]')) {
            // [name]-[hash].[format] -> [name]-legacy-[hash].[format]
            fileName = fileName.replace('[name]', '[name]-legacy')
          } else if (nonLeadingHashInFileNameRE.test(fileName)) {
            // custom[hash].[format] -> [name]-legacy[hash].[format]
            // custom-[hash].[format] -> [name]-legacy-[hash].[format]
            // custom.[hash].[format] -> [name]-legacy.[hash].[format]
            // custom.[hash:10].[format] -> custom-legacy.[hash:10].[format]
            fileName = fileName.replace(prefixedHashInFileNameRE, '-legacy$&')
          } else {
            // entry.js -> entry-legacy.js
            // entry.min.js -> entry-legacy.min.js
            fileName = fileName.replace(/(.+?)\.(.+)/, '$1-legacy.$2')
          }

          return fileName
        }
      }

      const createLegacyOutput = (
        options: Rollup.OutputOptions = {},
      ): Rollup.OutputOptions => {
        return {
          ...options,
          format: 'esm',
          entryFileNames: getLegacyOutputFileName(options.entryFileNames),
          chunkFileNames: getLegacyOutputFileName(options.chunkFileNames),
          minify: resolveLegacyOutputMinify(
            config.build.minify,
            supportsLegacyOxcMinification,
            // Don't use newer syntax for legacy chunks
            'es2015',
          ),
        }
      }

      const { rolldownOptions } = config.build
      const { output } = rolldownOptions
      if (Array.isArray(output)) {
        rolldownOptions.output = [
          ...output.map(createLegacyOutput),
          ...(genModern ? output : []),
        ]
      } else {
        rolldownOptions.output = [
          createLegacyOutput(output),
          ...(genModern ? [output || {}] : []),
        ]
      }

      // @ts-expect-error is readonly but should be injected here
      _config.isOutputOptionsForLegacyChunks = (
        opts: Rollup.NormalizedOutputOptions,
      ): boolean => outputOptionsForLegacyChunks.has(opts)
    },

    async renderChunk(raw, chunk, opts, { chunks }) {
      if (config.build.ssr) {
        return null
      }

      // On first run, initialize the map with sorted chunk file names
      let chunkFileNameToPolyfills = outputToChunkFileNameToPolyfills.get(opts)
      if (chunkFileNameToPolyfills == null) {
        chunkFileNameToPolyfills = new Map()
        for (const fileName in chunks) {
          chunkFileNameToPolyfills.set(fileName, {
            modern: new Set(),
            legacy: new Set(),
          })
        }
        outputToChunkFileNameToPolyfills.set(opts, chunkFileNameToPolyfills)
      }
      const polyfillsDiscovered = chunkFileNameToPolyfills.get(chunk.fileName)
      if (polyfillsDiscovered == null) {
        throw new Error(
          `Internal @vitejs/plugin-legacy error: discovered polyfills for ${chunk.fileName} should exist`,
        )
      }

      if (!isLegacyChunk(chunk)) {
        if (
          options.modernPolyfills &&
          !Array.isArray(options.modernPolyfills) &&
          genModern
        ) {
          // analyze and record modern polyfills
          await detectPolyfills(
            raw,
            modernTargets,
            assumptions,
            polyfillsDiscovered.modern,
          )
        }

        const ms = new MagicString(raw)

        if (genLegacy && chunk.isEntry) {
          // append this code to avoid modern chunks running on legacy targeted browsers
          ms.prepend(createModernChunkLegacyGuard(chunk.fileName))
        }

        if (raw.includes(legacyEnvVarMarker)) {
          const re = new RegExp(legacyEnvVarMarker, 'g')
          let match
          while ((match = re.exec(raw))) {
            ms.overwrite(
              match.index,
              match.index + legacyEnvVarMarker.length,
              `false`,
            )
          }
        }

        if (!ms.hasChanged()) {
          return null
        }

        if (this.environment.config.build.sourcemap) {
          return {
            code: ms.toString(),
            map: ms.generateMap({ hires: 'boundary' }),
          }
        }
        return {
          code: ms.toString(),
        }
      }

      if (!genLegacy) {
        return null
      }

      outputOptionsForLegacyChunks.add(opts)

      // avoid emitting assets for legacy bundle
      const needPolyfills =
        options.polyfills !== false && !Array.isArray(options.polyfills)

      // transform the legacy chunk with @babel/preset-env
      const sourceMaps = !!this.environment.config.build.sourcemap
      const babel = await loadBabel()

      // need to transform into systemjs separately from other plugins
      // for preset-env polyfill detection and removal
      const resultSystem = babel.transform(raw, {
        babelrc: false,
        configFile: false,
        ast: true,
        code: false,
        sourceMaps,
        plugins: [
          // @ts-expect-error -- not typed
          (await import('@babel/plugin-transform-dynamic-import')).default,
          // @ts-expect-error -- not typed
          (await import('@babel/plugin-transform-modules-systemjs')).default,
        ],
      })

      const polyfillPlugins = needPolyfills ? await loadPolyfillPlugins() : []
      const babelTransformOptions: babel.TransformOptions = {
        babelrc: false,
        configFile: false,
        cloneInputAst: false,
        compact: !!config.build.minify,
        sourceMaps,
        inputSourceMap: undefined,
        targets,
        assumptions,
        browserslistConfigFile: false,
        // presets are applied in reverse order, so the effective order is:
        // 1. the polyfill plugins (last preset) inject core-js/regenerator
        //    imports based on usage, before preset-env lowers the syntax
        // 2. preset-env transforms the syntax
        // 3. `recordAndRemovePolyfillBabelPlugin` catches and removes the
        //    injected imports before `wrapIIFEBabelPlugin` wraps the body
        presets: [
          [
            () => ({
              plugins: [
                recordAndRemovePolyfillBabelPlugin(polyfillsDiscovered.legacy),
                replaceLegacyEnvBabelPlugin(),
                replaceModernEnvBabelPlugin(),
                wrapIIFEBabelPlugin(),
              ],
            }),
          ],
          [
            (await import('@babel/preset-env')).default,
            {
              bugfixes: true,
              modules: false,
              shippedProposals: true,
            },
          ],
          [() => ({ plugins: polyfillPlugins })],
        ],
      }
      let result: babel.BabelFileResult | null
      if (resultSystem) {
        result = babel.transformFromAstSync(
          resultSystem.ast!,
          undefined,
          babelTransformOptions,
        )
      } else {
        result = babel.transform(raw, babelTransformOptions)
      }
      if (result) return { code: result.code!, map: result.map }
      return null
    },

    transformIndexHtml(html, { chunk, bundle }) {
      if (config.build.ssr) return
      if (!chunk) return
      if (chunk.fileName.includes('-legacy')) {
        // The legacy bundle is built first, and its index.html isn't actually emitted if
        // modern bundle will be generated. Here we simply record its corresponding legacy chunk.
        facadeToLegacyChunkMap.set(chunk.facadeModuleId, chunk.fileName)
        if (config.environments.client.build.chunkImportMap) {
          facadeToLegacyImportMap.set(
            chunk.facadeModuleId,
            bundle![getImportMapFilename(config)]! as Rollup.OutputAsset,
          )
        }
        if (genModern) {
          return
        }
      }
      if (!genModern) {
        html = html
          .replace(/<script type="module".*?<\/script>/g, '')
          .replace(modulePreloadLinkRE, '')
      }

      const tags: HtmlTagDescriptor[] = []
      const htmlFilename = chunk.facadeModuleId?.replace(/\?.*$/, '')

      // 1. inject modern polyfills
      if (genModern) {
        const modernPolyfillFilename = facadeToModernPolyfillMap.get(
          chunk.facadeModuleId,
        )

        if (modernPolyfillFilename) {
          tags.push({
            tag: 'script',
            attrs: {
              type: 'module',
              crossorigin: true,
              src: toAssetPathFromHtml(
                this,
                modernPolyfillFilename,
                chunk.facadeModuleId!,
                config,
              ),
            },
          })
        } else if (modernPolyfills.size) {
          throw new Error(
            `No corresponding modern polyfill chunk found for ${htmlFilename}`,
          )
        }
      }

      if (!genLegacy) {
        return { html, tags }
      }

      // 2. inject importmaps
      if (config.environments.client.build.chunkImportMap) {
        const importMap = facadeToLegacyImportMap.get(chunk.facadeModuleId)!
        const decoder = new TextDecoder()
        tags.push({
          tag: 'script',
          attrs: { type: 'systemjs-importmap' },
          children: (typeof importMap.source === 'string'
            ? importMap.source
            : decoder.decode(importMap.source)
          ).replaceAll('<', '\\u003c'),
          injectTo: 'head',
        })
      }

      // 3. inject Safari 10 nomodule fix
      if (genModern) {
        tags.push({
          tag: 'script',
          attrs: { nomodule: genModern },
          children: safari10NoModuleFix,
          injectTo: 'body',
        })
      }

      // 4. inject legacy polyfills
      const legacyPolyfillFilename = facadeToLegacyPolyfillMap.get(
        chunk.facadeModuleId,
      )
      if (legacyPolyfillFilename) {
        tags.push({
          tag: 'script',
          attrs: {
            nomodule: genModern,
            crossorigin: true,
            id: legacyPolyfillId,
            src: toAssetPathFromHtml(
              this,
              legacyPolyfillFilename,
              chunk.facadeModuleId!,
              config,
            ),
          },
          injectTo: 'body',
        })
      } else if (legacyPolyfills.size) {
        throw new Error(
          `No corresponding legacy polyfill chunk found for ${htmlFilename}`,
        )
      }

      // 5. inject legacy entry
      const legacyEntryFilename = facadeToLegacyChunkMap.get(
        chunk.facadeModuleId,
      )
      if (legacyEntryFilename) {
        // `assets/foo.js` means importing "named register" in SystemJS
        tags.push({
          tag: 'script',
          attrs: {
            nomodule: genModern,
            crossorigin: true,
            // we set the entry path on the element as an attribute so that the
            // script content will stay consistent - which allows using a constant
            // hash value for CSP.
            id: legacyEntryId,
            'data-src': toAssetPathFromHtml(
              this,
              legacyEntryFilename,
              chunk.facadeModuleId!,
              config,
            ),
          },
          children: systemJSInlineCode,
          injectTo: 'body',
        })
      } else {
        throw new Error(
          `No corresponding legacy entry chunk found for ${htmlFilename}`,
        )
      }

      // 6. inject dynamic import fallback entry
      if (legacyPolyfillFilename && legacyEntryFilename && genModern) {
        tags.push({
          tag: 'script',
          attrs: { type: 'module' },
          children: detectModernBrowserCode,
          injectTo: 'head',
        })
        tags.push({
          tag: 'script',
          attrs: { type: 'module' },
          children: dynamicFallbackInlineCode,
          injectTo: 'head',
        })
      }

      return {
        html,
        tags,
      }
    },

    generateBundle(_opts, bundle) {
      if (config.build.ssr) {
        return
      }

      if (isLegacyBundle(bundle) && genModern) {
        const importMapFilename = getImportMapFilename(config)
        // avoid emitting duplicate assets
        for (const name in bundle) {
          if (
            bundle[name].type === 'asset' &&
            !name.endsWith('.map') &&
            !name.includes('-legacy') && // legacy chunks
            name !== importMapFilename // handled by import analysis build plugin
          ) {
            delete bundle[name]
          }
        }
      }
    },
  }

  return [legacyConfigPlugin, legacyGenerateBundlePlugin, legacyPostPlugin]
}

function resolvePolyfillSpecifier(specifier: string): string {
  if (specifier.startsWith(`regenerator`)) {
    return `regenerator-runtime/runtime.js`
  }
  return specifier.includes('/')
    ? `core-js/${specifier}`
    : `core-js/modules/${specifier}.js`
}

function createPolyfillExcludeFilter(
  exclude: (string | RegExp)[] | undefined,
): (polyfill: string) => boolean {
  if (!exclude?.length) {
    return () => false
  }
  const ids = new Set<string>()
  const patterns: RegExp[] = []
  for (const i of exclude) {
    if (typeof i === 'string') {
      ids.add(resolvePolyfillSpecifier(i))
    } else {
      patterns.push(i)
    }
  }
  return (polyfill) =>
    ids.has(polyfill) ||
    patterns.some((re) => {
      // reset in case of `g` or `y` flags, which make `test` stateful
      re.lastIndex = 0
      return re.test(polyfill)
    })
}

/**
 * Adds the detected polyfills that are not excluded to `polyfills`, and
 * returns the excluded ones that are not included anyway (e.g. because they
 * are also listed in `additionalLegacyPolyfills`).
 */
function mergeDetectedPolyfills(
  polyfills: Set<string>,
  detected: Iterable<string>,
  isExcluded: (polyfill: string) => boolean,
): Set<string> {
  const excluded = new Set<string>()
  for (const p of detected) {
    if (!isExcluded(p)) {
      polyfills.add(p)
    } else if (!polyfills.has(p)) {
      excluded.add(p)
    }
  }
  return excluded
}

function getImportMapFilename(config: ResolvedConfig): string {
  const chunkImportMap =
    config.build.rolldownOptions.experimental?.chunkImportMap
  if (typeof chunkImportMap === 'object' && chunkImportMap.fileName) {
    return chunkImportMap.fileName
  }
  return 'importmap.json'
}

export async function detectPolyfills(
  code: string,
  targets: any,
  assumptions: Record<string, boolean>,
  list: Set<string>,
): Promise<void> {
  const babel = await loadBabel()
  const result = babel.transform(code, {
    ast: true,
    code: false,
    babelrc: false,
    configFile: false,
    compact: false,
    targets,
    assumptions,
    browserslistConfigFile: false,
    plugins: await loadPolyfillPlugins(),
  })
  for (const node of result!.ast!.program.body) {
    if (node.type === 'ImportDeclaration') {
      const source = node.source.value
      if (
        source.startsWith('core-js/') ||
        source.startsWith('regenerator-runtime/')
      ) {
        list.add(source)
      }
    }
  }
}

async function buildPolyfillChunk(
  ctx: Rollup.PluginContext,
  mode: string,
  imports: Set<string>,
  bundle: Rollup.OutputBundle,
  facadeToChunkMap: Map<string, string>,
  buildOptions: BuildOptions,
  format: 'iife' | 'es',
  rollupOutputOptions: Rollup.NormalizedOutputOptions,
  excludeSystemJS?: boolean,
  prependModenChunkLegacyGuard?: boolean,
  supportsLegacyOxcMinification?: boolean,
  overrideMinifyCompressTarget?: BuildOptions['target'],
) {
  const { assetsDir, sourcemap, target } = buildOptions
  const minifyCompressTarget = overrideMinifyCompressTarget ?? target
  const minify = resolveLegacyBuildMinify(
    buildOptions.minify,
    supportsLegacyOxcMinification,
  )
  const res = await vite.build({
    mode,
    // so that everything is resolved from here
    root: path.dirname(fileURLToPath(import.meta.url)),
    configFile: false,
    logLevel: 'error',
    plugins: [
      polyfillsPlugin(imports, excludeSystemJS),
      prependModenChunkLegacyGuard && prependModenChunkLegacyGuardPlugin(),
    ],
    build: {
      write: false,
      minify,
      assetsDir,
      sourcemap,
      rolldownOptions: {
        input: {
          polyfills: polyfillId,
        },
        output: {
          format,
          hashCharacters: rollupOutputOptions.hashCharacters,
          entryFileNames: rollupOutputOptions.entryFileNames,
          sourcemapBaseUrl: rollupOutputOptions.sourcemapBaseUrl,
          minify: resolveLegacyOutputMinify(
            buildOptions.minify,
            supportsLegacyOxcMinification,
            minifyCompressTarget,
          ),
        },
      },
    },
    // Don't run esbuild for transpilation or minification
    // because we don't want to transpile code.
    esbuild: false,
    optimizeDeps: {
      esbuildOptions: {
        // If a value above 'es5' is set, esbuild injects helper functions which uses es2015 features.
        // This limits the input code not to include es2015+ codes.
        // But core-js is the only dependency which includes commonjs code
        // and core-js doesn't include es2015+ codes.
        target: 'es5',
      },
    },
  })
  const _polyfillChunk = Array.isArray(res) ? res[0] : res
  if (!('output' in _polyfillChunk)) return
  const polyfillChunk = _polyfillChunk.output.find(
    (chunk) => chunk.type === 'chunk' && chunk.isEntry,
  ) as Rollup.OutputChunk

  // associate the polyfill chunk to every entry chunk so that we can retrieve
  // the polyfill filename in index html transform
  for (const key in bundle) {
    const chunk = bundle[key]
    if (chunk.type === 'chunk' && chunk.facadeModuleId) {
      facadeToChunkMap.set(chunk.facadeModuleId, polyfillChunk.fileName)
    }
  }

  // add the chunk to the bundle
  ctx.emitFile({
    type: 'prebuilt-chunk',
    name: polyfillChunk.name,
    fileName: polyfillChunk.fileName,
    code: polyfillChunk.code,
    facadeModuleId: polyfillChunk.facadeModuleId ?? undefined,
    isEntry: polyfillChunk.isEntry,
    isDynamicEntry: polyfillChunk.isDynamicEntry,
    exports: [],
    map: polyfillChunk.map ?? undefined,
    sourcemapFileName: polyfillChunk.sourcemapFileName ?? undefined,
  })
  if (polyfillChunk.sourcemapFileName) {
    const polyfillChunkMapAsset = _polyfillChunk.output.find(
      (chunk) =>
        chunk.type === 'asset' &&
        chunk.fileName === polyfillChunk.sourcemapFileName,
    ) as Rollup.OutputAsset | undefined
    if (polyfillChunkMapAsset) {
      ctx.emitFile({
        type: 'asset',
        fileName: polyfillChunkMapAsset.fileName,
        source: polyfillChunkMapAsset.source,
      })
    }
  }
}

const polyfillId = '\0vite/legacy-polyfills'

function polyfillsPlugin(
  imports: Set<string>,
  excludeSystemJS?: boolean,
): Plugin {
  return {
    name: 'vite:legacy-polyfills',
    resolveId(id) {
      if (id === polyfillId) {
        return id
      }
    },
    load(id) {
      if (id === polyfillId) {
        return (
          [...imports].map((i) => `import ${JSON.stringify(i)};`).join('') +
          (excludeSystemJS ? '' : `import "systemjs/dist/s.min.js";`)
        )
      }
    },
  }
}

function prependModenChunkLegacyGuardPlugin(): Plugin {
  let sourceMapEnabled!: boolean
  return {
    name: 'vite:legacy-prepend-moden-chunk-legacy-guard',
    configResolved(config) {
      sourceMapEnabled = !!config.build.sourcemap
    },
    renderChunk(code, chunk) {
      const modernChunkLegacyGuard = createModernChunkLegacyGuard(
        chunk.fileName,
      )
      if (!sourceMapEnabled) {
        return modernChunkLegacyGuard + code
      }

      const ms = new MagicString(code)
      ms.prepend(modernChunkLegacyGuard)
      return {
        code: ms.toString(),
        map: ms.generateMap({ hires: 'boundary' }),
      }
    },
  }
}

function isLegacyChunk(chunk: Rollup.RenderedChunk) {
  return chunk.fileName.includes('-legacy')
}

function isLegacyBundle(bundle: Rollup.OutputBundle) {
  const entryChunk = Object.values(bundle).find(
    (output) => output.type === 'chunk' && output.isEntry,
  )

  return !!entryChunk && entryChunk.fileName.includes('-legacy')
}

function recordAndRemovePolyfillBabelPlugin(
  polyfills: Set<string>,
): BabelPlugin {
  return ({ types: t }: { types: typeof BabelTypes }): BabelPlugin => ({
    name: 'vite-remove-polyfill-import',
    post({ path }) {
      path.get('body').forEach((p) => {
        if (t.isImportDeclaration(p.node)) {
          polyfills.add(p.node.source.value)
          p.remove()
        }
      })
    },
  })
}

function replaceLegacyEnvBabelPlugin(): BabelPlugin {
  return ({ types: t }): BabelPlugin => ({
    name: 'vite-replace-env-legacy',
    visitor: {
      Identifier(path) {
        if (path.node.name === legacyEnvVarMarker) {
          path.replaceWith(t.booleanLiteral(true))
        }
      },
    },
  })
}

function replaceModernEnvBabelPlugin(): BabelPlugin {
  return ({ types: t }): BabelPlugin => ({
    name: 'vite-replace-env-modern',
    visitor: {
      Identifier(path) {
        if (path.node.name === modernEnvVarMarker) {
          path.replaceWith(t.booleanLiteral(false))
        }
      },
    },
  })
}

function wrapIIFEBabelPlugin(): BabelPlugin {
  return ({ types: t, template }): BabelPlugin => {
    const buildIIFE = template(';(function(){%%body%%})();')

    return {
      name: 'vite-wrap-iife',
      post({ path }) {
        if (!this.isWrapped) {
          this.isWrapped = true
          path.replaceWith(t.program(buildIIFE({ body: path.node.body })))
        }
      },
    }
  }
}

export const cspHashes: string[] = [
  safari10NoModuleFix,
  systemJSInlineCode,
  detectModernBrowserCode,
  dynamicFallbackInlineCode,
].map((i) => crypto.hash('sha256', i, 'base64'))

export type { Options }

export default viteLegacyPlugin

// Compat for require
function viteLegacyPluginCjs(this: unknown, options: Options): Plugin[] {
  return viteLegacyPlugin.call(this, options)
}
Object.assign(viteLegacyPluginCjs, {
  cspHashes,
  default: viteLegacyPluginCjs,
  detectPolyfills,
})

export { viteLegacyPluginCjs as 'module.exports' }
