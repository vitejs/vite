import { describe, expect, test } from 'vitest'
import {
  parseBuiltAssetSpecifier,
  stringifyBuiltAssetSpecifier,
} from '../builtUrl'

describe('parseBuiltAssetSpecifier', () => {
  test('parses an absolute URL with credentials and a port', () => {
    expect(
      parseBuiltAssetSpecifier(
        'https://user:p%40ss@cdn.example.com:8443/assets/icon%23dark.svg?theme=dark&theme=light#icon%20dark',
      ),
    ).toStrictEqual({
      type: 'url',
      value: {
        protocol: 'https:',
        hostname: 'cdn.example.com',
        username: 'user',
        password: 'p%40ss',
        port: 8443,
        pathname: '/assets/icon%23dark.svg',
        searchParams: new URLSearchParams([
          ['theme', 'dark'],
          ['theme', 'light'],
        ]),
        hash: '#icon%20dark',
      },
    })
  })

  test('parses a scheme-relative URL with an IPv6 hostname', () => {
    expect(
      parseBuiltAssetSpecifier('//[2001:db8::1]:8080/logo.svg'),
    ).toStrictEqual({
      type: 'url',
      value: {
        protocol: undefined,
        hostname: '[2001:db8::1]',
        username: undefined,
        password: undefined,
        port: 8080,
        pathname: '/logo.svg',
        searchParams: new URLSearchParams(),
        hash: undefined,
      },
    })
  })

  for (const pathname of [
    '/assets/logo%20dark.svg',
    './logo%25.svg',
    '../logo%3F.svg',
    '@scope/pkg',
    'icons/logo:dark.svg',
  ]) {
    test(`preserves the path of ${pathname}`, () => {
      expect(parseBuiltAssetSpecifier(pathname)).toStrictEqual({
        type: 'url',
        value: {
          pathname,
          searchParams: new URLSearchParams(),
          hash: undefined,
        },
      })
    })
  }

  test('parses a bare relative path with a query and fragment', () => {
    expect(parseBuiltAssetSpecifier('icons/logo.svg?raw#icon')).toStrictEqual({
      type: 'url',
      value: {
        pathname: 'icons/logo.svg',
        searchParams: new URLSearchParams('raw'),
        hash: '#icon',
      },
    })
  })

  const suffixes: [string, string[][], string?][] = [
    ['', [], undefined],
    ['?q=dark+logo%23', [['q', 'dark logo#']], undefined],
    ['?q=dark#logo', [['q', 'dark']], '#logo'],
    ['#logo?variant=dark', [], '#logo?variant=dark'],
  ]
  for (const [specifier, params, hash] of suffixes) {
    test(`parses ${JSON.stringify(specifier)} without a pathname`, () => {
      expect(parseBuiltAssetSpecifier(specifier)).toStrictEqual({
        type: 'url',
        value: {
          pathname: '',
          searchParams: new URLSearchParams(params),
          hash,
        },
      })
    })
  }

  for (const specifier of [
    '1:logo.svg',
    'data:text/plain,logo',
    'https://[invalid]/logo.svg',
  ]) {
    test(`preserves ${specifier} as a raw specifier`, () => {
      expect(parseBuiltAssetSpecifier(specifier)).toStrictEqual({
        type: 'raw',
        value: specifier,
      })
    })
  }
})

describe('stringifyBuiltAssetSpecifier', () => {
  test('preserves a raw specifier verbatim', () => {
    const value = 'data:text/plain,logo?label=a%20b#icon'
    expect(stringifyBuiltAssetSpecifier({ type: 'raw', value })).toBe(value)
  })

  for (const protocol of ['https', 'https:']) {
    test(`stringifies an absolute URL with protocol ${protocol}`, () => {
      expect(
        stringifyBuiltAssetSpecifier({
          type: 'url',
          value: {
            protocol,
            hostname: 'cdn.example.com',
            username: 'user',
            password: 'p%40ss',
            port: 8443,
            pathname: 'assets/icon%23dark.svg',
            searchParams: new URLSearchParams([
              ['theme', 'dark blue'],
              ['theme', 'light'],
            ]),
            hash: '#icon%20dark',
          },
        }),
      ).toBe(
        'https://user:p%40ss@cdn.example.com:8443/assets/icon%23dark.svg?theme=dark+blue&theme=light#icon%20dark',
      )
    })
  }

  test('stringifies a scheme-relative URL with an IPv6 hostname and port zero', () => {
    expect(
      stringifyBuiltAssetSpecifier({
        type: 'url',
        value: { hostname: '[2001:db8::1]', port: 0, pathname: '/logo.svg' },
      }),
    ).toBe('//[2001:db8::1]:0/logo.svg')
  })

  test('stringifies an authority without a pathname', () => {
    expect(
      stringifyBuiltAssetSpecifier({
        type: 'url',
        value: { protocol: 'https:', hostname: 'cdn.example.com' },
      }),
    ).toBe('https://cdn.example.com')
  })

  for (const pathname of [
    '/logo.svg',
    './logo.svg',
    '../logo.svg',
    'icons/logo.svg',
  ]) {
    test(`preserves pathname ${pathname} and omits an empty query`, () => {
      expect(
        stringifyBuiltAssetSpecifier({
          type: 'url',
          value: { pathname, searchParams: new URLSearchParams() },
        }),
      ).toBe(pathname)
    })
  }

  test('stringifies a query without a pathname', () => {
    expect(
      stringifyBuiltAssetSpecifier({
        type: 'url',
        value: { searchParams: new URLSearchParams({ q: 'logo#dark' }) },
      }),
    ).toBe('?q=logo%23dark')
  })

  for (const hash of ['icon%20dark', '#icon%20dark']) {
    test(`stringifies fragment ${hash} without a pathname`, () => {
      expect(
        stringifyBuiltAssetSpecifier({ type: 'url', value: { hash } }),
      ).toBe('#icon%20dark')
    })
  }
})
