import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { stringifyModuleId } from 'rolldown/utils'
import { describe, expect, onTestFinished, test, vi } from 'vitest'
import { cleanUrl } from '../../../shared/utils'
import { createTestServer } from '../../__tests__/testUtils'
import type { Plugin } from '../../plugin'
import { normalizePath } from '../../utils'
import { getModuleTypeFromId } from '../moduleType'
import { withModuleUrlAttributes } from '../moduleUrl'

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
  const firstUrl = withModuleUrlAttributes(url, first)
  const secondUrl = withModuleUrlAttributes(url, second)
  const firstId = stringifyModuleId(rawId, first)
  const secondId = stringifyModuleId(rawId, second)

  const load = vi.fn((id: string, options: { rawId: string }) => {
    expect(options.rawId).toBe(rawId)
    expect([firstId, secondId]).toContain(id)
  })
  const plugin: Plugin = {
    name: 'attribute-variants',
    enforce: 'pre',
    resolveId(source) {
      if (source === url) return { id: rawId }
      if (source === alias) return { id: rawId, attributes: first }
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
    environment.transformRequest(withModuleUrlAttributes(url, reordered)),
    environment.transformRequest(secondUrl),
  ])

  expect(firstResult?.code).toContain('kind = "first"')
  expect(secondResult?.code).toContain('kind = "second"')
  expect(reorderedResult).toBe(firstResult)

  const firstModule = graph.getModuleById(firstId)!
  const secondModule = graph.getModuleById(secondId)!
  expect(await graph.getModuleByUrl(alias)).toBe(firstModule)
  expect(await environment.transformRequest(alias)).toBe(firstResult)
  expect(load).toHaveBeenCalledTimes(2)

  expect(firstModule).toMatchObject({ rawId, file })
  expect(secondModule).toMatchObject({ rawId, file })
  expect(await graph.getModuleByUrl(firstUrl)).toBe(firstModule)
  expect(await graph.getModuleByUrl(alias)).toBe(firstModule)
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
    withModuleUrlAttributes('/foo.js?url', first),
  )
  expect(asset?.code).toContain('"/foo.js"')
})

test('resolves attributed nested dependencies from source', async () => {
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'vite-attributes-')),
  )
  onTestFinished(() => fs.rm(root, { recursive: true, force: true }))
  const parent = path.join(root, 'node_modules/parent-dep')
  const nested = path.join(parent, 'node_modules/nested-dep')
  await fs.mkdir(nested, { recursive: true })
  await Promise.all([
    fs.writeFile(
      path.join(parent, 'package.json'),
      JSON.stringify({
        name: 'parent-dep',
        type: 'module',
        exports: './index.js',
      }),
    ),
    fs.writeFile(path.join(parent, 'index.js'), 'export {}'),
    fs.writeFile(
      path.join(nested, 'package.json'),
      JSON.stringify({
        name: 'nested-dep',
        type: 'module',
        exports: './index.js',
      }),
    ),
    fs.writeFile(path.join(nested, 'index.js'), 'export default "source"'),
  ])

  const server = await createTestServer({
    root,
    configFile: false,
    experimental: { importAttributes: true },
    optimizeDeps: { noDiscovery: true, include: ['parent-dep > nested-dep'] },
    server: { middlewareMode: true, watch: null, ws: false },
  })
  const { pluginContainer, depsOptimizer } = server.environments.client
  const importer = normalizePath(path.join(parent, 'index.js'))
  const plain = await pluginContainer.resolveId('nested-dep', importer)
  expect(plain).not.toBeNull()
  expect(depsOptimizer?.isOptimizedDepFile(plain!.id)).toBe(true)

  const attributes = { kind: 'nested' }
  const resolved = await pluginContainer.resolveId('nested-dep', importer, {
    attributes,
  })
  expect(cleanUrl(resolved!.id)).toBe(
    normalizePath(path.join(nested, 'index.js')),
  )
  expect(resolved?.attributes).toStrictEqual(attributes)
})

for (const importAttributes of [true, false]) {
  test(`rewrites external imports with importAttributes=${importAttributes}`, async () => {
    const root = path.join(import.meta.dirname, 'fixtures/watcher/config-deps')
    const resolveExternal = vi.fn(() => 'https://example.test/module.json')
    const server = await createTestServer({
      root,
      configFile: false,
      experimental: { importAttributes },
      optimizeDeps: { noDiscovery: true },
      plugins: [
        {
          name: 'attributed-external',
          resolveId(source) {
            if (source === '/entry.js') return '\0entry.js'
            if (source === 'virtual:external') return resolveExternal()
          },
          load(id) {
            if (id === '\0entry.js')
              return `export { default } from 'virtual:external' with { type: 'json' }`
          },
        },
      ],
      server: { middlewareMode: true, watch: null, ws: false },
    })
    const result = await server.transformRequest('/entry.js')
    expect(resolveExternal).toHaveBeenCalledOnce()
    expect(result?.code).toBe(
      'export { default } from "https://example.test/module.json"' +
        (importAttributes ? " with { type: 'json' }" : ''),
    )
  })
}

describe('getModuleTypeFromId', () => {
  const testCases = [
    { id: 'foo.js', expected: 'js' },
    { id: 'foo.ts', expected: 'ts' },
    { id: 'foo.a.js', expected: 'js' },
    { id: 'foo.constructor', expected: undefined },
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
    const root = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'vite-indexed-map-')),
    )
    onTestFinished(() => fs.rm(root, { recursive: true, force: true }))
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
    await fs.writeFile(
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
      server: { middlewareMode: true, watch: null, ws: false },
    })
    const result = await server.environments.client.transformRequest('/main.js')
    expect(result!.code).toContain('export const a = 1')
    expect((result!.map as any).sources).toStrictEqual(['a.cljs'])
  })
})
