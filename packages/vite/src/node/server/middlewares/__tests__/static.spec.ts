import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, onTestFinished, test } from 'vitest'
import { createServer } from '../..'
import type {
  ResolvedConfig,
  ResolvedEnvironmentOptions,
} from '../../../config'
import { normalizeAlias } from '../../../utils'
import {
  applyStaticAlias,
  isFileInTargetPath,
  isFileLoadingAllowed,
  looksLikeWindowsShortNamePath,
} from '../static'

describe('static file aliases', () => {
  const cases = {
    'prefix sibling': {
      pathname: '/images-extra/file.txt',
      find: '/images',
      replacement: '/root/aliased',
      expected: undefined,
    },
    'nested alias': {
      pathname: '/images/file.txt',
      find: '/images',
      replacement: '/root/aliased',
      expected: '/root/aliased/file.txt',
    },
    'exact alias': {
      pathname: '/file.txt',
      find: '/file.txt',
      replacement: '/root/aliased/file.txt',
      expected: '/root/aliased/file.txt',
    },
    'regex alias': {
      pathname: '/regex/file.txt',
      find: /^\/regex\//,
      replacement: '/root/aliased/',
      expected: '/root/aliased/file.txt',
    },
    'trailing slash find': {
      pathname: '/trailing/file.txt',
      find: '/trailing/',
      replacement: '/root/aliased',
      expected: undefined,
    },
    'normalized trailing slashes': {
      pathname: '/normalized/file.txt',
      find: '/normalized/',
      replacement: '/root/aliased/',
      expected: '/root/aliased/file.txt',
    },
    'replacement containing $$': {
      pathname: '/images/file.txt',
      find: '/images',
      replacement: '/root/$$assets',
      expected: '/root/$$assets/file.txt',
    },
    'replacement containing $&': {
      pathname: '/images/file.txt',
      find: '/images',
      replacement: '/root/$&',
      expected: '/root/$&/file.txt',
    },
    "replacement containing $'": {
      pathname: '/images/file.txt',
      find: '/images',
      replacement: "/root/$'",
      expected: "/root/$'/file.txt",
    },
    'regex alias capture group': {
      pathname: '/regex/file.txt',
      find: /^\/regex\/(.*)$/,
      replacement: '/root/aliased/$1',
      expected: '/root/aliased/file.txt',
    },
  }

  for (const [
    name,
    { pathname, find, replacement, expected },
  ] of Object.entries(cases)) {
    test(name, () => {
      expect(
        applyStaticAlias(pathname, normalizeAlias([{ find, replacement }])),
      ).toBe(expected)
    })
  }

  test('uses the first matching alias', () => {
    const aliases = normalizeAlias([
      { find: '/other', replacement: '/root/other' },
      { find: '/images', replacement: '/root/first' },
      { find: '/images', replacement: '/root/second' },
    ])
    expect(applyStaticAlias('/images/file.txt', aliases)).toBe(
      '/root/first/file.txt',
    )
  })
})

describe('isFileInTargetPath', () => {
  const cases = {
    '/parent': {
      '/parent': true,
      '/parenta': false,
      '/parent/': true,
      '/parent/child': true,
      '/parent/child/child2': true,
    },
    '/parent/': {
      '/parent': false,
      '/parenta': false,
      '/parent/': true,
      '/parent/child': true,
      '/parent/child/child2': true,
    },
  }

  for (const [parent, children] of Object.entries(cases)) {
    for (const [child, expected] of Object.entries(children)) {
      test(`isFileInTargetPath("${parent}", "${child}")`, () => {
        expect(isFileInTargetPath(parent, child)).toBe(expected)
      })
    }
  }
})

describe('looksLikeWindowsShortNamePath', () => {
  const shortNamePaths = [
    // classic 8.3 short names
    'C:/PROGRA~1/x',
    'C:/PROGRA~1',
    'C:/LONGFI~1.TXT',
    'C:/MICROS~2/foo',
    // short-name-looking directory ancestor, not just the basename
    'C:/foo/DOCUME~1/bar.js',
  ]
  const legitimateTildePaths = [
    // real-world case from the reported issue: `~` not followed by a digit
    'C:/project/dist/0~rslib-runtime.js',
    // ancestor directory containing a tilde that isn't short-name shaped
    'C:/Users/foo~bar/project/index.js',
    // tilde-prefixed name with no short-name-style prefix/digit suffix
    'C:/Users/foo/~backup/index.js',
    // prefix longer than the 6 characters a short name can have
    'C:/project/confirmations~2/index.js',
    // no tilde at all
    'C:/Users/foo/project/index.js',
  ]

  for (const filePath of shortNamePaths) {
    test(`looksLikeWindowsShortNamePath("${filePath}") is true`, () => {
      expect(looksLikeWindowsShortNamePath(filePath)).toBe(true)
    })
  }
  for (const filePath of legitimateTildePaths) {
    test(`looksLikeWindowsShortNamePath("${filePath}") is false`, () => {
      expect(looksLikeWindowsShortNamePath(filePath)).toBe(false)
    })
  }
})

describe('isFileLoadingAllowed', () => {
  test('treats query syntax as part of the file path', () => {
    const safeFilePath = '/foo/bar'
    const environmentConfig = {
      server: { fs: { strict: true, allow: [] } },
      fsDenyGlob: () => false,
      safeModulePaths: new Set([safeFilePath]),
    } as ResolvedConfig & ResolvedEnvironmentOptions

    expect(isFileLoadingAllowed(environmentConfig, safeFilePath)).toBe(true)
    expect(isFileLoadingAllowed(environmentConfig, `${safeFilePath}?baz`)).toBe(
      false,
    )
  })
})

describe('servePublicMiddleware', () => {
  test('matches the case of a file when the public directory contains a symlink', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vite-public-'))
    fs.mkdirSync(path.join(root, 'linked'))
    fs.writeFileSync(path.join(root, 'linked/file.txt'), 'linked')
    fs.mkdirSync(path.join(root, 'public'))
    fs.writeFileSync(path.join(root, 'public/file.txt'), 'public')
    // a junction needs no extra permission on Windows
    fs.symlinkSync(
      path.join(root, 'linked'),
      path.join(root, 'public/link'),
      'junction',
    )

    const vite = await createServer({
      configFile: false,
      root,
      appType: 'custom',
      logLevel: 'silent',
      server: { middlewareMode: true, ws: false, watch: null },
    })
    const server = http.createServer(vite.middlewares)
    onTestFinished(async () => {
      server.close()
      server.closeAllConnections()
      await vite.close()
      fs.rmSync(root, { recursive: true, force: true })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const get = (pathname: string) =>
      fetch(`http://127.0.0.1:${port}${pathname}`)

    expect(await (await get('/file.txt')).text()).toBe('public')
    expect(await (await get('/link/file.txt')).text()).toBe('linked')
    expect((await get('/FILE.txt')).status).toBe(404)
    expect((await get('/LINK/file.txt')).status).toBe(404)
  })
})
