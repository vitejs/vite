import { resolve } from 'node:path'
import { defineConfig } from 'vite'

const importerPrefix = '\0report-importer:'

export default defineConfig({
  experimental: {
    importAttributes: false,
  },
  plugins: [
    {
      name: 'forward-resolve',
      apply: 'serve',
      config(config, { command }) {
        if (!config.experimental?.bundledDev) {
          return {
            input: [
              resolve(import.meta.dirname, 'index.html'),
              resolve(import.meta.dirname, 'raw-importer.html'),
              // serve-only: build uses the native plugins which don't read
              // the `experimental.importAttributes` flag
              ...(command === 'serve'
                ? [resolve(import.meta.dirname, 'with-disabled.html')]
                : []),
            ],
          }
        }
      },
      resolveId(source, importer) {
        if (source === 'virtual:forward-importer') {
          return this.resolve('virtual:report-importer', {
            rawId: importer,
            attributes: { kind: 'entry' },
          })
        }
      },
    },
    {
      name: 'report-importer',
      apply: 'serve',
      resolveId(source, importer) {
        if (source === 'virtual:report-importer') {
          return importerPrefix + Buffer.from(importer).toString('base64url')
        }
      },
      load(id) {
        if (id.startsWith(importerPrefix)) {
          const importer = Buffer.from(
            id.slice(importerPrefix.length),
            'base64url',
          ).toString()
          return `export default ${JSON.stringify(importer)}`
        }
      },
    },
  ],
})
