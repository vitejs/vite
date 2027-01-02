import { describe, expect, test } from 'vitest'
import { decodeSourceURL, encodeSourceURL } from '../utils'

describe('encodeSourceURL / decodeSourceURL', () => {
  test.each([
    '/src/plain.js',
    '/src/my file.js',
    '/src/caf%C3%A9 menu.js',
    '/src/100%25 ok.js',
    '/src/mod.js?q=a%2B b',
    '/src/a\u00A0b.js',
    '/src/caf%C3%A9\u3000menu.js',
    '/src/%FF ok.js',
  ])('round-trips %s', (id) => {
    expect(decodeSourceURL(encodeSourceURL(id))).toBe(id)
  })
})
