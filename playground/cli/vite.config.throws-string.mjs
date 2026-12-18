import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [
    {
      name: 'throws',
      config() {
        throw 'missing apiKey'
      },
    },
  ],
})
