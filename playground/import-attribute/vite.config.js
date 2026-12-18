import { resolve } from 'node:path'
import { defineConfig, normalizePath } from 'vite'

const variantFile = normalizePath(resolve(import.meta.dirname, 'variant.js'))
const selfImportFile = normalizePath(
  resolve(import.meta.dirname, 'self-import.js'),
)
const selfImporterId = selfImportFile + '?v=entry'

export default defineConfig(({ command }) => ({
  input:
    command === 'build'
      ? [resolve(import.meta.dirname, 'index.html'), 'asset-entry']
      : undefined,
  experimental: {
    importAttributes: true,
  },
  plugins: [
    {
      name: 'attribute-variants',
      apply: 'serve',
      enforce: 'pre',
      config(config) {
        if (!config.experimental?.bundledDev) {
          return {
            input: [
              resolve(import.meta.dirname, 'index.html'),
              resolve(import.meta.dirname, 'attribute-variants.html'),
              resolve(import.meta.dirname, 'self-import.html'),
            ],
          }
        }
      },
      resolveId(source) {
        if (
          source === 'virtual:variant-first' ||
          source === 'virtual:variant-second'
        ) {
          return {
            id: variantFile,
            attributes: {
              kind: source === 'virtual:variant-first' ? 'first' : 'second',
              lang: 'a&b?#=% 日本語',
            },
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
      load(_id, { rawId }) {
        if (
          rawId.startsWith(selfImportFile + '?') &&
          rawId !== selfImporterId
        ) {
          return 'export default import.meta.url'
        }
      },
      transform(code, _id, { rawId, attributes }) {
        if (rawId === variantFile) {
          const suffix = JSON.stringify(
            ` ${attributes.kind} ${attributes.lang}`,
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
