import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, test } from 'vitest'
import { createTestServer } from '../../__tests__/testUtils'
import { getModuleTypeFromId } from '../transformRequest'

describe('getModuleTypeFromId', () => {
  const testCases = [
    { id: 'foo.js', expected: 'js' },
    { id: 'foo.ts', expected: 'ts' },
    { id: 'foo.a.js', expected: 'js' },
    { id: '', expected: undefined },
  ]

  for (const { id, expected } of testCases) {
    test(`should return ${expected} for id: ${id}`, () => {
      const result = getModuleTypeFromId(id)
      expect(result).toBe(expected)
    })
  }
})

describe('transformRequest', () => {
  test('serves modules with an indexed source map (sections)', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vite-indexed-map-'))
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
      ],
    }
    fs.writeFileSync(
      path.join(root, 'main.js'),
      `export const a = 1\n//# sourceMapping` +
        `URL=data:application/json;base64,${Buffer.from(
          JSON.stringify(indexMap),
        ).toString('base64')}\n`,
    )

    const server = await createTestServer({
      root,
      configFile: false,
      optimizeDeps: { noDiscovery: true },
      server: { middlewareMode: true, ws: false },
    })
    try {
      const result =
        await server.environments.client.transformRequest('/main.js')
      expect(result!.code).toContain('export const a = 1')
      expect((result!.map as any).sources).toStrictEqual(['a.cljs'])
    } finally {
      await server.close()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})
