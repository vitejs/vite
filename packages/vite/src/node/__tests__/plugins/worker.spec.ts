import { resolve } from 'node:path'
import type { OutputChunk, RolldownOutput } from 'rolldown'
import { describe, expect, test } from 'vitest'
import { build, createBuilder } from '../../build'
import type { InlineConfig } from '../../config'
import { splitWorkerRequest } from '../../plugins/worker'

const fixturesDir = resolve(import.meta.dirname, 'fixtures')

test('shared plugins keep worker assets in the environment that uses them', async () => {
  const root = resolve(fixturesDir, 'worker-url')
  const input = resolve(root, 'shared.js')
  const builder = await createBuilder({
    root,
    logLevel: 'silent',
    builder: { sharedPlugins: true },
    build: { write: false },
    environments: {
      client: { build: { rolldownOptions: { input } } },
      ssr: { build: { ssr: input, emitAssets: true } },
    },
  })

  const client = (await builder.build(
    builder.environments.client,
  )) as RolldownOutput
  const ssr = (await builder.build(builder.environments.ssr)) as RolldownOutput
  const assets = (result: RolldownOutput) =>
    result.output
      .filter((file) => file.type === 'asset')
      .map((file) => file.fileName)
  expect(assets(client)).toStrictEqual(
    expect.arrayContaining([
      expect.stringMatching(/parent-/),
      expect.stringMatching(/worker-/),
    ]),
  )
  expect(assets(ssr)).toStrictEqual([])
})

describe('splitWorkerRequest', () => {
  for (const [id, postfix] of [
    ['/worker.js', ''],
    ['/worker.js#hash', ''],
    ['/worker.js?worker', ''],
    ['/worker.js?sharedworker', ''],
    ['/worker.js?inline', ''],
    ['/worker.js?url', ''],
    ['/worker.js?worker&url', ''],
    ['/worker.js?worker&inline', ''],
    ['/worker.js?worker&foo&url&bar', '?foo&bar'],
    ['/worker.js?worker&foo&inline', '?foo'],
    ['/worker.js?foo&bar', '?foo&bar'],
    ['/worker.js?foo=foo&worker&bar=bar', '?foo=foo&bar=bar'],
    ['/worker.js?foo&bar&worker', '?foo&bar'],
  ]) {
    test(`splits ${id}`, () => {
      expect(splitWorkerRequest(id)).toStrictEqual({
        file: '/worker.js',
        postfix,
      })
    })
  }
})

for (const { name, environments } of [
  { name: 'default minifier', environments: undefined },
  {
    name: 'oxc client minifier',
    environments: { client: { build: { minify: 'oxc' } } },
  },
  {
    name: 'terser client minifier',
    environments: { client: { build: { minify: 'terser' } } },
  },
] as { name: string; environments: InlineConfig['environments'] }[]) {
  test(`?worker&url should produce the same hash in client and SSR builds with ${name}`, async () => {
    const root = resolve(fixturesDir, 'worker-url')

    const clientResult = (await build({
      root,
      logLevel: 'silent',
      environments,
      build: {
        write: false,
        rolldownOptions: {
          input: resolve(root, 'entry.js'),
        },
      },
    })) as RolldownOutput

    const ssrResult = (await build({
      root,
      logLevel: 'silent',
      environments,
      build: {
        write: false,
        ssr: resolve(root, 'entry.js'),
      },
    })) as RolldownOutput

    // Extract the worker URL from both builds.
    // The entry chunk will contain the worker asset URL as a string.
    const clientEntry = clientResult.output.find(
      (o): o is OutputChunk => o.type === 'chunk' && o.isEntry,
    )!
    const ssrEntry = ssrResult.output.find(
      (o): o is OutputChunk => o.type === 'chunk' && o.isEntry,
    )!

    const workerUrlPattern = /assets\/worker-[\w-]+\.js/g
    const clientWorkerUrls = clientEntry.code.match(workerUrlPattern) ?? []
    const ssrWorkerUrls = ssrEntry.code.match(workerUrlPattern) ?? []

    expect(clientWorkerUrls.length).toBeGreaterThan(0)
    expect(ssrWorkerUrls.length).toBeGreaterThan(0)
    expect(ssrWorkerUrls).toStrictEqual(clientWorkerUrls)
  })
}
