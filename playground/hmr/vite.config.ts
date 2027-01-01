import fs from 'node:fs/promises'
import path from 'node:path'
import { globSync } from 'tinyglobby'
import { defineConfig } from 'vite'
import type { Plugin } from 'vite'
import { inject } from 'vitest'
import { TestCssLinkPlugin } from './css-link/plugin.ts'
import { TestCssStylePlugin } from './css-style/plugin.ts'

const isBundledDev =
  !!process.env.VITEST && inject('playgroundMode') === 'serve-bundled'

const acceptExportsPages = globSync('./accept-exports/*/index.html', {
  absolute: true,
  expandDirectories: false,
  onlyFiles: true,
  // not used by any test cases
  ignore: ['**/export-from/**', '**/reexports.bak/**'],
  cwd: import.meta.dirname,
})

export default defineConfig(({ command }) => ({
  input: [
    path.resolve(import.meta.dirname, './index.html'),
    ...(command === 'build'
      ? []
      : [
          ...[
            'css-link',
            'css-style',
            ...(isBundledDev ? [] : ['missing-import', 'missing-file']),
          ].map((dir) => path.resolve(import.meta.dirname, dir, 'index.html')),
          ...(isBundledDev
            ? []
            : [
                path.resolve(
                  import.meta.dirname,
                  './missing-file/direct-script.html',
                ),
              ]),
          path.resolve(import.meta.dirname, './entry-cycle/index.html'),
          path.resolve(import.meta.dirname, './entry-cycle/entry-cycle.js'),
          path.resolve(
            import.meta.dirname,
            './entry-import-removed/index.html',
          ),
          path.resolve(
            import.meta.dirname,
            './entry-import-removed/imported-entry.js',
          ),
          path.resolve(
            import.meta.dirname,
            './entry-import-removed/importing-entry.js',
          ),
          ...acceptExportsPages,
        ]),
    path.resolve(
      import.meta.dirname,
      './unicode-path/中文-にほんご-한글-🌕🌖🌗/index.html',
    ),
    path.resolve(import.meta.dirname, './counter/index.html'),
    path.resolve(
      import.meta.dirname,
      './self-accept-within-circular/index.html',
    ),
    path.resolve(import.meta.dirname, './css-deps/index.html'),
    path.resolve(import.meta.dirname, './watch-path/index.html'),
  ],
  experimental: {
    hmrPartialAccept: true,
  },
  build: {
    assetsInlineLimit(filePath) {
      if (filePath.endsWith('logo-no-inline.svg')) {
        return false
      }
    },
  },
  plugins: [
    {
      name: 'mock-custom',
      async hotUpdate({ file, read }) {
        if (file.endsWith('customFile.js')) {
          const content = await read()
          const msg = content.match(/export const msg = '(\w+)'/)[1]
          this.environment.hot.send('custom:foo', { msg })
          this.environment.hot.send('custom:remove', { msg })
        }
      },
      configureServer(server) {
        server.environments.client.hot.on(
          'custom:remote-add',
          ({ a, b }, client) => {
            client.send('custom:remote-add-result', { result: a + b })
          },
        )
      },
    },
    virtualPlugin(),
    virtualInvalidationPlugin(),
    transformCountPlugin(),
    watchCssDepsPlugin(),
    watchCssDepsLoadPlugin(),
    watchPathPlugin(),
    TestCssLinkPlugin(),
    TestCssStylePlugin(),
    hotEventsPlugin(),
  ],
}))

// Virtual module that calls invalidate()
function virtualInvalidationPlugin(): Plugin {
  return {
    name: 'virtual-invalidation-file',
    resolveId(id) {
      if (id === 'virtual:invalidation-file') {
        return '\0virtual:invalidation-file'
      }
    },
    load(id) {
      if (id === '\0virtual:invalidation-file') {
        // Import a real file so editing it triggers Vite's HMR pipeline.
        // The virtual module accepts and immediately invalidates,
        // which should propagate to its importers.
        return `\
import { depValue } from '/virtual-invalidation/dep.js';
export const value = depValue;
if (import.meta.hot) {
  import.meta.hot.accept(() => {
    import.meta.hot.invalidate()
  })
}`
      }
    },
  }
}

function virtualPlugin(): Plugin {
  let num = 0
  return {
    name: 'virtual-file',
    resolveId(id) {
      if (id.startsWith('virtual:file')) {
        return '\0' + id
      }
    },
    load(id) {
      if (id.startsWith('\0virtual:file')) {
        return `\
import { virtual as _virtual } from "/importedVirtual.js";
export const virtual = _virtual + '${num}';`
      }
    },
    configureServer(server) {
      server.environments.client.hot.on('virtual:increment', async (suffix) => {
        const mod = await server.environments.client.moduleGraph.getModuleById(
          '\0virtual:file' + (suffix || ''),
        )
        if (mod) {
          num++
          server.environments.client.reloadModule(mod)
        }
      })
    },
  }
}

function transformCountPlugin(): Plugin {
  let num = 0
  return {
    name: 'transform-count',
    transform(code) {
      if (code.includes('__TRANSFORM_COUNT__')) {
        return code.replace('__TRANSFORM_COUNT__', String(++num))
      }
    },
  }
}

function watchCssDepsPlugin(): Plugin {
  return {
    name: 'watch-css-deps',
    async transform(code, id) {
      // replace the `replaced` identifier in the CSS file with the adjacent
      // `dep.js` file's `color` variable.
      if (id.includes('css-deps/main.css')) {
        const depPath = path.resolve(import.meta.dirname, './css-deps/dep.js')
        const dep = await fs.readFile(depPath, 'utf-8')
        const color = dep.match(/color = '(.+?)'/)[1]
        this.addWatchFile(depPath)
        return code.replace('replaced', color)
      }
    },
  }
}

function watchCssDepsLoadPlugin(): Plugin {
  const virtualId = '\0virtual:css-deps-load.css'
  const depPath = path.resolve(import.meta.dirname, './css-deps/dep-load.js')
  return {
    name: 'watch-css-deps-load',
    resolveId(id) {
      if (id.includes('css-deps/main-load.css')) {
        const query = id.includes('?') ? id.slice(id.indexOf('?')) : ''
        return virtualId + query
      }
    },
    load(id) {
      if (id.startsWith(virtualId)) {
        this.addWatchFile(depPath)
        return `\
.css-deps-load {
  color: replaced;
}
`
      }
    },
    async transform(code, id) {
      if (id.startsWith(virtualId)) {
        const dep = await fs.readFile(depPath, 'utf-8')
        const color = dep.match(/color = '(.+?)'/)[1]
        return code.replace('replaced', color)
      }
    },
  }
}

function watchPathPlugin(): Plugin {
  const directory = path.resolve(import.meta.dirname, './watch-path/pages')
  const file = path.resolve(import.meta.dirname, './watch-path/missing.txt')
  return {
    name: 'watch-path',
    resolveId(id) {
      if (id.startsWith('virtual:watch-path/')) {
        return '\0' + id
      }
    },
    async load(id) {
      if (id === '\0virtual:watch-path/directory') {
        this.addWatchFile(directory)
        const files = await fs.readdir(directory)
        return `export default ${JSON.stringify(files.sort().join(', '))}`
      }
      if (id === '\0virtual:watch-path/missing-file') {
        this.addWatchFile(file)
        const content = await fs.readFile(file, 'utf-8').catch(() => 'missing')
        return `export default ${JSON.stringify(content)}`
      }
    },
  }
}

function hotEventsPlugin(): Plugin {
  return {
    name: 'hot-events',
    configureServer(server) {
      let connectCount = 0
      let disconnectCount = 0
      const clientEnv = server.environments.client
      clientEnv.hot.on('vite:client:connect', () => connectCount++)
      clientEnv.hot.on('vite:client:disconnect', () => disconnectCount++)

      server.middlewares.use((req, res, next) => {
        if (req.url === '/hot-events-counts') {
          res.setHeader('Content-Type', 'application/json')
          res.end(JSON.stringify({ connectCount, disconnectCount }))
          return
        }
        next()
      })
    },
  }
}
