import fsp from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { OutputAsset, OutputChunk, RolldownOutput } from 'rolldown'
import { beforeAll, describe, expect, onTestFinished, test, vi } from 'vitest'
import { promiseWithResolvers } from '../../../shared/utils'
import { build } from '../../build'
import {
  initEsModuleLexer,
  parseWithEsModuleLexer,
} from '../../es-module-lexer'
import {
  createDynamicImportSerializer,
  detectSafariPreloadSerialization,
  hasAffectedSafariTarget,
  isCssPreloadUrl,
  matchImportsToPreloadMarkers,
  preloadMarker,
  preloadOnce,
} from '../../plugins/importAnalysisBuild'

beforeAll(async () => {
  await initEsModuleLexer()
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

// pair dynamic imports with markers the way the plugin does (see `renderBundle`)
function match(code: string) {
  const imports = parseWithEsModuleLexer(code)[0].filter(
    (i) => i.type === 'dynamic',
  )
  return matchImportsToPreloadMarkers(code, imports)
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

const markSymbol = Symbol.for('vite:preloadMark')
type TestMarkWindow = Record<
  symbol,
  | (((url: string) => void) & { s?: Set<string> })
  | Set<string>
  | null
  | undefined
>
function fireMark(win: TestMarkWindow, url: string) {
  const slot = win[markSymbol]
  if (typeof slot === 'function') {
    slot(url)
  } else if (slot instanceof Set) {
    slot.add(url)
  } else if (slot === undefined) {
    win[markSymbol] = new Set([url])
  }
}

describe('hasAffectedSafariTarget', () => {
  for (const target of [
    'baseline-widely-available',
    ['baseline-widely-available'],
    'safari16.4',
    'safari16.6',
    'safari16',
    'safari15',
    'ios16.4',
    'ios16.7',
    'ios16',
    'Safari16.6',
    'IOS16.7',
    'es6',
    'es2015',
    'es2020',
    'es2022',
    'es2023',
    ['chrome120', 'safari16.4'],
    ['safari17', 'ios16.7'],
    ['safari16.4', 'safari17'],
  ]) {
    test(`returns true for ${JSON.stringify(target)}`, () => {
      expect(hasAffectedSafariTarget(target)).toBe(true)
    })
  }

  for (const target of [
    false,
    'esnext',
    'es2024',
    'es2025',
    'es2026',
    'es2027',
    'safari17',
    'safari17.0',
    'safari17.4',
    'safari18',
    'ios17',
    'ios17.0',
    'ios17.4',
    'chrome120',
    'edge120',
    'firefox114',
    'node20',
    'deno1',
    ['safari17', 'ios17'],
    'safari16foo',
  ] as const) {
    test(`returns false for ${JSON.stringify(target)}`, () => {
      expect(
        hasAffectedSafariTarget(
          typeof target === 'boolean' || typeof target === 'string'
            ? target
            : [...target],
        ),
      ).toBe(false)
    })
  }
})

describe('detectSafariPreloadSerialization', () => {
  test('returns false when document is undefined', () => {
    expect(detectSafariPreloadSerialization()).toBe(false)
  })

  test('checks relList.supports("modulepreload")', () => {
    const createMockDocument = (supports?: (token: string) => boolean) => ({
      createElement: () => ({
        relList: supports ? { supports } : undefined,
      }),
    })

    vi.stubGlobal(
      'document',
      createMockDocument((token) => token === 'modulepreload'),
    )
    try {
      expect(detectSafariPreloadSerialization()).toBe(false)

      vi.stubGlobal(
        'document',
        createMockDocument(() => false),
      )
      expect(detectSafariPreloadSerialization()).toBe(true)

      vi.stubGlobal('document', createMockDocument(undefined))
      expect(detectSafariPreloadSerialization()).toBe(true)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('createDynamicImportSerializer', () => {
  test('passes through concurrently and disables mark buffering when disabled', async () => {
    const win: TestMarkWindow = {
      [markSymbol]: new Set(['https://example.com/preloaded.js']),
    }
    const serialize = createDynamicImportSerializer(false, false, win)
    const started: string[] = []
    const r1 = promiseWithResolvers<string>()
    const r2 = promiseWithResolvers<string>()

    const p1 = serialize(() => {
      started.push('r1')
      return r1.promise
    }, ['https://example.com/r1.js'])
    const p2 = serialize(() => {
      started.push('r2')
      return r2.promise
    }, ['https://example.com/r2.js'])

    expect(started).toStrictEqual(['r1', 'r2'])
    expect(win[markSymbol]).toBeNull()

    // Subsequent chunk marks remain no-ops instead of allocating a new Set.
    fireMark(win, 'https://example.com/r1.js')
    expect(win[markSymbol]).toBeNull()

    r1.resolve('one')
    r2.resolve('two')
    expect(await Promise.all([p1, p2])).toStrictEqual(['one', 'two'])
  })

  test('reuses marks recorded before serializer initialization (no deadlock on static+dynamic mixed imports)', async () => {
    const win: TestMarkWindow = {}
    // Simulate a statically imported chunk evaluating before preload-helper runs.
    fireMark(win, 'https://example.com/shared.js?dpl=1')

    const serialize = createDynamicImportSerializer(true, false, win)
    const inner = promiseWithResolvers<string>()

    // Nested .then(() => import()) on an already-evaluated chunk must bypass the
    // lock immediately because ESM will not re-execute shared.js.
    const outerPromise = serialize(() => {
      return Promise.resolve('shared').then(async (label) => {
        const innerLabel = await serialize(
          () => inner.promise,
          ['https://example.com/inner.js'],
        )
        return `${label}->${innerLabel}`
      })
    }, ['https://example.com/shared.js'])

    await Promise.resolve()
    await Promise.resolve()
    fireMark(win, 'https://example.com/inner.js')
    inner.resolve('inner')

    await expect(outerPromise).resolves.toBe('shared->inner')
  })

  test('matches query/hash-suffixed mark URLs and does not release subsequent import from TLA sibling', async () => {
    const win: TestMarkWindow = {}
    const serialize = createDynamicImportSerializer(true, false, win)
    const started: string[] = []
    const r1 = promiseWithResolvers<string>()
    const r2 = promiseWithResolvers<string>()
    const r3 = promiseWithResolvers<string>()

    const p1 = serialize(() => {
      started.push('r1')
      return r1.promise
    }, [
      'https://example.com/r1.js',
      'https://example.com/tla-dep.js',
      'https://example.com/sibling.js',
    ])
    const p2 = serialize(() => {
      started.push('r2')
      return r2.promise
    }, ['https://example.com/r2.js', 'https://example.com/x.js'])
    const p3 = serialize(() => {
      started.push('r3')
      return r3.promise
    }, ['https://example.com/r3.js'])

    await Promise.resolve()
    await Promise.resolve()
    expect(started).toStrictEqual(['r1'])

    // tla-dep.js starts evaluating with a deployment query suffix: releases r1 and marks r1's graph linked.
    fireMark(win, 'https://example.com/tla-dep.js?dpl=test')
    await Promise.resolve()
    await Promise.resolve()
    expect(started).toStrictEqual(['r1', 'r2'])

    // Later, r1's sibling resumes after TLA while r2 is still fetching: must NOT release r2 early.
    fireMark(win, 'https://example.com/sibling.js?dpl=test')
    await Promise.resolve()
    await Promise.resolve()
    expect(started).toStrictEqual(['r1', 'r2'])

    // Once r2's own dep starts evaluating (even with #fragment), r3 starts.
    fireMark(win, 'https://example.com/x.js#frag')
    await Promise.resolve()
    await Promise.resolve()
    expect(started).toStrictEqual(['r1', 'r2', 'r3'])

    r1.resolve('1')
    r2.resolve('2')
    r3.resolve('3')
    expect(await Promise.all([p1, p2, p3])).toStrictEqual(['1', '2', '3'])
  })

  test('later-initialized serializer inherits marks from earlier serializers on the same window', async () => {
    const win: TestMarkWindow = {}
    const s1 = createDynamicImportSerializer(true, false, win)
    const p1 = s1(() => {
      fireMark(win, 'https://example.com/a.js')
      return Promise.resolve('a')
    }, ['https://example.com/a.js'])
    await expect(p1).resolves.toBe('a')

    // s2 initializes after a.js already evaluated.
    const s2 = createDynamicImportSerializer(true, false, win)
    const inner = promiseWithResolvers<string>()
    const nested = s2(
      () =>
        Promise.resolve().then(() =>
          s2(() => inner.promise, ['https://example.com/b.js']),
        ),
      ['https://example.com/a.js'],
    )
    await Promise.resolve()
    await Promise.resolve()
    fireMark(win, 'https://example.com/b.js')
    inner.resolve('b')
    await expect(nested).resolves.toBe('b')
  })

  test('serializes concurrent imports until the first graph enters evaluation', async () => {
    const win: TestMarkWindow = {}
    const serialize = createDynamicImportSerializer(true, false, win)
    const started: string[] = []
    const r1 = promiseWithResolvers<string>()
    const r2 = promiseWithResolvers<string>()

    const p1 = serialize(() => {
      started.push('r1')
      return r1.promise
    }, ['https://example.com/r1.js', 'https://example.com/a.js'])
    const p2 = serialize(() => {
      started.push('r2')
      return r2.promise
    }, ['https://example.com/r2.js', 'https://example.com/a.js'])

    await Promise.resolve()
    await Promise.resolve()
    expect(started).toStrictEqual(['r1'])

    // Static dep starts evaluating: r1's graph is already satisfied & linked.
    fireMark(win, 'https://example.com/a.js')
    await Promise.resolve()
    await Promise.resolve()
    expect(started).toStrictEqual(['r1', 'r2'])

    r1.resolve('one')
    r2.resolve('two')
    expect(await Promise.all([p1, p2])).toStrictEqual(['one', 'two'])
  })

  test('does not deadlock on nested .then(() => import()) or top-level await import()', async () => {
    const win: TestMarkWindow = {}
    const serialize = createDynamicImportSerializer(true, false, win)
    const inner = promiseWithResolvers<string>()

    const outerPromise = serialize(() => {
      const outerLoad = Promise.resolve().then(() => {
        fireMark(win, 'https://example.com/outer.js')
        return 'outer'
      })
      return outerLoad.then(async (label) => {
        const innerLabel = await serialize(
          () => inner.promise,
          ['https://example.com/inner.js'],
        )
        return `${label}->${innerLabel}`
      })
    }, ['https://example.com/outer.js'])

    // Simulate inner evaluating and settling after outer releases the lock.
    await new Promise((r) => setTimeout(r, 10))
    fireMark(win, 'https://example.com/inner.js')
    inner.resolve('inner')

    await expect(outerPromise).resolves.toBe('outer->inner')
  })

  test('does not deadlock on cross-module TLA barrier or duplicate in-flight import', async () => {
    const win: TestMarkWindow = {}
    const serialize = createDynamicImportSerializer(true, false, win)
    const bReady = promiseWithResolvers<void>()
    let aRuns = 0

    const aPromise = serialize(async () => {
      aRuns++
      fireMark(win, 'https://example.com/a.js')
      await bReady.promise
      return 'a'
    }, ['https://example.com/a.js'])

    // Duplicate import of `a` while `a` is suspended on TLA must not block `b`.
    const aDuplicate = serialize(async () => {
      aRuns++
      await bReady.promise
      return 'a-dup'
    }, ['https://example.com/a.js'])

    const bPromise = serialize(async () => {
      fireMark(win, 'https://example.com/b.js')
      bReady.resolve()
      return 'b'
    }, ['https://example.com/b.js'])

    expect(await Promise.all([aPromise, aDuplicate, bPromise])).toStrictEqual([
      'a',
      'a-dup',
      'b',
    ])
    expect(aRuns).toBe(2)
  })

  test('does not skip lock for a shared pre-linked dep or release r2 early from it', async () => {
    const win: TestMarkWindow = {}
    const serialize = createDynamicImportSerializer(true, false, win)
    const started: string[] = []
    const r1 = promiseWithResolvers<string>()
    const r2 = promiseWithResolvers<string>()
    const r3 = promiseWithResolvers<string>()

    // `shared.js` was already evaluated before r1.
    fireMark(win, 'https://example.com/shared.js')

    const p1 = serialize(() => {
      started.push('r1')
      return r1.promise
    }, ['https://example.com/r1.js', 'https://example.com/shared.js'])
    const p2 = serialize(() => {
      started.push('r2')
      return r2.promise
    }, ['https://example.com/r2.js', 'https://example.com/shared.js'])
    const p3 = serialize(() => {
      started.push('r3')
      return r3.promise
    }, ['https://example.com/r3.js'])

    await Promise.resolve()
    await Promise.resolve()
    expect(started).toStrictEqual(['r1'])

    fireMark(win, 'https://example.com/r1.js')
    await Promise.resolve()
    await Promise.resolve()
    expect(started).toStrictEqual(['r1', 'r2'])

    // `shared.js` firing again must NOT release r2 before r2 itself starts.
    fireMark(win, 'https://example.com/shared.js')
    await Promise.resolve()
    await Promise.resolve()
    expect(started).toStrictEqual(['r1', 'r2'])

    fireMark(win, 'https://example.com/r2.js')
    await Promise.resolve()
    await Promise.resolve()
    expect(started).toStrictEqual(['r1', 'r2', 'r3'])

    r1.resolve('1')
    r2.resolve('2')
    r3.resolve('3')
    expect(await Promise.all([p1, p2, p3])).toStrictEqual(['1', '2', '3'])
  })

  test('breaks deadlock when a shared static dep runs top-level await import()', async () => {
    const win: TestMarkWindow = {}
    const serialize = createDynamicImportSerializer(true, false, win, 20)
    const sharedDone = promiseWithResolvers<string>()
    const eDone = promiseWithResolvers<string>()

    // r1 and r2 both statically import shared.js.
    // shared.js marks itself, releasing r1, then runs top-level await import('./e.js').
    // r2 acquires the lock before e.js queues, and cannot mark itself until shared.js finishes.
    const r1Promise = serialize(async () => {
      fireMark(win, 'https://example.com/shared.js')
      // Simulate rawVitePreload's microtask before shared.js enters serialize for e.js.
      await Promise.resolve()
      const eVal = await serialize(() => {
        fireMark(win, 'https://example.com/e.js')
        eDone.resolve('e')
        return eDone.promise
      }, ['https://example.com/e.js'])
      sharedDone.resolve(eVal as string)
      fireMark(win, 'https://example.com/r1.js')
      return `r1:${eVal}`
    }, ['https://example.com/r1.js', 'https://example.com/shared.js'])

    const r2Promise = serialize(async () => {
      // r2 cannot evaluate its body (or mark itself) until shared.js finishes TLA.
      const sharedVal = await sharedDone.promise
      fireMark(win, 'https://example.com/r2.js')
      return `r2:${sharedVal}`
    }, ['https://example.com/r2.js', 'https://example.com/shared.js'])

    expect(await Promise.all([r1Promise, r2Promise])).toStrictEqual([
      'r1:e',
      'r2:e',
    ])
  })

  test('does not time out slow normal fetches or settled shared-dep fetches when no deadlock is possible', async () => {
    const win: TestMarkWindow = {}
    const serialize = createDynamicImportSerializer(true, false, win, 20)
    const started: string[] = []
    const r1 = promiseWithResolvers<string>()
    const r2 = promiseWithResolvers<string>()
    const r3 = promiseWithResolvers<string>()

    const p1 = serialize(() => {
      started.push('r1')
      return r1.promise
    }, ['https://example.com/r1.js', 'https://example.com/shared.js'])
    const p2 = serialize(() => {
      started.push('r2')
      return r2.promise
    }, ['https://example.com/r2.js', 'https://example.com/shared.js'])
    const p3 = serialize(() => {
      started.push('r3')
      return r3.promise
    }, ['https://example.com/r3.js'])

    // Fresh diamond fetch exceeds lockTimeout (20ms) without overlapping r2.
    await new Promise((r) => setTimeout(r, 60))
    expect(started).toStrictEqual(['r1'])

    // r1 evaluates and settles (normal non-TLA shared.js).
    fireMark(win, 'https://example.com/shared.js')
    fireMark(win, 'https://example.com/r1.js')
    r1.resolve('1')
    await p1

    // Now r2 is active with shared.js already linked and settled; r2 taking
    // longer than lockTimeout must NOT arm the watchdog or release r3 early.
    await new Promise((r) => setTimeout(r, 60))
    expect(started).toStrictEqual(['r1', 'r2'])

    fireMark(win, 'https://example.com/r2.js')
    r2.resolve('2')
    r3.resolve('3')
    expect(await Promise.all([p2, p3])).toStrictEqual(['2', '3'])
    expect(started).toStrictEqual(['r1', 'r2', 'r3'])
  })

  test('breaks deadlock and learns linked URL when a redirected module runs top-level await import()', async () => {
    const win: TestMarkWindow = {}
    const serialize = createDynamicImportSerializer(true, false, win, 20)
    const inner1 = promiseWithResolvers<string>()

    // Module loads from a redirected URL whose mark does not match jsDeps,
    // then executes top-level await import('./inner1.js'): unmatched mark arms
    // the watchdog so inner1 runs, and fulfillment records a.js as linked.
    const first = serialize(async () => {
      fireMark(win, 'https://cdn.example.com/redirected/a.js')
      const val = await serialize(() => {
        fireMark(win, 'https://example.com/inner1.js')
        inner1.resolve('inner1')
        return inner1.promise
      }, ['https://example.com/inner1.js'])
      return `a->${val}`
    }, ['https://example.com/a.js'])
    await expect(first).resolves.toBe('a->inner1')

    // Subsequent call immediately bypasses the lock because fulfillment marked a.js linked.
    const started: string[] = []
    const second = serialize(
      () =>
        Promise.resolve().then(() =>
          serialize(() => {
            started.push('inner2')
            fireMark(win, 'https://example.com/inner2.js')
            return Promise.resolve('inner2')
          }, ['https://example.com/inner2.js']),
        ),
      ['https://example.com/a.js'],
    )
    await expect(second).resolves.toBe('inner2')
    expect(started).toStrictEqual(['inner2'])
  })

  test('releases without falsely marking root linked when an unlisted static dep starts (chunkImportMap + modulePreload: false)', async () => {
    const win: TestMarkWindow = {}
    const serialize = createDynamicImportSerializer(true, true, win)
    const inner = promiseWithResolvers<string>()

    const rootPromise = serialize(async () => {
      // Static dep not listed in `urls` runs top-level `await import('./inner.js')`.
      fireMark(win, 'https://example.com/unlisted-dep.js')
      const innerVal = await serialize(
        () => inner.promise,
        ['https://example.com/inner.js'],
      )
      fireMark(win, 'https://example.com/root.js')
      return `root->${innerVal}`
    }, ['https://example.com/root.js'])

    await new Promise((r) => setTimeout(r, 10))
    fireMark(win, 'https://example.com/inner.js')
    inner.resolve('ok')

    await expect(rootPromise).resolves.toBe('root->ok')
  })

  test('releases the lock and continues queue on rejection and synchronous throw without marking failed URL linked', async () => {
    const win: TestMarkWindow = {}
    const serialize = createDynamicImportSerializer(true, false, win)
    const err1 = new Error('network failed')
    const err2 = new Error('sync boom')

    const p1 = serialize(
      () => Promise.reject(err1),
      ['https://example.com/fail1.js'],
    )
    const p2 = serialize(() => {
      throw err2
    }, ['https://example.com/fail2.js'])
    const p3 = serialize(
      () => Promise.resolve('ok'),
      ['https://example.com/ok.js'],
    )

    expect(await Promise.allSettled([p1, p2, p3])).toStrictEqual([
      { status: 'rejected', reason: err1 },
      { status: 'rejected', reason: err2 },
      { status: 'fulfilled', value: 'ok' },
    ])

    // Retrying fail1.js must still serialize (not skipped as linked).
    const started: string[] = []
    const retry = promiseWithResolvers<string>()
    const r1 = serialize(() => {
      started.push('retry-fail1')
      return retry.promise
    }, ['https://example.com/fail1.js'])
    const r2 = serialize(() => {
      started.push('after-retry')
      return Promise.resolve('after')
    }, ['https://example.com/after.js'])
    await Promise.resolve()
    await Promise.resolve()
    expect(started).toStrictEqual(['retry-fail1'])
    fireMark(win, 'https://example.com/fail1.js')
    retry.resolve('recovered')
    expect(await Promise.all([r1, r2])).toStrictEqual(['recovered', 'after'])
  })

  test('serializes a single-dependency leaf import behind an active graph that statically imports it', async () => {
    const win: TestMarkWindow = {}
    const serialize = createDynamicImportSerializer(true, false, win)
    const started: string[] = []
    const r1 = promiseWithResolvers<string>()
    const x = promiseWithResolvers<string>()
    const r2 = promiseWithResolvers<string>()

    // r1 statically imports b.js and leaf x.js (deps: [r1, b, x]).
    // Direct import('./x.js') has deps: [] and enters serializer without urls.
    const p1 = serialize(() => {
      started.push('r1')
      return r1.promise
    }, [
      'https://example.com/r1.js',
      'https://example.com/b.js',
      'https://example.com/x.js',
    ])
    const px = serialize(() => {
      started.push('x')
      return x.promise
    })
    const p2 = serialize(() => {
      started.push('r2')
      return r2.promise
    }, ['https://example.com/r2.js', 'https://example.com/b.js'])

    await Promise.resolve()
    await Promise.resolve()
    // x must wait for r1 instead of running concurrently or prematurely releasing r1.
    expect(started).toStrictEqual(['r1'])

    // Once r1's graph enters evaluation (x marks as r1's static dep), x runs next.
    fireMark(win, 'https://example.com/x.js')
    await Promise.resolve()
    await Promise.resolve()
    expect(started).toStrictEqual(['r1', 'x'])

    // In ESM, an already-evaluated leaf resolves immediately without firing its mark again.
    x.resolve('x-done')
    await px
    await Promise.resolve()
    await Promise.resolve()
    expect(started).toStrictEqual(['r1', 'x', 'r2'])

    r1.resolve('r1-done')
    r2.resolve('r2-done')
    expect(await Promise.all([p1, px, p2])).toStrictEqual([
      'r1-done',
      'x-done',
      'r2-done',
    ])
  })

  test('does not time out a slow fresh leaf import or release it on an already-linked sibling mark', async () => {
    const win: TestMarkWindow = {}
    const serialize = createDynamicImportSerializer(true, false, win, 20)
    const started: string[] = []
    const x = promiseWithResolvers<string>()
    const r2 = promiseWithResolvers<string>()

    // Slow fresh leaf import (no urls) with r2 (which statically imports x) queued behind it.
    const px = serialize(() => {
      started.push('x')
      return x.promise
    })
    const p2 = serialize(() => {
      started.push('r2')
      return r2.promise
    }, ['https://example.com/r2.js', 'https://example.com/x.js'])

    // Must not time out after lockTimeout (20ms) when no deadlock is possible.
    await new Promise((r) => setTimeout(r, 60))
    expect(started).toStrictEqual(['x'])

    fireMark(win, 'https://example.com/x.js')
    x.resolve('x-done')
    await px
    await Promise.resolve()
    await Promise.resolve()
    expect(started).toStrictEqual(['x', 'r2'])

    fireMark(win, 'https://example.com/r2.js')
    r2.resolve('r2-done')
    await p2

    // Now test an active leaf (no urls) when an already-linked sibling mark fires again:
    // the already-linked mark must NOT release the leaf mid-fetch.
    const y = promiseWithResolvers<string>()
    const r3 = promiseWithResolvers<string>()
    const py = serialize(() => {
      started.push('y')
      return y.promise
    })
    const p3 = serialize(() => {
      started.push('r3')
      return r3.promise
    }, ['https://example.com/r3.js'])

    await Promise.resolve()
    await Promise.resolve()
    expect(started).toStrictEqual(['x', 'r2', 'y'])

    // Already-linked x.js firing again must NOT release active leaf y.
    fireMark(win, 'https://example.com/x.js')
    await Promise.resolve()
    await Promise.resolve()
    expect(started).toStrictEqual(['x', 'r2', 'y'])

    // Only a new unlinked mark (y.js) releases y.
    fireMark(win, 'https://example.com/y.js')
    await Promise.resolve()
    await Promise.resolve()
    expect(started).toStrictEqual(['x', 'r2', 'y', 'r3'])

    y.resolve('y-done')
    r3.resolve('r3-done')
    expect(await Promise.all([py, p3])).toStrictEqual(['y-done', 'r3-done'])
  })

  test('breaks deadlock for an active leaf when an unsettled TLA parent or repeated nested .then() queues behind it', async () => {
    const win: TestMarkWindow = {}
    const serialize = createDynamicImportSerializer(true, false, win, 20)
    const parentDone = promiseWithResolvers<string>()
    const innerDone = promiseWithResolvers<string>()

    // Case 1: parent graph is suspended in TLA and queues inner behind an active leaf.
    const pParent = serialize(async () => {
      fireMark(win, 'https://example.com/shared.js')
      await Promise.resolve()
      const innerVal = await serialize(() => {
        fireMark(win, 'https://example.com/inner.js')
        innerDone.resolve('inner')
        return innerDone.promise
      }, ['https://example.com/inner.js'])
      parentDone.resolve(innerVal as string)
      fireMark(win, 'https://example.com/parent.js')
      return `parent:${innerVal}`
    }, ['https://example.com/parent.js', 'https://example.com/shared.js'])

    const pLeaf = serialize(async () => {
      const val = await parentDone.promise
      fireMark(win, 'https://example.com/leaf.js')
      return `leaf:${val}`
    })

    expect(await Promise.all([pParent, pLeaf])).toStrictEqual([
      'parent:inner',
      'leaf:inner',
    ])

    // Case 2: repeated leaf import wrapped with .then(() => import('./tab2.js'))
    // does not re-fire its mark, so the fallback watchdog breaks the deadlock.
    const tab2 = promiseWithResolvers<string>()
    const repeated = serialize(() =>
      Promise.resolve().then(async () => {
        const val = await serialize(() => {
          fireMark(win, 'https://example.com/tab2.js')
          tab2.resolve('tab2')
          return tab2.promise
        }, ['https://example.com/tab2.js'])
        return `leaf->${val}`
      }),
    )
    await expect(repeated).resolves.toBe('leaf->tab2')
  })

  test('chains multiple serializer listeners without releasing or marking unrelated active graphs', async () => {
    const win: TestMarkWindow = {}
    const s1 = createDynamicImportSerializer(true, false, win)
    const s2 = createDynamicImportSerializer(true, false, win)
    const started: string[] = []
    const d1 = promiseWithResolvers<string>()
    const d2 = promiseWithResolvers<string>()

    const p1 = s1(() => {
      started.push('s1-a')
      return d1.promise
    }, ['https://example.com/a.js'])
    const p1b = s1(() => {
      started.push('s1-b')
      return Promise.resolve('s1-b')
    }, ['https://example.com/b.js'])
    const p2 = s2(() => {
      started.push('s2-x')
      return d2.promise
    }, ['https://example.com/x.js'])
    const p2b = s2(() => {
      started.push('s2-y')
      return Promise.resolve('s2-y')
    }, ['https://example.com/y.js'])

    await Promise.resolve()
    await Promise.resolve()
    expect(started).toStrictEqual(['s1-a', 's2-x'])

    // s2's x.js marking must release s2 without releasing s1 or marking a.js linked.
    fireMark(win, 'https://example.com/x.js')
    await Promise.resolve()
    await Promise.resolve()
    expect(started).toStrictEqual(['s1-a', 's2-x', 's2-y'])
    const slot = win[markSymbol]
    expect(
      typeof slot === 'function' && slot.s?.has('https://example.com/a.js'),
    ).toBe(false)

    fireMark(win, 'https://example.com/a.js')
    d1.resolve('done-1')
    d2.resolve('done-2')
    expect(await Promise.all([p1, p1b, p2, p2b])).toStrictEqual([
      'done-1',
      's1-b',
      'done-2',
      's2-y',
    ])
  })
})

describe('safari preload serialization build output', () => {
  async function buildDiamond(options: {
    target: string | string[] | false
    modulePreload?: boolean
    chunkImportMap?: boolean
    sourcemap?: boolean
    base?: string
  }) {
    const modules: Record<string, string> = {
      'entry.js': `
        globalThis.load = () => Promise.all([import('r1.js'), import('r2.js')])`,
      'r1.js': `
        import { b } from 'b.js'
        import { a } from 'a.js'
        export const r1 = [b(), a()]`,
      'r2.js': `
        import { a } from 'a.js'
        export const r2 = a()`,
      'a.js': `
        import { b } from 'b.js'
        export const a = () => b()`,
      'b.js': `
        import 'c.js'
        import 'style.css'
        export const b = () => Boolean(globalThis.__leafEvaluated)`,
      'c.js': `globalThis.__leafEvaluated = true`,
      'style.css': `.leaf { color: red }`,
    }
    return (await build({
      configFile: false,
      logLevel: 'silent',
      base: options.base,
      input: 'entry.js',
      build: {
        write: false,
        minify: false,
        target: options.target,
        modulePreload: options.modulePreload,
        chunkImportMap: options.chunkImportMap,
        sourcemap: options.sourcemap,
        rolldownOptions: {
          output: {
            codeSplitting: {
              groups: [
                { name: 'chunk-c', test: /c\.js$/ },
                { name: 'chunk-b', test: /b\.js$/ },
                { name: 'chunk-a', test: /a\.js$/ },
              ],
            },
          },
        },
      },
      plugins: [
        {
          name: 'diamond-virtual',
          resolveId(id) {
            if (id in modules) return `\0${id}`
          },
          load(id) {
            return modules[id.slice(1)]
          },
        },
      ],
    })) as RolldownOutput
  }

  for (const target of ['safari16.4', 'ios16.7', 'es2022']) {
    test(`emits serialization workaround for target ${target}`, async () => {
      const { output } = await buildDiamond({ target })
      const entry = output.find(
        (item): item is OutputChunk => item.type === 'chunk' && item.isEntry,
      )!
      expect(entry.code).toContain('needsSafariSerialize')
      expect(entry.code).toContain('serializeDynamicImport')
      expect(entry.code).toContain('Symbol.for("vite:preloadMark")')
      // Preserves the existing 2-arg __vitePreload call shape.
      expect(entry.code).toMatch(
        /__vitePreload\(\(\) => import\([^)]+\),\s*__vite__mapDeps\(\[\s*\d[\s\S]*?\]\)\)/,
      )

      const dynamicChunks = output.filter(
        (item): item is OutputChunk =>
          item.type === 'chunk' &&
          !item.isEntry &&
          (item.name === '_r1' ||
            item.name === '_r2' ||
            item.name === 'chunk-a' ||
            item.name === 'chunk-b' ||
            item.name === 'chunk-c'),
      )
      expect(dynamicChunks).toHaveLength(5)
      for (const chunk of dynamicChunks) {
        expect(chunk.code).toContain('Symbol.for("vite:preloadMark")')
      }
    })
  }

  for (const target of ['safari17', 'chrome120', 'es2024', 'esnext', false]) {
    test(`leaves preload helper unchanged for target ${JSON.stringify(target)}`, async () => {
      const { output } = await buildDiamond({ target })
      const entry = output.find(
        (item): item is OutputChunk => item.type === 'chunk' && item.isEntry,
      )!
      expect(entry.code).toContain('vite:preloadError')
      expect(entry.code).toMatch(
        /__vitePreload\(\(\) => import\([^)]+\),\s*__vite__mapDeps\(\[\s*\d/,
      )
      for (const item of output) {
        if (item.type === 'chunk') {
          expect(item.code).not.toContain('needsSafariSerialize')
          expect(item.code).not.toContain('serializeDynamicImport')
          expect(item.code).not.toContain('vite:preloadMark')
        }
      }
    })
  }

  test('serializes when modulePreload is false and preserves sourcemaps', async () => {
    const root = await fsp.realpath(
      await fsp.mkdtemp(join(tmpdir(), 'vite-safari-preload-')),
    )
    onTestFinished(() => fsp.rm(root, { recursive: true, force: true }))
    await Promise.all([
      fsp.writeFile(
        join(root, 'entry.js'),
        `globalThis.load = () => import('./lazy.js')\n`,
      ),
      fsp.writeFile(join(root, 'lazy.js'), `export const lazy = 1\n`),
    ])
    const { output } = (await build({
      root,
      configFile: false,
      logLevel: 'silent',
      base: './',
      input: join(root, 'entry.js'),
      build: {
        write: false,
        minify: false,
        target: 'safari16.4',
        modulePreload: false,
        sourcemap: true,
      },
    })) as RolldownOutput
    const entry = output.find(
      (item): item is OutputChunk => item.type === 'chunk' && item.isEntry,
    )!
    const lazy = output.find(
      (item): item is OutputChunk => item.type === 'chunk' && !item.isEntry,
    )!
    expect(entry.code).toContain('serializeDynamicImport(baseModule)')
    expect(entry.code).toMatch(
      /__vitePreload\(\(\) => import\([^)]+\),\s*\[\],\s*import\.meta\.url\)/,
    )
    expect(lazy.code).toContain('Symbol.for("vite:preloadMark")')
    const maps = output.filter(
      (item): item is OutputAsset =>
        item.type === 'asset' && item.fileName.endsWith('.map'),
    )
    expect(maps).toHaveLength(2)
    for (const map of maps) {
      const parsed = JSON.parse(map.source.toString())
      expect(parsed.mappings.length).toBeGreaterThan(0)
    }
  })

  test('emits serialization helper with chunkImportMap enabled', async () => {
    const { output } = await buildDiamond({
      target: 'safari16.4',
      chunkImportMap: true,
    })
    const entry = output.find(
      (item): item is OutputChunk => item.type === 'chunk' && item.isEntry,
    )!
    expect(entry.code).toContain('serializeDynamicImport')
    expect(entry.code).toMatch(
      /__vitePreload\(\(\) => import\([^)]+\),\s*__vite__mapDeps\(\[\s*\d[\s\S]*?\]\)\)/,
    )
  })

  test('keeps pure CSS chunks and empty JS chunks empty without changing call signatures', async () => {
    const { output } = (await build({
      configFile: false,
      logLevel: 'silent',
      input: 'entry.js',
      build: {
        write: false,
        minify: false,
        target: 'safari16.4',
      },
      plugins: [
        {
          name: 'pure-css-and-empty-safari',
          resolveId(id) {
            if (
              id === 'entry.js' ||
              id === 'pure.js' ||
              id === 'pure.css' ||
              id === 'empty.js' ||
              id === 'next.js'
            ) {
              return `\0${id}`
            }
          },
          load(id) {
            if (id === '\0entry.js')
              return `globalThis.go = () => [import('pure.js').then(() => import('next.js')), import('empty.js').then(() => import('next.js'))]`
            if (id === '\0pure.js') return `import 'pure.css'`
            if (id === '\0pure.css') return `.pure { color: green }`
            if (id === '\0empty.js') return ``
            if (id === '\0next.js') return `export const next = 1`
          },
        },
      ],
    })) as RolldownOutput
    const entry = output.find(
      (item): item is OutputChunk => item.type === 'chunk' && item.isEntry,
    )!
    // Pure CSS (CSS-only non-empty deps) bypasses serialization, while leaf JS
    // imports (empty deps) still serialize without urls so they cannot overlap
    // or prematurely release a concurrent parent graph that statically imports them.
    expect(entry.code).toContain('jsDeps.length > 0')
    expect(entry.code).toContain(
      'deps && deps.length > 0 ? baseModule : () => serializeDynamicImport(baseModule)',
    )
    expect(
      output.filter((item) => item.type === 'chunk' && item.name === 'pure'),
    ).toHaveLength(0)
    const emptyChunk = output.find(
      (item): item is OutputChunk =>
        item.type === 'chunk' && item.name === '_empty',
    )
    if (emptyChunk) {
      expect(emptyChunk.code).toBe('')
    }
  })

  test('emits valid minified serialization with default oxc minification and relative/absolute base', async () => {
    for (const base of ['/', './']) {
      const { output } = (await build({
        configFile: false,
        logLevel: 'silent',
        base,
        input: 'entry.js',
        build: {
          write: false,
          minify: 'oxc',
          target: 'baseline-widely-available',
        },
        plugins: [
          {
            name: 'minified-safari',
            resolveId(id) {
              if (id === 'entry.js' || id === 'lazy.js' || id === 'dep.js')
                return `\0${id}`
            },
            load(id) {
              if (id === '\0entry.js')
                return `globalThis.go = () => import('lazy.js')`
              if (id === '\0lazy.js')
                return `import { dep } from 'dep.js'; export const lazy = dep`
              if (id === '\0dep.js') return `export const dep = 1`
            },
          },
        ],
      })) as RolldownOutput
      const entry = output.find(
        (item): item is OutputChunk => item.type === 'chunk' && item.isEntry,
      )!
      const lazy = output.find(
        (item): item is OutputChunk => item.type === 'chunk' && !item.isEntry,
      )!
      expect(entry.code).toContain('vite:preloadMark')
      expect(lazy.code).toContain('vite:preloadMark')
      if (base === './') {
        expect(entry.code).toMatch(/import\([^)]+\),[^)]*,import\.meta\.url\)/)
      } else {
        expect(entry.code).not.toMatch(
          /import\([^)]+\),[^)]*,import\.meta\.url\)/,
        )
      }
    }
  })

  test('uses releaseOnUnlistedMark when custom resolveDependencies is configured', async () => {
    const { output } = (await build({
      configFile: false,
      logLevel: 'silent',
      input: 'entry.js',
      build: {
        write: false,
        minify: false,
        target: 'safari16.4',
        modulePreload: {
          resolveDependencies: (_filename, deps) =>
            deps.filter((dep) => !dep.includes('chunk-c')),
        },
      },
      plugins: [
        {
          name: 'resolve-deps-safari',
          resolveId(id) {
            if (id === 'entry.js' || id === 'lazy.js' || id === 'chunk-c.js')
              return `\0${id}`
          },
          load(id) {
            if (id === '\0entry.js')
              return `globalThis.go = () => import('lazy.js')`
            if (id === '\0lazy.js')
              return `import { c } from 'chunk-c.js'; export const lazy = c`
            if (id === '\0chunk-c.js') return `export const c = 1`
          },
        },
      ],
    })) as RolldownOutput
    const entry = output.find(
      (item): item is OutputChunk => item.type === 'chunk' && item.isEntry,
    )!
    expect(entry.code).toMatch(
      /needsSafariSerialize, true, void 0, (?:2000|2e3)/,
    )
    expect(entry.code).not.toContain('chunk-c-')
  })
})
