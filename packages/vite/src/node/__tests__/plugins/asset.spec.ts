import { resolve } from 'node:path'
import type { RolldownOutput } from 'rolldown'
import { assert, expect, test, vi } from 'vitest'
import { build } from '../../build'
import { unescapeHashPlaceholders, urlToBuiltUrl } from '../../plugins/asset'

for (const [forceInline, forceFirst] of [
  [false, false],
  [false, true],
  [true, false],
  [true, true],
] as const) {
  test(`asset URL requests honor forceInline=${forceInline} with the forced request ${forceFirst ? 'first' : 'last'}`, async () => {
    const root = resolve(import.meta.dirname, '../packages/build-project')
    const assetsInlineLimit = vi.fn(() => !forceInline)
    const result = (await build({
      root,
      logLevel: 'silent',
      input: 'entry.js',
      build: { write: false, assetsInlineLimit },
      plugins: [
        {
          name: 'asset-url-order',
          resolveId(id) {
            if (id === 'entry.js') return '\0entry.js'
          },
          async load(id) {
            if (id !== '\0entry.js') return
            const first = await urlToBuiltUrl(
              this,
              '/asset.txt',
              id,
              forceFirst ? forceInline : undefined,
            )
            const second = await urlToBuiltUrl(
              this,
              '/asset.txt',
              id,
              forceFirst ? undefined : forceInline,
            )
            const automatic = await urlToBuiltUrl(this, '/asset.txt', id)
            expect(automatic).toBe(forceFirst ? second : first)
            return `console.log(${JSON.stringify(first)}, ${JSON.stringify(second)})`
          },
        },
      ],
    })) as RolldownOutput

    const asset = result.output.find((output) => output.type === 'asset')
    const entry = result.output.find((output) => output.type === 'chunk')
    assert(asset && entry)
    expect(assetsInlineLimit).toHaveBeenCalledTimes(1)
    expect(entry.code).toContain('data:text/plain;base64,')
    expect(entry.code).toContain(asset.fileName)
  })
}

test('unescapes only known hash placeholders in encoded URLs', () => {
  expect(
    unescapeHashPlaceholders(
      '/assets/lazy-!~%7b00%24%7d~.js?other=!~%7bfoo%7d~',
      (placeholder) => placeholder === '!~{00$}~',
    ),
  ).toBe('/assets/lazy-!~{00$}~.js?other=!~%7bfoo%7d~')
})
