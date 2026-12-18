import { expect, test } from 'vitest'
import { unescapeHashPlaceholders } from '../../plugins/asset'

test('unescapes only known hash placeholders in encoded URLs', () => {
  expect(
    unescapeHashPlaceholders(
      '/assets/lazy-!~%7b00%24%7d~.js?other=!~%7bfoo%7d~',
      (placeholder) => placeholder === '!~{00$}~',
    ),
  ).toBe('/assets/lazy-!~{00$}~.js?other=!~%7bfoo%7d~')
})
