import path from 'node:path'
import { defineConfig } from 'vite'
import matrixTestResultPlugin from './matrixTestResultPlugin.ts'
import safeModulePathPlugin from './safeModulePathPlugin.ts'
import svgVirtualModulePlugin from './svgVirtualModulePlugin.ts'
import { getWindows83ShortNameForDotEnv } from './windows83Filename.ts'

const BASE = '/base/'

export default defineConfig({
  base: BASE,
  input: {
    main: path.resolve(import.meta.dirname, 'src/index.html'),
  },
  build: {
    outDir: 'dist/base',
  },
  experimental: {
    importAttributes: true,
  },
  server: {
    fs: {
      strict: true,
      allow: [path.resolve(import.meta.dirname, 'src')],
    },
    hmr: {
      overlay: false,
    },
    headers: {
      'x-served-by': 'vite',
    },
  },
  preview: {
    headers: {
      'x-served-by': 'vite',
    },
  },
  define: {
    ROOT: JSON.stringify(path.dirname(import.meta.dirname).replace(/\\/g, '/')),
    BASE: JSON.stringify(BASE),
    DOTENV83SHORTNAME: JSON.stringify(getWindows83ShortNameForDotEnv()),
  },
  plugins: [
    svgVirtualModulePlugin(),
    safeModulePathPlugin(),
    matrixTestResultPlugin(),
  ],
})
