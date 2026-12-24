import { beforeAll, describe, expect, test } from 'vitest'
import { promiseWithResolvers } from '../../../shared/utils'
import {
  initEsModuleLexer,
  parseWithEsModuleLexer,
} from '../../es-module-lexer'
import {
  findPreloadMarker,
  getChunkImportMapKeySignatures,
  isCssPreloadUrl,
  matchImportsToPreloadMarkers,
  preloadMarker,
  preloadOnce,
} from '../../plugins/importAnalysisBuild'

beforeAll(async () => {
  await initEsModuleLexer()
})

test('chunk import map key signatures follow rendered chunk order', () => {
  const unhashed = {
    facadeModuleId: null,
    fileName: 'plain.js',
    moduleIds: ['/plain.js'],
    name: 'shared',
  }
  const chunkA = {
    facadeModuleId: null,
    fileName: 'assets/shared-!~{001}~.js',
    moduleIds: ['/a.js', '/z.js'],
    name: 'shared',
  }
  const chunkB = {
    facadeModuleId: null,
    fileName: 'assets/shared-!~{002}~.js',
    moduleIds: ['/b.js'],
    name: 'shared',
  }
  const facade = {
    facadeModuleId: '/entry.js',
    fileName: 'assets/entry-!~{003}~.js',
    moduleIds: ['/entry.js'],
    name: 'entry',
  }

  expect(
    Object.fromEntries(
      getChunkImportMapKeySignatures(
        {
          [unhashed.fileName]: unhashed,
          [chunkA.fileName]: chunkA,
          [chunkB.fileName]: chunkB,
          [facade.fileName]: facade,
        },
        '/',
      ),
    ),
  ).toStrictEqual({
    [unhashed.fileName]: JSON.stringify(['file', unhashed.fileName]),
    [chunkA.fileName]: JSON.stringify(['name', 'shared']),
    [chunkB.fileName]: JSON.stringify(['module', true, 'b.js']),
    [facade.fileName]: JSON.stringify(['facade', true, 'entry.js']),
  })

  expect(
    Object.fromEntries(
      getChunkImportMapKeySignatures(
        {
          [chunkB.fileName]: chunkB,
          [chunkA.fileName]: chunkA,
        },
        '/',
      ),
    ),
  ).toStrictEqual({
    [chunkB.fileName]: JSON.stringify(['name', 'shared']),
    [chunkA.fileName]: JSON.stringify(['module', true, 'a.js']),
  })
})

for (const { name, moduleIds, signature } of [
  {
    name: 'no module IDs',
    moduleIds: [],
    signature: ['file', 'assets/shared-!~{002}~.js'],
  },
  {
    name: 'an empty module ID',
    moduleIds: ['/a.js', ''],
    signature: ['module', false, ''],
  },
]) {
  test(`chunk import map key signatures handle duplicate names with ${name}`, () => {
    const first = {
      facadeModuleId: null,
      fileName: 'assets/shared-!~{001}~.js',
      moduleIds: ['/first.js'],
      name: 'shared',
    }
    const duplicate = {
      ...first,
      fileName: 'assets/shared-!~{002}~.js',
      moduleIds,
    }
    const signatures = getChunkImportMapKeySignatures(
      {
        [first.fileName]: first,
        [duplicate.fileName]: duplicate,
      },
      '/',
    )
    expect(signatures.size).toBe(2)
    expect(signatures.get(duplicate.fileName)).toBe(JSON.stringify(signature))
  })
}

test('chunk import map key signatures do not depend on the build folder', () => {
  const chunksIn = (root: string) => ({
    'assets/entry-!~{001}~.js': {
      facadeModuleId: `${root}/src/entry.js`,
      fileName: 'assets/entry-!~{001}~.js',
      moduleIds: [`${root}/src/entry.js`],
      name: 'entry',
    },
    'assets/shared-!~{002}~.js': {
      facadeModuleId: null,
      fileName: 'assets/shared-!~{002}~.js',
      moduleIds: [`${root}/src/a.js`],
      name: 'shared',
    },
    'assets/shared-!~{003}~.js': {
      facadeModuleId: null,
      fileName: 'assets/shared-!~{003}~.js',
      moduleIds: [`${root}/src/b.js`],
      name: 'shared',
    },
  })

  expect(
    getChunkImportMapKeySignatures(chunksIn('/project'), '/project'),
  ).toStrictEqual(
    getChunkImportMapKeySignatures(
      chunksIn('/a/much/longer/project'),
      '/a/much/longer/project',
    ),
  )
})

test('chunk import map key signatures keep file and non-file module IDs apart', () => {
  const chunk = (id: string) => ({
    facadeModuleId: id,
    fileName: 'assets/lazy-!~{001}~.js',
    moduleIds: [id],
    name: 'lazy',
  })
  const signatureOf = (id: string) =>
    getChunkImportMapKeySignatures(
      { 'assets/lazy-!~{001}~.js': chunk(id) },
      '/project',
    ).get('assets/lazy-!~{001}~.js')

  expect(signatureOf('/project/lazy.js')).not.toBe(signatureOf('lazy.js'))
})

// the start position of every `__VITE_PRELOAD__` marker, in source order
function markerPositions(code: string): number[] {
  const positions: number[] = []
  for (
    let pos = code.indexOf(preloadMarker);
    pos !== -1;
    pos = code.indexOf(preloadMarker, pos + preloadMarker.length)
  ) {
    positions.push(pos)
  }
  return positions
}

// pair dynamic imports with markers the way the plugin does (see `generateBundle`)
function match(code: string) {
  const imports = parseWithEsModuleLexer(code)[0].filter(
    (i) => i.type === 'dynamic',
  )
  return matchImportsToPreloadMarkers(code, imports)
}

for (const quote of ['"', '`']) {
  test(`findPreloadMarker matches the string argument of a marker (quote: ${quote})`, () => {
    const marker = `${preloadMarker}(${quote}assets/it's.js,assets/b.js${quote})`
    expect(findPreloadMarker(`a();\n${marker};`)?.[0]).toBe(marker)
  })
}

describe('matchImportsToPreloadMarkers', () => {
  test('returns an empty array when there are no imports', () => {
    expect(matchImportsToPreloadMarkers('const a = 1', [])).toStrictEqual([])
  })

  test('pairs a single dynamic import with its marker', () => {
    const code = `__vitePreload(() => import('a'), ${preloadMarker})`
    const [marker] = markerPositions(code)
    expect(match(code)).toStrictEqual([marker])
  })

  test('gives sibling imports their own markers (Rollup-era interleaved shape)', () => {
    // markers stay interleaved: import a < Ma < import b < Mb
    const code =
      `__vitePreload(() => import('a'), ${preloadMarker})` +
      `.then(() => __vitePreload(() => import('b'), ${preloadMarker}))`
    const [markerA, markerB] = markerPositions(code)
    expect(match(code)).toStrictEqual([markerA, markerB])
  })

  test('gives a nested `import().then(() => import())` each its own marker (#22700)', () => {
    // Rolldown wraps the whole `.then`, so the inner marker comes before the outer one:
    // the outer import must NOT be paired with the inner marker it textually precedes.
    const code =
      `__vitePreload(() => import('a').then(() => ` +
      `__vitePreload(() => import('b'), ${preloadMarker})), ${preloadMarker})`
    const [innerMarker, outerMarker] = markerPositions(code)
    // source order: [0] = import('a') (outer), [1] = import('b') (inner)
    expect(match(code)).toStrictEqual([outerMarker, innerMarker])
  })

  test('#3051: a lone import whose marker precedes it still pairs with that marker', () => {
    const code = `const x = ${preloadMarker};import('a')`
    const [marker] = markerPositions(code)
    expect(match(code)).toStrictEqual([marker])
  })
})

describe('isCssPreloadUrl', () => {
  test('detects css assets with query strings or hashes', () => {
    const cases: ReadonlyArray<[string, boolean]> = [
      ['https://example.com/assets/lazy.css', true],
      ['https://example.com/assets/lazy.css?dpl=123', true],
      ['https://example.com/assets/lazy.css#hash', true],
      ['https://example.com/assets/lazy.js?file=.css', false],
    ]
    for (const [input, expected] of cases) {
      const inputUrl = new URL(input)
      expect(isCssPreloadUrl(inputUrl)).toBe(expected)
    }
  })
})

describe('preloadOnce', () => {
  test('shares an in-flight preload and does not preload again after it settles', async () => {
    const seen = {}
    const { promise, resolve } = promiseWithResolvers<void>()
    let preloadCount = 0
    const preload = () => {
      preloadCount++
      return promise
    }

    const first = preloadOnce(seen, 'style.css', preload)
    const second = preloadOnce(seen, 'style.css', preload)

    expect(second).toBe(first)
    expect(preloadCount).toBe(1)

    resolve()
    await expect(first).resolves.toBeUndefined()
    expect(preloadOnce(seen, 'style.css', preload)).toBeUndefined()
    expect(preloadCount).toBe(1)
  })

  test('shares a preload rejection with every waiter and retries later', async () => {
    const seen = {}
    const { promise, reject } = promiseWithResolvers<void>()
    const error = new Error('failed to preload')
    let preloadCount = 0
    const preload = () => {
      preloadCount++
      return preloadCount === 1 ? promise : Promise.resolve()
    }

    const first = preloadOnce(seen, 'style.css', preload)
    const second = preloadOnce(seen, 'style.css', preload)
    reject(error)

    expect(await Promise.allSettled([first, second])).toStrictEqual([
      { status: 'rejected', reason: error },
      { status: 'rejected', reason: error },
    ])
    expect(preloadCount).toBe(1)

    await expect(
      preloadOnce(seen, 'style.css', preload),
    ).resolves.toBeUndefined()
    expect(preloadCount).toBe(2)
  })
})

describe('preload helper fast path', () => {
  test('lazily caches missing csp-nonce and skips re-preloading settled deps', async () => {
    const fs = await import('node:fs')
    const os = await import('node:os')
    const path = await import('node:path')
    const { build } = await import('../../build')

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vite-preload-24402-'))
    try {
      fs.writeFileSync(
        path.join(root, 'index.html'),
        '<script type="module" src="./main.js"></script>',
      )
      fs.writeFileSync(path.join(root, 'lazy.css'), '.x { color: red; }')
      fs.writeFileSync(
        path.join(root, 'lazy.js'),
        'import "./lazy.css"; export const value = 1;',
      )
      fs.writeFileSync(
        path.join(root, 'main.js'),
        'globalThis.loadLazy = () => import("./lazy.js");',
      )

      let preloadHelperCode = ''
      await build({
        root,
        logLevel: 'silent',
        base: '',
        build: {
          write: false,
          minify: false,
          modulePreload: { polyfill: false },
        },
        plugins: [
          {
            name: 'capture-preload-helper',
            transform(code, id) {
              if (id === '\0vite/preload-helper.js') {
                preloadHelperCode = code
              }
            },
          },
        ],
      })

      expect(preloadHelperCode).toContain('const resolvedDeps = {}')
      expect(preloadHelperCode).toContain('let cspNonce;')

      // Strip ESM export and inject a controlled __VITE_IS_MODERN__ + browser globals
      const executable = preloadHelperCode
        .replaceAll('__VITE_IS_MODERN__', 'true')
        .replace('export const __vitePreload =', 'return')

      let querySelectorCalls = 0
      let createElementCalls = 0
      let loadListeners: Array<(e: { type: string }) => void> = []

      const fakeDocument = {
        querySelector() {
          querySelectorCalls++
          return null
        },
        getElementsByTagName() {
          return []
        },
        createElement() {
          createElementCalls++
          return {
            rel: '',
            as: '',
            crossOrigin: '',
            href: '',
            setAttribute() {
              /* noop */
            },
            addEventListener(type: string, cb: (e: { type: string }) => void) {
              if (type === 'load') loadListeners.push(cb)
            },
            removeEventListener() {
              /* noop */
            },
          }
        },
        head: {
          appendChild() {
            /* noop */
          },
        },
      }
      const fakeWindow = {
        dispatchEvent() {
          /* noop */
        },
      }

      const fn = new Function(
        'document',
        'window',
        'URL',
        'Event',
        executable
          .replaceAll(
            'import.meta.url',
            '"https://example.com/assets/index.js"',
          )
          .replaceAll('import.meta.resolve', 'undefined')
          .replaceAll(
            '__vite_ssr_import_meta__',
            '({ url: "https://example.com/assets/index.js" })',
          ),
      )
      const preload = fn(
        fakeDocument,
        fakeWindow,
        URL,
        class FakeEvent {
          type: string
          defaultPrevented = false
          constructor(type: string) {
            this.type = type
          }
        },
      )

      let baseCalls = 0
      const base = () => {
        baseCalls++
        return Promise.resolve('ok')
      }

      // Reset module-init calls (e.g. detectScriptRel creating a probe <link>)
      querySelectorCalls = 0
      createElementCalls = 0

      // First call creates link and queries missing csp-nonce once
      const first = preload(
        base,
        ['assets/lazy.css'],
        'https://example.com/assets/index.js',
      )
      for (const cb of loadListeners) cb({ type: 'load' })
      loadListeners = []
      await expect(first).resolves.toBe('ok')
      expect(querySelectorCalls).toBe(1)
      expect(createElementCalls).toBe(1)
      expect(baseCalls).toBe(1)

      // Subsequent calls skip querySelector, link creation, and preload pass entirely
      await expect(
        preload(
          base,
          ['assets/lazy.css'],
          'https://example.com/assets/index.js',
        ),
      ).resolves.toBe('ok')
      await expect(
        preload(
          base,
          ['assets/lazy.css'],
          'https://example.com/assets/index.js',
        ),
      ).resolves.toBe('ok')
      expect(querySelectorCalls).toBe(1)
      expect(createElementCalls).toBe(1)
      expect(baseCalls).toBe(3)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})
