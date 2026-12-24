import { resolve } from 'node:path'
import { defineConfig, normalizePath } from 'vite'

const variantFile = normalizePath(resolve(import.meta.dirname, 'variant.js'))
const variantQuery = '?plugin=a%26b?value'
const selfImportFile = normalizePath(
  resolve(import.meta.dirname, 'self-import.js'),
)
const selfImporterId = selfImportFile + '?v=entry'
const virtualVariantId =
  '\0virtual:attribute-variant.js?plugin=a%26b&attributes=ordinary'
const jsonValuesId = '\0virtual:json-values.json'
const attributeDep = '@vitejs/test-import-attribute-dep'
const attributeDepAlias = 'attribute-dep-alias'

export default defineConfig(({ command }) => ({
  input:
    command === 'build'
      ? [resolve(import.meta.dirname, 'index.html'), 'asset-entry']
      : undefined,
  experimental: {
    importAttributes: true,
  },
  json: {
    stringify: true,
  },
  plugins: [
    {
      name: 'local-loaders',
      enforce: 'pre',
      resolveId(source, _importer, { attributes }) {
        if (source === 'virtual:json-values') return jsonValuesId
        if (source === './local-text') {
          return {
            id: normalizePath(resolve(import.meta.dirname, 'local-json.data')),
            attributes: { ...attributes, type: 'text' },
          }
        }
      },
      load(_id, { rawId }) {
        if (rawId === jsonValuesId) {
          return '\uFEFF{"__proto__":{"value":1},"x-y":-0,"default":2,"\\ud800":"value"}'
        }
      },
    },
    {
      name: 'attribute-variants',
      apply: 'serve',
      enforce: 'pre',
      config(config) {
        if (!config.experimental?.bundledDev) {
          return {
            resolve: { alias: { [attributeDepAlias]: attributeDep } },
            optimizeDeps: { include: [attributeDep, attributeDepAlias] },
            input: [
              resolve(import.meta.dirname, 'index.html'),
              resolve(import.meta.dirname, 'attribute-variants.html'),
              resolve(import.meta.dirname, 'self-import.html'),
            ],
          }
        }
      },
      resolveId(source, importer, options) {
        if (source === 'virtual:attribute-variant') return virtualVariantId
        if (source === 'virtual:forward-attribute-dep') {
          return this.resolve(attributeDepAlias, importer, options)
        }
        if (
          (source === './variant.js' ||
            source === './variant.js' + variantQuery) &&
          options.attributes.kind === 'requested'
        ) {
          return {
            id: variantFile + source.slice('./variant.js'.length),
            attributes: { ...options.attributes, kind: 'first' },
          }
        }
        if (source === '/self-import.js') {
          return {
            id: selfImporterId,
            attributes: { kind: 'first', lang: 'en' },
          }
        }
        if (source === 'virtual:self-import-same') {
          return {
            id: selfImportFile + '?variant',
            attributes: { lang: 'en', kind: 'first' },
          }
        }
        if (source === 'virtual:self-import-different') {
          return {
            id: selfImportFile + '?variant',
            attributes: { kind: 'second', lang: 'en' },
          }
        }
      },
      load(_id, { rawId, attributes }) {
        if (rawId === virtualVariantId) {
          return `export default ${JSON.stringify(`${attributes.kind} ${attributes.lang}`)}`
        }
        if (
          attributes.kind &&
          rawId.includes(`/node_modules/${attributeDep}/index.js`)
        ) {
          return `export const moduleValue = ${JSON.stringify(`source ${attributes.kind}`)}`
        }
        if (
          rawId.startsWith(selfImportFile + '?') &&
          rawId !== selfImporterId
        ) {
          return 'export default import.meta.url'
        }
      },
      transform(code, _id, { rawId, attributes }) {
        if (rawId === variantFile || rawId === variantFile + variantQuery) {
          const suffix = JSON.stringify(
            attributes.kind ? ` ${attributes.kind} ${attributes.lang}` : '',
          )
          return `${code}\nexport const value = message + ${suffix}`
        }
      },
    },
    {
      name: 'asset-entry',
      apply: 'build',
      enforce: 'pre',
      resolveId(source) {
        if (source === 'asset-entry') {
          return {
            id: resolve(import.meta.dirname, 'asset-entry.svg'),
            attributes: { variant: 'test' },
          }
        }
      },
    },
  ],
}))
