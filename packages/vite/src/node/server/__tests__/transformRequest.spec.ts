import path from 'node:path'
import { stringifyModuleId } from 'rolldown/utils'
import { describe, expect, test, vi } from 'vitest'
import { createTestServer } from '../../__tests__/testUtils'
import type { Plugin } from '../../plugin'
import { normalizePath } from '../../utils'
import { getModuleTypeFromId } from '../transformRequest'

test('caches attribute variants separately and invalidates them by file', async () => {
  const root = path.join(import.meta.dirname, 'fixtures/watcher/config-deps')
  const file = normalizePath(path.join(root, 'foo.js'))
  const rawId = file + '?custom.ts'
  const url = '/entry'
  const alias = '/alias'
  const lang = 'a&b?#=% 日本語'
  const first = { kind: 'first', lang }
  const reordered = { lang, kind: 'first' }
  const second = { kind: 'second', lang }
  const firstUrl = stringifyModuleId(url, first)
  const secondUrl = stringifyModuleId(url, second)
  const firstId = stringifyModuleId(rawId, first)
  const secondId = stringifyModuleId(rawId, second)

  const load = vi.fn((id: string, options: { rawId: string }) => {
    expect(options.rawId).toBe(rawId)
    expect([firstId, secondId]).toContain(id)
  })
  const plugin: Plugin = {
    name: 'attribute-variants',
    enforce: 'pre',
    resolveId(source, _importer, { attributes }) {
      if (source === url) return { id: rawId }
      if (source === alias) {
        return { id: rawId, attributes: { ...attributes, kind: 'first' } }
      }
    },
    load: {
      filter: { id: [firstId, secondId] },
      handler: load,
    },
    transform(code, id, options) {
      if (options.rawId !== rawId) return
      expect(id).toBe(stringifyModuleId(rawId, options.attributes))
      return (
        code +
        `\nexport const kind: string = ${JSON.stringify(options.attributes.kind)}`
      )
    },
  }
  const server = await createTestServer({
    root,
    configFile: false,
    experimental: { importAttributes: true },
    optimizeDeps: { noDiscovery: true },
    plugins: [plugin],
    server: { middlewareMode: true, watch: null, ws: false },
  })
  const environment = server.environments.client
  const graph = environment.moduleGraph
  const [firstResult, reorderedResult, secondResult] = await Promise.all([
    environment.transformRequest(firstUrl + '&t=1234567890123'),
    environment.transformRequest(stringifyModuleId(url, reordered)),
    environment.transformRequest(secondUrl),
  ])

  expect(firstResult?.code).toContain('kind = "first"')
  expect(secondResult?.code).toContain('kind = "second"')
  expect(reorderedResult).toBe(firstResult)

  const aliasUrl = stringifyModuleId(alias, second)
  const firstModule = graph.getModuleById(firstId)!
  const secondModule = graph.getModuleById(secondId)!
  expect(await graph.getModuleByUrl(aliasUrl)).toBe(firstModule)
  expect(await environment.transformRequest(aliasUrl)).toBe(firstResult)
  expect(load).toHaveBeenCalledTimes(2)

  expect(firstModule).toMatchObject({ rawId, file })
  expect(secondModule).toMatchObject({ rawId, file })
  expect(await graph.getModuleByUrl(firstUrl)).toBe(firstModule)
  expect(await graph.getModuleByUrl(aliasUrl)).toBe(firstModule)
  expect(await graph.getModuleByUrl(secondUrl)).toBe(secondModule)
  expect(graph.getModulesByFile(file)).toStrictEqual(
    new Set([firstModule, secondModule]),
  )
  expect(firstModule.transformResult).toBe(firstResult)
  expect(secondModule.transformResult).toBe(secondResult)

  graph.onFileChange(file)
  expect(firstModule.transformResult).toBeNull()
  expect(secondModule.transformResult).toBeNull()
  expect(await environment.transformRequest(firstUrl)).not.toBe(firstResult)
  expect(await environment.transformRequest(secondUrl)).not.toBe(secondResult)
  expect(load).toHaveBeenCalledTimes(4)

  const asset = await environment.transformRequest(
    stringifyModuleId('/foo.js?url', first),
  )
  expect(asset?.code).toContain('"/foo.js"')
})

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
