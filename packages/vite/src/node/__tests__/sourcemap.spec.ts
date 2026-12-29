import type { ExistingRawSourceMap } from 'rolldown'
import { describe, expect, test } from 'vitest'
import { applySourcemapIgnoreList } from '../server/sourcemap'

const createMap = (
  sources: string[],
  extra?: Partial<ExistingRawSourceMap>,
): ExistingRawSourceMap => ({
  version: 3,
  file: 'out.js',
  sources,
  sourcesContent: [],
  names: [],
  mappings: '',
  ...extra,
})

const ignoreNodeModules = (sourcePath: string) =>
  sourcePath.includes('node_modules')

describe('applySourcemapIgnoreList', () => {
  test('adds matched indexes to both ignoreList and x_google_ignoreList', () => {
    const map = createMap(['src/app.js', 'node_modules/dep/index.js'])
    applySourcemapIgnoreList(map, '/root/out.js.map', ignoreNodeModules)
    expect(map.ignoreList).toStrictEqual([1])
    expect(map.x_google_ignoreList).toStrictEqual([1])
  })

  test('updates a pre-existing empty ignoreList', () => {
    // https://github.com/vitejs/vite/issues/24440
    // Chrome prefers `ignoreList` over `x_google_ignoreList`, so a map that
    // already has an empty `ignoreList` must be updated too.
    const map = createMap(['node_modules/dep/index.js'], { ignoreList: [] })
    applySourcemapIgnoreList(map, '/root/out.js.map', ignoreNodeModules)
    expect(map.ignoreList).toStrictEqual([0])
    expect(map.x_google_ignoreList).toStrictEqual([0])
  })

  test('merges with pre-existing entries without duplicates', () => {
    const map = createMap(
      ['src/app.js', 'node_modules/dep/index.js', 'node_modules/dep2/index.js'],
      { ignoreList: [1], x_google_ignoreList: [1] },
    )
    applySourcemapIgnoreList(map, '/root/out.js.map', ignoreNodeModules)
    expect(map.ignoreList).toStrictEqual([1, 2])
    expect(map.x_google_ignoreList).toStrictEqual([1, 2])
  })

  test('does not add the fields when nothing matches', () => {
    const map = createMap(['src/app.js'])
    applySourcemapIgnoreList(map, '/root/out.js.map', ignoreNodeModules)
    expect(map.ignoreList).toBeUndefined()
    expect(map.x_google_ignoreList).toBeUndefined()
  })

  test('keeps a pre-existing empty ignoreList when nothing matches', () => {
    const map = createMap(['src/app.js'], { ignoreList: [] })
    applySourcemapIgnoreList(map, '/root/out.js.map', ignoreNodeModules)
    expect(map.ignoreList).toStrictEqual([])
    expect(map.x_google_ignoreList).toBeUndefined()
  })
})
