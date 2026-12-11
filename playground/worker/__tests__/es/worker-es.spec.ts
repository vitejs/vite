import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, test } from 'vitest'
import { isBuild, isBundledDev, page, readManifest, testDir } from '~utils'

test.skipIf(isBundledDev)('normal', async () => {
  await expect.poll(() => page.textContent('.pong')).toMatch('pong')
  await expect
    .poll(() => page.textContent('.mode'))
    .toMatch(process.env.NODE_ENV)
  await expect
    .poll(() => page.textContent('.bundle-with-plugin'))
    .toMatch('worker bundle with plugin success!')
  await expect
    .poll(() => page.textContent('.asset-url'))
    .toMatch(
      isBuild
        ? /\/es\/assets\/worker_asset-vite-[\w-]{8}\.svg/
        : '/es/vite.svg',
    )
  await expect.poll(() => page.textContent('.dep-cjs')).toMatch('[cjs ok]')
})

test.skipIf(isBundledDev)('named', async () => {
  await expect
    .poll(() => page.textContent('.pong-named'))
    .toMatch('namedWorker')
})

test.skipIf(isBundledDev)('TS output', async () => {
  await expect.poll(() => page.textContent('.pong-ts-output')).toMatch('pong')
})

test.skipIf(isBundledDev)('inlined', async () => {
  await expect.poll(() => page.textContent('.pong-inline')).toMatch('pong')
})

test.skipIf(isBundledDev)('named inlined', async () => {
  await expect
    .poll(() => page.textContent('.pong-inline-named'))
    .toMatch('namedInlineWorker')
})

test.skipIf(isBundledDev)('import meta url', async () => {
  await expect
    .poll(() => page.textContent('.pong-inline-url'))
    .toMatch(/^(blob|http):/)
})

test.skipIf(isBundledDev)('unicode inlined', async () => {
  await expect
    .poll(() => page.textContent('.pong-inline-unicode'))
    .toMatch('•pong•')
})

test.skipIf(isBundledDev)('shared worker', async () => {
  await expect.poll(() => page.textContent('.tick-count')).toMatch('pong')
})

test.skipIf(isBundledDev)('named shared worker', async () => {
  await expect.poll(() => page.textContent('.tick-count-named')).toMatch('pong')
})

test.skipIf(isBundledDev)('inline shared worker', async () => {
  await expect
    .poll(() => page.textContent('.pong-shared-inline'))
    .toMatch('pong')
})

test.skipIf(isBundledDev)(
  'worker emitted and import.meta.url in nested worker (serve)',
  async () => {
    await expect
      .poll(() => page.textContent('.nested-worker'))
      .toMatch('worker-nested-worker')
    await expect
      .poll(() => page.textContent('.nested-worker-module'))
      .toMatch('sub-worker')
    await expect
      .poll(() => page.textContent('.nested-worker-constructor'))
      .toMatch('"type":"constructor"')
  },
)

test.skipIf(isBundledDev)('deeply nested workers', async () => {
  await expect
    .poll(() => page.textContent('.deeply-nested-worker'))
    .toMatch(/Hello\sfrom\sroot.*\/es\/.+deeply-nested-worker\.js/)
  await expect
    .poll(() => page.textContent('.deeply-nested-second-worker'))
    .toMatch(/Hello\sfrom\ssecond.*\/es\/.+second-worker\.js/)
  await expect
    .poll(() => page.textContent('.deeply-nested-third-worker'))
    .toMatch(/Hello\sfrom\sthird.*\/es\/.+third-worker\.js/)
})

describe.runIf(isBuild)('build', () => {
  test('includes worker entries and chunks in the manifest', () => {
    const assetsDir = path.resolve(testDir, 'dist/es/assets')
    const emittedWorkerFiles = fs
      .readdirSync(assetsDir)
      .filter((file) => /^worker_(?:entry|chunk)-/.test(file))
      .map((file) => `assets/${file}`)

    const manifest = readManifest('es')
    const workerChunks = Object.entries(manifest).filter(
      ([, chunk]) => chunk.isWorker,
    )
    expect(workerChunks.every(([key]) => key.startsWith('_worker_'))).toBe(true)
    expect(workerChunks.map(([, chunk]) => chunk.file).sort()).toStrictEqual(
      emittedWorkerFiles.sort(),
    )

    const workerEntry =
      manifest[
        '_worker_assets/worker_entry-emit-chunk-dynamic-import-worker.js'
      ]
    expect(workerEntry).toMatchObject({
      file: 'assets/worker_entry-emit-chunk-dynamic-import-worker.js',
      isWorker: true,
      isWorkerEntry: true,
      dynamicImports: [expect.stringMatching(/^_worker_/)],
    })
    expect(workerEntry.isEntry).toBeUndefined()
    expect(manifest[workerEntry.dynamicImports![0]]).toMatchObject({
      file: expect.stringMatching(/^assets\/worker_chunk-module0-/),
      isWorker: true,
      isDynamicEntry: true,
    })
    expect(
      manifest['_worker_assets/worker_entry-my-worker.js'].assets,
    ).toStrictEqual([expect.stringMatching(/^assets\/worker_asset-vite-/)])
  })

  // assert correct files
  test('inlined code generation', async () => {
    const assetsDir = path.resolve(testDir, 'dist/es/assets')
    const files = fs.readdirSync(assetsDir)

    // inline-only worker should not be emitted as a separate worker file
    const workerFiles = files.filter((f) => f.startsWith('worker_'))
    for (const file of workerFiles) {
      const fileContent = fs.readFileSync(
        path.resolve(assetsDir, file),
        'utf-8',
      )
      expect(fileContent).not.toContain('my-inline-shared-worker.js')
    }

    const index = files.find((f) => f.includes('main-module'))
    const content = fs.readFileSync(path.resolve(assetsDir, index), 'utf-8')
    const worker = files.find((f) => f.includes('my-worker'))
    const workerContent = fs.readFileSync(
      path.resolve(assetsDir, worker),
      'utf-8',
    )

    // worker should have all imports resolved and no exports
    expect(workerContent).not.toMatch(/import\s*["(]/)
    expect(workerContent).not.toMatch(/\bexport\b/)
    // chunk
    expect(content).toMatch('new Worker(`/es/assets')
    expect(content).toMatch('new SharedWorker(`/es/assets')
    // inlined worker
    expect(content).toMatch(`(self.URL||self.webkitURL).createObjectURL`)
    expect(content).toMatch(`self.Blob`)
    expect(content).toMatch(
      /try\{if\(\w+=\w+&&\(self\.URL\|\|self\.webkitURL\)\.createObjectURL\(\w+\),!\w+\)throw``/,
    )
    // the Blob is created on each call, inside the wrapper (#24386)
    expect(content).toMatch(
      /function \w+\(\w+\)\{let (\w+)=typeof self<`u`&&self\.Blob&&new Blob\(.*?\),\w+;try\{if\(\w+=\1&&/,
    )
    // inlined shared worker
    expect(content).toMatch(
      'return new SharedWorker(`data:text/javascript;charset=utf-8,',
    )
  })

  test('worker emitted and import.meta.url in nested worker (build)', async () => {
    await expect
      .poll(() => page.textContent('.nested-worker-module'))
      .toMatch('"type":"module"')
    await expect
      .poll(() => page.textContent('.nested-worker-constructor'))
      .toMatch('"type":"constructor"')
  })

  test('dead-code-eliminated worker asset is not emitted', () => {
    const assetsDir = path.resolve(testDir, 'dist/es/assets')
    const files = fs.readdirSync(assetsDir)

    // dce-test-importer.js is imported from main-module.js but its export is
    // unused; rolldown tree-shakes the importer, so its `?worker` import
    // should never reach the output bundle.
    expect(files.some((f) => f.includes('dce-test-worker'))).toBe(false)
    // the nested worker is only reachable via the (tree-shaken) parent worker,
    // so it must not be emitted either.
    expect(files.some((f) => f.includes('dce-test-nested-worker'))).toBe(false)

    // This parent worker is live, but the module that references its nested
    // worker is tree-shaken from the parent worker bundle.
    expect(files.some((f) => f.includes('dce-test-live-worker'))).toBe(true)
    expect(files.some((f) => f.includes('dce-test-live-nested-worker'))).toBe(
      false,
    )

    // The importer of this nested worker is tree-shaken from the main bundle,
    // but a live worker still uses it, so the nested worker must be emitted.
    const sharedWorker = files.find((f) => f.includes('dce-test-shared-worker'))
    expect(sharedWorker).toBeDefined()
    const nestedWorker = fs
      .readFileSync(path.resolve(assetsDir, sharedWorker!), 'utf-8')
      .match(/[\w-]*dce-test-shared-nested-worker[\w-]*\.js/)?.[0]
    expect(nestedWorker).toBeDefined()
    expect(files).toContain(nestedWorker)

    // sanity: the worker we DO use is still emitted (`my-worker`).
    expect(files.some((f) => f.includes('my-worker'))).toBe(true)
  })
})

test.skipIf(isBundledDev)('module worker', async () => {
  await expect
    .poll(() => page.textContent('.worker-import-meta-url'))
    .toMatch('A string')
  await expect
    .poll(() => page.textContent('.worker-import-meta-url-resolve'))
    .toMatch('A string')
  await expect
    .poll(() => page.textContent('.worker-import-meta-url-without-extension'))
    .toMatch('A string')
  await expect
    .poll(() => page.textContent('.shared-worker-import-meta-url'))
    .toMatch('A string')
})

test.skipIf(isBundledDev)('classic worker', async () => {
  await expect
    .poll(() => page.textContent('.classic-worker'))
    .toMatch('A classic')
  if (!isBuild) {
    await expect
      .poll(() => page.textContent('.classic-worker-import'))
      .toMatch('[success] classic-esm')
  }
  await expect
    .poll(() => page.textContent('.classic-shared-worker'))
    .toMatch('A classic')
})

test.skipIf(isBundledDev)('emit chunk', async () => {
  await expect
    .poll(() => page.textContent('.emit-chunk-worker'))
    .toMatch(
      '["A string",{"type":"emit-chunk-sub-worker","data":"A string"},{"type":"module-and-worker:worker","data":"A string"},{"type":"module-and-worker:module","data":"module and worker"},{"type":"emit-chunk-sub-worker","data":{"module":"module and worker","msg1":"module1","msg2":"module2","msg3":"module3"}}]',
    )
  await expect
    .poll(() => page.textContent('.emit-chunk-dynamic-import-worker'))
    .toMatch('"A stringmodule1/es/"')
})

test.skipIf(isBundledDev)('url query worker', async () => {
  await expect
    .poll(() => page.textContent('.simple-worker-url'))
    .toMatch('Hello from simple worker!')
})

test.skipIf(isBundledDev)('import.meta.glob in worker', async () => {
  await expect
    .poll(() => page.textContent('.importMetaGlob-worker'))
    .toMatch('["')
})

test.skipIf(isBundledDev)('import.meta.glob with eager in worker', async () => {
  await expect
    .poll(() => page.textContent('.importMetaGlobEager-worker'))
    .toMatch('["')
})

test.runIf(isBuild)('require json in worker', async () => {
  await expect
    .poll(() => page.textContent('.worker-require-json'))
    .toMatch('[{"name":"a"},{"name":"b"}]')
})

test.skipIf(isBundledDev)('self reference worker', async () => {
  await expect
    .poll(() => page.textContent('.self-reference-worker'))
    .toMatch('pong: main\npong: nested\n')
})

test.skipIf(isBundledDev)('self reference url worker', async () => {
  await expect
    .poll(() => page.textContent('.self-reference-url-worker'))
    .toMatch('pong: main\npong: nested\n')
})
