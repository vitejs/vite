import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [
    {
      name: 'throws',
      config() {
        throw new Error('missing apiKey')
      },
    },
  ],
})
