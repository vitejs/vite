import { defineConfig } from 'vite'

export default defineConfig({
  input: ['index.html', 'src/worker.js'],
  build: {
    outDir: 'dist/normal',
    minify: 'terser',
    terserOptions: {
      format: {
        beautify: true,
      },
      compress: {
        passes: 3,
      },
    },
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: 'chunk',
              test: 'chunk.js',
            },
          ],
        },
      },
    },
  },
})
