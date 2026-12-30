import module from 'node:module'
import path from 'node:path'
import { defineConfig } from 'vite'

const require = module.createRequire(import.meta.url)

export default defineConfig({
  resolve: {
    alias: [
      { find: 'fs', replacement: path.resolve(import.meta.dirname, 'test.js') },
      { find: 'fs-dir', replacement: path.resolve(import.meta.dirname, 'dir') },
      { find: 'dep', replacement: '@vitejs/test-resolve-linked' },
      {
        find: /^regex\/(.*)/,
        replacement: `${path.resolve(import.meta.dirname, 'dir')}/$1`,
      },
      { find: '/@', replacement: path.resolve(import.meta.dirname, 'dir') },
      { find: '/parent', replacement: '../dir' },
      // aliasing a pattern that conflicts with url schemes
      { find: /^\/\//, replacement: path.join(import.meta.dirname, 'dir/') },
      // aliasing an optimized dep
      { find: 'vue', replacement: 'vue/dist/vue.esm-bundler.js' },
      // aliasing an optimized dep to absolute URL
      {
        find: '@vue/shared',
        replacement: require.resolve('@vue/shared/dist/shared.cjs.prod.js'),
      },
      // aliasing one unoptimized dep to an optimized dep
      { find: 'foo', replacement: 'vue' },
      {
        find: 'custom-resolver',
        replacement: path.resolve(import.meta.dirname, 'test.js'),
        customResolver(id) {
          return id.replace('test.js', 'customResolver.js')
        },
      },
    ],
  },
  server: {
    fs: {
      allow: [path.resolve(import.meta.dirname, 'dir')],
    },
  },
  build: {
    minify: false,
  },
  define: {
    __VUE_OPTIONS_API__: true,
    __VUE_PROD_DEVTOOLS__: true,
    __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: false,
  },
})
