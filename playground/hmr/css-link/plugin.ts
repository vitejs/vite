import path from 'node:path'
import { type Plugin, normalizePath } from 'vite'

// use plugin to simulate server rendered css link
export function TestCssLinkPlugin(): Plugin {
  return {
    name: 'test-css-link',
    transformIndexHtml: {
      handler(_html, ctx) {
        if (!ctx.filename.endsWith('/css-link/index.html')) return
        const id = normalizePath(
          path.resolve(import.meta.dirname, 'styles.css'),
        )
        ctx.server?.environments.client.addSafeModule(`${id}?direct`)
        return [
          // A non-stylesheet link with an overlapping href must not be picked
          // up by CSS HMR in place of the actual stylesheet link.
          {
            tag: 'link',
            attrs: {
              rel: 'canonical',
              href: 'https://example.com/css-link/styles.css/',
            },
          },
          {
            tag: 'link',
            attrs: {
              rel: 'stylesheet',
              href: '/css-link/styles.css',
              'data-vite-dev-id': id,
            },
          },
        ]
      },
    },
  }
}
