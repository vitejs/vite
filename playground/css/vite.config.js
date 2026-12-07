import path from 'node:path'
import { pathToFileURL } from 'node:url'
import stylus from 'stylus'
import { defineConfig } from 'vite'

// trigger scss bug: https://github.com/sass/dart-sass/issues/710
// make sure Vite handles safely
// @ts-expect-error refer to https://github.com/vitejs/vite/pull/11079
globalThis.window = {}
// @ts-expect-error refer to https://github.com/vitejs/vite/pull/11079
globalThis.location = new URL('http://localhost/')

const dirname = import.meta.dirname

const initializedEnvironments = new WeakSet()

export default defineConfig({
  input: {
    index: path.resolve(dirname, './index.html'),
    treeshakeScoped: path.resolve(dirname, './treeshake-scoped/index.html'),
    empty: path.resolve(dirname, './empty.css'),
  },
  plugins: [
    {
      // the replacement the customResolver deprecation warning points users to
      name: 'test-layers-resolver',
      enforce: 'pre',
      applyToEnvironment() {
        return {
          name: 'test-layers-environment-resolver',
          buildStart() {
            initializedEnvironments.add(this.environment)
          },
          resolveId(id) {
            if (id.startsWith('~layers/')) {
              if (!initializedEnvironments.has(this.environment)) {
                throw new Error(
                  'CSS resolver did not use the initialized environment',
                )
              }
              return path.resolve(
                dirname,
                'user-resolver',
                id.slice('~layers/'.length),
              )
            }
          },
        }
      },
    },
    {
      name: 'test-legacy-css-resolver',
      configResolved(config) {
        const createResolver = config.createResolver.bind(config)
        config.createResolver = (options) => {
          const resolve = createResolver(options)
          return (id, importer, aliasOnly, ssr) =>
            resolve(
              id.replace(/^~legacy-layers\//, '~layers/'),
              importer,
              aliasOnly,
              ssr,
            )
        }
      },
    },
    {
      name: 'test-less-resolver-scope',
      enforce: 'pre',
      resolveId(id, importer) {
        const from = importer?.replaceAll('\\', '/')
        if (
          (id === './icon.png' && from?.endsWith('/nested/nested.less')) ||
          (id === '../images/backgrounds/form-select.svg' &&
            from?.endsWith('/less/components/form.less')) ||
          (id === 'less-plugin/test.js' && from?.endsWith('/*'))
        ) {
          throw new Error(`Less sent ${id} to a user resolver`)
        }
      },
    },
    {
      // a pre plugin that marks things external must not break @import
      name: 'test-layers-external',
      enforce: 'pre',
      resolveId(id, importer) {
        if (
          id === './external.css' &&
          importer?.endsWith('external-layer.css')
        ) {
          return { id, external: true }
        }
      },
    },
    {
      // same thing with the object hook form
      name: 'test-layers-resolver-hook',
      resolveId: {
        order: 'pre',
        handler(id) {
          if (id.startsWith('~layers-hook/')) {
            return path.resolve(
              dirname,
              'user-resolver',
              id.slice('~layers-hook/'.length),
            )
          }
        },
      },
    },
    {
      // Emulate a UI framework component where a framework module would import
      // scoped CSS files that should treeshake if the default export is not used.
      name: 'treeshake-scoped-css',
      enforce: 'pre',
      async resolveId(id, importer) {
        if (!importer || !id.endsWith('-scoped.css')) return

        const resolved = await this.resolve(id, importer)
        if (!resolved) return

        return {
          ...resolved,
          meta: {
            vite: {
              cssScopeTo: [
                importer,
                resolved.id.includes('barrel') ? undefined : 'default',
              ],
            },
          },
        }
      },
    },
  ],
  build: {
    cssTarget: 'chrome61',
    rolldownOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('manual-chunk.css')) {
            return 'dir/dir2/manual-chunk'
          }
        },
      },
    },
    emptyOutDir: false, // the dist directory is shared with other configs
  },
  esbuild: {
    logOverride: {
      'unsupported-css-property': 'silent',
    },
  },
  resolve: {
    alias: [
      { find: '=', replacement: dirname },
      { find: /^=replace\/(.*)/, replacement: `${dirname}/$1` },
      { find: 'spacefolder', replacement: dirname + '/folder with space' },
      { find: '#alias', replacement: dirname + '/aliased/foo.css' },
      {
        find: '#alias?inline',
        replacement: dirname + '/aliased/foo.css?inline',
      },
      {
        find: '#alias-module',
        replacement: dirname + '/aliased/bar.module.css',
      },
    ],
  },
  css: {
    modules: {
      generateScopedName: '[name]__[local]___[hash:base64:5]',

      // example of how getJSON can be used to generate
      // typescript typings for css modules class names

      // getJSON(cssFileName, json, _outputFileName) {
      //   let typings = 'declare const classNames: {\n'
      //   for (let className in json) {
      //     typings += `    "${className}": string;\n`
      //   }
      //   typings += '};\n'
      //   typings += 'export default classNames;\n'
      //   const { join, dirname, basename } = require('path')
      //   const typingsFile = join(
      //     dirname(cssFileName),
      //     basename(cssFileName) + '.d.ts'
      //   )
      //   require('fs').writeFileSync(typingsFile, typings)
      // },
    },
    preprocessorOptions: {
      scss: {
        additionalData: `$injectedColor: orange;`,
        importers: [
          {
            canonicalize(url) {
              return url === 'virtual-dep' || url.endsWith('.wxss')
                ? new URL('custom-importer:virtual-dep')
                : null
            },
            load() {
              return {
                contents: ``,
                syntax: 'scss',
              }
            },
          },
          {
            canonicalize(url) {
              return url === 'virtual-file-absolute'
                ? new URL('custom-importer:virtual-file-absolute')
                : null
            },
            load() {
              return {
                contents: `@use "${pathToFileURL(path.join(import.meta.dirname, 'file-absolute.scss')).href}"`,
                syntax: 'scss',
              }
            },
          },
        ],
      },
      styl: {
        additionalData: `$injectedColor ?= orange`,
        imports: [
          './options/relative-import.styl',
          path.join(dirname, 'options/absolute-import.styl'),
        ],
        define: {
          $definedColor: new stylus.nodes.RGBA(51, 197, 255, 1),
          definedFunction: () => new stylus.nodes.RGBA(255, 0, 98, 1),
        },
      },
    },
    preprocessorMaxWorkers: true,
  },
})
