import type { Rollup } from 'vite'
import { build } from 'vite'
import { describe, expect, test } from 'vitest'
import legacy, { modulePreloadLinkRE } from '../index'

describe('modulePreloadLinkRE', () => {
  const matches: Array<[string, string]> = [
    ['rel first', '<link rel="modulepreload" crossorigin href="/assets/x.js">'],
    [
      'rel after other attributes',
      '<link href="/assets/x.js" rel="modulepreload">',
    ],
    ['rel only', '<link rel="modulepreload">'],
    ['self-closing', '<link rel="modulepreload"/>'],
    ['self-closing with space', '<link rel="modulepreload" />'],
    ['single quotes', "<link rel='modulepreload' href='/assets/x.js'>"],
    [
      'attributes across multiple lines',
      '<link\n  rel="modulepreload"\n  href="/assets/x.js"\n>',
    ],
  ]

  for (const [name, html] of matches) {
    test(`matches: ${name}`, () => {
      expect(html.replace(modulePreloadLinkRE, '')).toBe('')
    })
  }

  const nonMatches: Array<[string, string]> = [
    ['tag name with suffix', '<linkfoo rel="modulepreload">'],
    ['custom element with hyphen', '<link-preview rel="modulepreload">'],
    ['bare link tag', '<link>'],
    ['stylesheet link', '<link rel="stylesheet" href="/assets/x.css">'],
    ['preload (not modulepreload)', '<link rel="preload" href="/assets/x.js">'],
    [
      'attribute name ending in rel',
      '<link xrel="modulepreload" href="/assets/x.js">',
    ],
    ['mismatched quotes', `<link rel="modulepreload'>`],
  ]

  for (const [name, html] of nonMatches) {
    test(`does not match: ${name}`, () => {
      expect(html.replace(modulePreloadLinkRE, '')).toBe(html)
    })
  }
})

describe('cssTarget', () => {
  async function buildCss(targets?: string) {
    const outputs = (await build({
      configFile: false,
      logLevel: 'silent',
      plugins: [
        legacy({ targets }),
        {
          name: 'virtual-entry',
          resolveId(id) {
            if (id === 'entry.js' || id === 'style.css') return `/${id}`
          },
          load(id) {
            if (id === '/entry.js') return `import 'style.css'`
            if (id === '/style.css') {
              return '.a { -webkit-user-select: none; -moz-user-select: none; user-select: none; color: rgba(0, 0, 0, 0.5) }'
            }
          },
        },
      ],
      build: { write: false, rolldownOptions: { input: 'entry.js' } },
    })) as Rollup.RollupOutput[]
    const css = outputs
      .flatMap((o) => o.output)
      .find((chunk) => chunk.fileName.endsWith('.css')) as Rollup.OutputAsset
    return css.source
  }

  test('keeps the prefixes needed by the modern browsers', async () => {
    expect(await buildCss()).toContain('-webkit-user-select:none')
  })

  test('keeps the prefixes needed by the legacy browsers', async () => {
    expect(await buildCss('firefox 60')).toContain('-moz-user-select:none')
  })

  test('does not generate #RRGGBBAA colors', async () => {
    expect(await buildCss()).toContain('rgba(')
  })
})
