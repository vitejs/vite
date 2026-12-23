import { defineConfig } from 'vite'

export default defineConfig({
  server: {
    forwardConsole: true,
    errorOverlay: 'all',
  },
})
