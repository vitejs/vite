import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from 'vitest'
import { promiseWithResolvers } from '../../../shared/utils'
import {
  initEsModuleLexer,
  parseWithEsModuleLexer,
} from '../../es-module-lexer'
import {
  findPreloadMarker,
  getChunkImportMapKeySignatures,
  getPreloadCode,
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

describe('preload helper', () => {
  class FakeLink {
    rel = ''
    as = ''
    crossOrigin = ''
    href = ''
    isConnected = false
    nonce: string | null = null
    onReplace: ((replacement: FakeLink) => void) | null = null
    private listeners = new Map<string, Set<(e: { type: string }) => void>>()

    get relList(): { supports: (rel: string) => boolean } {
      return { supports: () => false }
    }

    setAttribute(name: string, value: string): void {
      if (name === 'nonce') this.nonce = value
    }

    addEventListener(type: string, fn: (e: { type: string }) => void): void {
      let listeners = this.listeners.get(type)
      if (!listeners) {
        listeners = new Set()
        this.listeners.set(type, listeners)
      }
      listeners.add(fn)
    }

    removeEventListener(type: string, fn: (e: { type: string }) => void): void {
      this.listeners.get(type)?.delete(fn)
    }

    replaceWith(...nodes: FakeLink[]): void {
      // a failed CSS link is swapped for the retry link; the replacement
      // joins the document just like an appended link
      const replacement = nodes[0]
      if (replacement) this.onReplace?.(replacement)
    }

    fire(type: string): void {
      for (const fn of this.listeners.get(type) ?? []) {
        fn({ type })
      }
    }
  }

  let urlConstructions = 0
  const RealURL = URL
  class CountingURL extends URL {
    constructor(input: string, base?: string) {
      super(input, base)
      urlConstructions++
    }
  }

  beforeEach(() => {
    urlConstructions = 0
    globalThis.URL = CountingURL as typeof URL
  })

  afterEach(() => {
    globalThis.URL = RealURL
  })

  function createHarness(options: {
    nonce?: string
    preloaded?: { href: string; rel: string }[]
    relativeBase?: boolean
  }) {
    const appended: FakeLink[] = []
    let queryCount = 0
    const meta = options.nonce
      ? {
          nonce: options.nonce,
          getAttribute: () => options.nonce ?? null,
        }
      : null
    const documentStub = {
      querySelector: () => {
        queryCount++
        return meta
      },
      createElement: () => {
        const link = new FakeLink()
        link.onReplace = (replacement) => {
          link.isConnected = false
          replacement.isConnected = true
          appended.push(replacement)
        }
        return link
      },
      getElementsByTagName: () =>
        (options.preloaded ?? []).map((link) => ({ ...link })),
      head: {
        appendChild: (link: FakeLink) => {
          link.isConnected = true
          appended.push(link)
        },
      },
    }
    const windowStub = {
      dispatchEvent: () => true,
    }

    const environment = {
      config: {
        build: { modulePreload: { polyfill: false } },
        base: '/',
      },
    }
    const code = getPreloadCode(
      environment as unknown as Parameters<typeof getPreloadCode>[0],
      false,
      options.relativeBase ?? false,
    )
      .replace('export const __vitePreload =', 'const __vitePreload =')
      .replaceAll('__VITE_IS_MODERN__', 'true')
      // vitest rewrites `import.meta` to `__vite_ssr_import_meta__` when it
      // transforms this module; cover both spellings so the helper can run
      // outside a real module. `import.meta.resolve` stays undefined so the
      // helper falls back to `new URL(specifier, import.meta.url)`.
      .replaceAll('__vite_ssr_import_meta__.resolve', 'undefined')
      .replaceAll('__vite_ssr_import_meta__.url', "'http://localhost/'")
      .replaceAll('import.meta.resolve', 'undefined')
      .replaceAll('import.meta.url', "'http://localhost/'")
    const factory = new Function(
      'document',
      'window',
      `${code}\nreturn __vitePreload`,
    )
    const preload = factory(documentStub, windowStub) as (
      baseModule: () => Promise<unknown>,
      deps?: string[],
      importerUrl?: string,
    ) => Promise<unknown>

    return {
      preload,
      appended,
      get queryCount() {
        return queryCount
      },
      get urlConstructions() {
        return urlConstructions
      },
      resetUrlConstructions() {
        urlConstructions = 0
      },
    }
  }

  const baseModule = () => Promise.resolve('module')

  test('does not repeat the nonce lookup or dep resolution once every dep is settled', async () => {
    const harness = createHarness({ nonce: 'abc' })

    await harness.preload(baseModule, ['assets/lazy.js'])
    expect(harness.appended).toHaveLength(1)
    expect(harness.appended[0].nonce).toBe('abc')
    expect(harness.queryCount).toBe(1)
    expect(harness.urlConstructions).toBeGreaterThan(0)

    harness.resetUrlConstructions()
    await harness.preload(baseModule, ['assets/lazy.js'])
    expect(harness.appended).toHaveLength(1)
    expect(harness.queryCount).toBe(1)
    expect(harness.urlConstructions).toBe(0)
  })

  test('reads the nonce lazily and caches the result, including when there is none', async () => {
    const harness = createHarness({})

    await harness.preload(baseModule, ['assets/a.js', 'assets/b.js'])
    expect(harness.appended).toHaveLength(2)
    expect(harness.queryCount).toBe(1)
    expect(harness.appended[0].nonce).toBeNull()
    expect(harness.appended[1].nonce).toBeNull()

    await harness.preload(baseModule, ['assets/c.js'])
    expect(harness.appended).toHaveLength(3)
    expect(harness.queryCount).toBe(1)
  })

  test('creates no link and never queries the nonce meta for deps already preloaded by SSR markup', async () => {
    const harness = createHarness({
      preloaded: [{ href: 'http://localhost/assets/lazy.js', rel: 'preload' }],
    })

    await harness.preload(baseModule, ['assets/lazy.js'])
    expect(harness.appended).toHaveLength(0)
    expect(harness.queryCount).toBe(0)
  })

  test('still waits for a pending preload and retries a failed CSS preload', async () => {
    const harness = createHarness({ nonce: 'abc' })

    const first = harness.preload(baseModule, ['assets/style.css'])
    expect(harness.appended).toHaveLength(1)
    const second = harness.preload(baseModule, ['assets/style.css'])
    expect(harness.appended).toHaveLength(1)
    harness.appended[0].fire('load')
    await expect(first).resolves.toBe('module')
    await expect(second).resolves.toBe('module')

    const third = harness.preload(baseModule, ['assets/other.css'])
    expect(harness.appended).toHaveLength(2)
    harness.appended[1].fire('error')
    await expect(third).rejects.toThrow(
      'Unable to preload CSS for http://localhost/assets/other.css',
    )

    const fourth = harness.preload(baseModule, ['assets/other.css'])
    expect(harness.appended).toHaveLength(3)
    harness.appended[2].fire('load')
    await expect(fourth).resolves.toBe('module')
  })

  test('caches resolved deps per importerUrl when a relative base is used', async () => {
    const harness = createHarness({ nonce: 'abc', relativeBase: true })

    await harness.preload(
      baseModule,
      ['lazy.js'],
      'http://localhost/chunks/a.js',
    )
    expect(harness.appended).toHaveLength(1)
    expect(harness.appended[0].href).toBe('http://localhost/chunks/lazy.js')
    expect(harness.urlConstructions).toBeGreaterThan(0)

    await harness.preload(
      baseModule,
      ['lazy.js'],
      'http://localhost/other/b.js',
    )
    expect(harness.appended).toHaveLength(2)
    expect(harness.appended[1].href).toBe('http://localhost/other/lazy.js')

    harness.resetUrlConstructions()
    await harness.preload(
      baseModule,
      ['lazy.js'],
      'http://localhost/chunks/a.js',
    )
    expect(harness.appended).toHaveLength(2)
    expect(harness.urlConstructions).toBe(0)
  })
})
