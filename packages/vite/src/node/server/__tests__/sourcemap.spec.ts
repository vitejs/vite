import { originalPositionFor, TraceMap } from '@jridgewell/trace-mapping'
import { describe, expect, test, vi } from 'vitest'
import { isWindows } from '../../../shared/utils'
import { createLogger } from '../../logger'
import {
  extractSourcemapFromFile,
  getNodeModulesPackageRoot,
  injectSourcesContent,
  type SourceMapLike,
} from '../sourcemap'

describe('getNodeModulesPackageRoot', () => {
  const cases = [
    {
      name: 'returns undefined for path outside node_modules',
      input: '/project/src/foo.ts',
      expected: undefined,
    },
    {
      name: 'returns undefined for plain filename',
      input: 'foo.js',
      expected: undefined,
    },
    {
      name: 'unscoped package',
      input: '/project/node_modules/foo/index.js',
      expected: '/project/node_modules/foo',
    },
    {
      name: 'unscoped package in nested directory',
      input: '/project/node_modules/foo/dist/bar.js',
      expected: '/project/node_modules/foo',
    },
    {
      name: 'scoped package',
      input: '/project/node_modules/@scope/pkg/dist/foo.js',
      expected: '/project/node_modules/@scope/pkg',
    },
    {
      name: 'scoped package at root level',
      input: '/project/node_modules/@scope/pkg/index.js',
      expected: '/project/node_modules/@scope/pkg',
    },
    {
      name: 'nested node_modules uses the last segment',
      input: '/project/node_modules/foo/node_modules/bar/index.js',
      expected: '/project/node_modules/foo/node_modules/bar',
    },
    {
      name: 'Windows-style path',
      input: 'D:\\project\\node_modules\\foo\\dist\\bar.js',
      expected: 'D:/project/node_modules/foo',
      skip: !isWindows,
    },
    {
      name: 'Windows-style path with scoped package',
      input: 'D:\\project\\node_modules\\@scope\\pkg\\index.js',
      expected: 'D:/project/node_modules/@scope/pkg',
      skip: !isWindows,
    },
    {
      name: 'package name without subdirectory',
      input: '/project/node_modules/foo',
      expected: '/project/node_modules/foo',
    },
    {
      name: 'scoped package name without subdirectory',
      input: '/project/node_modules/@scope/pkg',
      expected: '/project/node_modules/@scope/pkg',
    },
  ]

  for (const { name, input, expected, skip } of cases) {
    test.skipIf(skip)(name, () => {
      expect(getNodeModulesPackageRoot(input)).toBe(expected)
    })
  }
})

describe('injectSourcesContent', () => {
  function createMockLogger() {
    const logger = createLogger()
    vi.spyOn(logger, 'warnOnce').mockImplementation(() => {})
    return logger
  }

  test('leaves maps with a remote sourceRoot alone', async () => {
    const map: SourceMapLike = {
      sources: ['index.ts'],
      sourceRoot: 'https://raw.githubusercontent.com/fb55/domutils/abc123/src/',
    }
    const logger = createMockLogger()

    await injectSourcesContent(
      map,
      '/project/node_modules/domutils/lib/esm/index.js',
      logger,
    )

    expect(logger.warnOnce).not.toHaveBeenCalled()
    expect(map.sourcesContent).toBeUndefined()
  })

  test('does not inject content for remote sources', async () => {
    const map: SourceMapLike = {
      sources: [
        'https://raw.githubusercontent.com/fb55/domutils/abc123/src/index.ts',
      ],
    }
    const logger = createMockLogger()

    await injectSourcesContent(
      map,
      '/project/node_modules/domutils/lib/esm/index.js',
      logger,
    )

    expect(logger.warnOnce).not.toHaveBeenCalled()
    expect(map.sourcesContent).toStrictEqual([])
  })

  test('warns for sources that resolve outside the package', async () => {
    const map: SourceMapLike = {
      sources: ['/outside/project/index.ts'],
    }
    const logger = createMockLogger()

    await injectSourcesContent(
      map,
      '/project/node_modules/foo/dist/index.js',
      logger,
    )

    expect(logger.warnOnce).toHaveBeenCalledOnce()
    expect(map.sourcesContent).toStrictEqual([null])
  })
})

// built from parts so this file doesn't contain a source map comment itself
const inlineMapComment = (map: object) =>
  `//# sourceMapping` +
  `URL=data:application/json;base64,${Buffer.from(JSON.stringify(map)).toString('base64')}`

describe('extractSourcemapFromFile', () => {
  test('flattens indexed source maps (sections)', () => {
    const indexMap = {
      version: 3,
      sections: [
        {
          offset: { line: 0, column: 0 },
          map: {
            version: 3,
            sources: ['a.cljs'],
            sourcesContent: ['(def a 1)'],
            names: [],
            mappings: 'AAAA',
          },
        },
        {
          offset: { line: 1, column: 0 },
          map: {
            version: 3,
            sources: ['b.cljs'],
            sourcesContent: ['(def b 2)'],
            names: [],
            mappings: 'AAAA',
          },
        },
      ],
    }
    const code = `export const a = 1\nexport const b = 2\n${inlineMapComment(indexMap)}\n`

    const result = extractSourcemapFromFile(
      code,
      '/project/main.js',
      createLogger(),
    )!

    expect(result.code).not.toContain('sourceMappingURL')
    expect(result.map).not.toHaveProperty('sections')
    expect(result.map.sources).toStrictEqual(['a.cljs', 'b.cljs'])
    expect(result.map.sourcesContent).toStrictEqual(['(def a 1)', '(def b 2)'])

    const traced = new TraceMap(result.map as any)
    expect(originalPositionFor(traced, { line: 1, column: 0 })).toMatchObject({
      source: 'a.cljs',
      line: 1,
      column: 0,
    })
    expect(originalPositionFor(traced, { line: 2, column: 0 })).toMatchObject({
      source: 'b.cljs',
      line: 1,
      column: 0,
    })
  })

  test('leaves regular source maps untouched', () => {
    const map = {
      version: 3,
      sources: ['a.ts'],
      sourcesContent: ['const a = 1'],
      names: [],
      mappings: 'AAAA',
    }
    const code = `const a = 1\n${inlineMapComment(map)}\n`

    const result = extractSourcemapFromFile(
      code,
      '/project/a.js',
      createLogger(),
    )!

    expect(result.map).toStrictEqual(map)
  })
})
