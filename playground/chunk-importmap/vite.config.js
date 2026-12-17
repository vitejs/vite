import { resolve } from 'node:path'
import { defineConfig } from 'vite'

export default defineConfig({
  input: {
    index: resolve(import.meta.dirname, 'index.html'),
    noModuleScript: resolve(import.meta.dirname, 'no-module-script.html'),
  },
  build: {
    chunkImportMap: true,
    sourcemap: true,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: 'static',
              test: /\/static\.js$/,
            },
          ],
        },
      },
    },
  },
})
