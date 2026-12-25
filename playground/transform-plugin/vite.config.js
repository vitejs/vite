import { resolve } from 'node:path'
import { defineConfig, normalizePath } from 'vite'

const file = normalizePath(resolve(import.meta.dirname, 'index.js'))
let transformCount = 1

const transformPlugin = {
  name: 'transform',
  load(id) {
    if (id === file) {
      // Ensure `index.js` is reloaded if 'plugin-dep-load.js' is changed
      this.addWatchFile('./plugin-dep-load.js')
    }
  },
  transform(code, id) {
    if (id === file) {
      // Ensure `index.js` is reevaluated if 'plugin-dep.js' is changed
      this.addWatchFile('./plugin-dep.js')

      return `
        // Inject TRANSFORM_COUNT
        let TRANSFORM_COUNT = ${transformCount++};

        ${code}
      `
    }
  },
}

const moduleTypePlugins = [
  /** @type {const} */ ...['pre', 'post'].map((enforce) => ({
    name: `module-type-${enforce}`,
    enforce,
    transform(code, id, opts) {
      if (id.endsWith('/foo.json') || id.endsWith('\0/bar.json')) {
        code = code.replace(
          `MODULE_TYPE_${enforce.toUpperCase()}`,
          opts.moduleType,
        )
        return code
      }
    },
  })),
  {
    name: `module-type-load`,
    resolveId(id) {
      if (id === 'virtual:/bar.json') {
        return '\0/bar.json'
      }
    },
    load(id) {
      if (id.endsWith('\0/bar.json')) {
        return JSON.stringify({
          moduleTypePre: 'MODULE_TYPE_PRE',
          moduleTypePost: 'MODULE_TYPE_POST',
        })
      }
    },
  },
  {
    name: 'module-type-custom',
    enforce: 'pre',
    resolveId(id) {
      if (id === 'virtual:/value.custom') return '\0virtual:/value.custom'
      if (id === 'virtual:/data.custom') return '\0virtual:/data.custom'
      if (id === 'virtual:/text.custom') return '\0virtual:/text.custom'
      if (id === 'virtual:/style.custom') return '\0virtual:/style.custom'
      if (id === 'virtual:h') return '\0virtual:h'
    },
    load(id) {
      if (id === '\0virtual:h') {
        return `export function h(tag, _props, ...children) { return tag + ':' + children.join('') }`
      }
      if (id === '\0virtual:/value.custom') {
        return {
          code: 'export default (n: number): number => n + 1',
          moduleType: 'ts',
        }
      }
      if (id === '\0virtual:/data.custom') {
        return {
          code: JSON.stringify({ greeting: 'hello-from-json' }),
          moduleType: 'json',
        }
      }
      if (id === '\0virtual:/text.custom') {
        return {
          code: 'hello-from-text',
          moduleType: 'text',
        }
      }
      if (id === '\0virtual:/style.custom') {
        return {
          code: '.mt-css { color: rgb(255, 0, 0); }',
          moduleType: 'css',
        }
      }
    },
    transform(_code, id) {
      if (id.endsWith('/doc.md')) {
        return {
          code: 'export default () => <span>md-jsx</span>',
          moduleType: 'jsx',
        }
      }
    },
  },
]

const lazyHookFilterPlugin = {
  name: 'lazy-hook-filter',
  options() {
    lazyHookFilterPlugin.transform.filter = { id: '**/index.js' }
  },
  transform: {
    filter: /** @type {import('vite').Rolldown.HookFilter} */ ({
      id: { exclude: ['**/*.js'] },
    }),
    handler(code) {
      return code.replaceAll('LAZY_HOOK_FILTER_CONTENT', 'success')
    },
  },
}

export default defineConfig({
  oxc: {
    jsx: { runtime: 'classic', pragma: 'h' },
    jsxInject: `import { h } from 'virtual:h'`,
  },
  plugins: [transformPlugin, moduleTypePlugins, lazyHookFilterPlugin],
})
