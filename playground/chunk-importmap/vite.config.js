import { defineConfig } from 'vite'

export default defineConfig({
  build: {
    chunkImportMap: true,
    modulePreload: {
      resolveDependencies: (_file, deps, { hostType }) =>
        hostType === 'js' ? deps.map((dep) => `${dep}?preload=1#js`) : deps,
    },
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
