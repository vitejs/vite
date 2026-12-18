import type { OutputAsset, OutputChunk } from 'rolldown'
import { describe, expect, test } from 'vitest'
import { MemoryFiles, PendingReloads, RetainedBuilds } from '../bundledDev'

describe('PendingReloads', () => {
  // The engine reloads every page when the graph is built from scratch, for
  // example after a tsconfig edit. That reload sends no push. Until a later
  // push makes a page ask the server (and get a reload), only this request
  // replaces the page.
  test('a reload of every page waits for a build that succeeds', () => {
    const reloads = new PendingReloads()
    reloads.requestAll()
    expect(reloads.buildEnded(true)).toBe(false)
    expect(reloads.buildEnded(true)).toBe(false)
    expect(reloads.buildEnded(false)).toBe(true)
    expect(reloads.buildEnded(false)).toBe(false)
  })

  test('client reloads wait for a build that succeeds', () => {
    const reloads = new PendingReloads()
    reloads.requestClient('a')
    reloads.requestClient('b')
    reloads.buildEnded(true)
    expect(reloads.takeClients()).toStrictEqual([])
    expect(reloads.hasClients).toBe(true)
    reloads.buildEnded(false)
    expect(reloads.takeClients()).toStrictEqual(['a', 'b'])
    expect(reloads.hasClients).toBe(false)
    expect(reloads.takeClients()).toStrictEqual([])
  })

  test('a client that left gets no reload', () => {
    const reloads = new PendingReloads()
    reloads.requestClient('a')
    reloads.requestClient('b')
    reloads.dropClient('a')
    expect(reloads.takeClients()).toStrictEqual(['b'])
  })

  test('client reloads and the reload of every page are separate', () => {
    const reloads = new PendingReloads()
    reloads.requestClient('a')
    expect(reloads.buildEnded(false)).toBe(false)
    expect(reloads.hasClients).toBe(true)
    reloads.requestAll()
    expect(reloads.takeClients()).toStrictEqual(['a'])
    expect(reloads.buildEnded(false)).toBe(true)
  })

  test('the reload of every page takes the client reloads too', () => {
    const reloads = new PendingReloads()
    reloads.requestClient('a')
    reloads.requestAll()
    expect(reloads.buildEnded(false)).toBe(true)
    expect(reloads.hasClients).toBe(false)
    expect(reloads.takeClients()).toStrictEqual([])
  })
})

const chunk = (fileName: string, moduleIds = [fileName]) =>
  ({
    type: 'chunk',
    fileName,
    moduleIds,
    sourcemapFileName: null,
  }) as unknown as OutputChunk
const asset = (fileName: string) =>
  ({ type: 'asset', fileName }) as unknown as OutputAsset

function setup() {
  const files = new MemoryFiles()
  const retained = new RetainedBuilds(files)
  /** stores a build's files as BundledDev does, then records the build */
  const build = (...output: (OutputChunk | OutputAsset)[]) => {
    for (const file of output) files.set(file.fileName, { source: file.type })
    retained.add(output)
  }
  return { files, retained, build }
}

describe('RetainedBuilds', () => {
  test('keeps a chunk name that a later asset reuses', () => {
    const { files, build } = setup()
    build(chunk('a.js'))
    build(asset('a.js'))
    build(chunk('b.js'))
    expect(files.get('a.js')?.source).toBe('asset')
  })

  test('keeps prebuilt chunks, which Rolldown sends only once', () => {
    const { files, build } = setup()
    build(chunk('prebuilt.js', []))
    build(chunk('b.js'))
    build(chunk('c.js'))
    expect(files.has('prebuilt.js')).toBe(true)
  })

  test('pins the build after a client connects, but not later ones', () => {
    const { files, retained, build } = setup()
    build(chunk('a.js'))
    retained.pin('client')
    // the page's entry may come from this build
    build(chunk('b.js'))
    build(chunk('c.js'))
    build(chunk('d.js'))
    build(chunk('e.js'))
    expect({
      a: files.has('a.js'),
      b: files.has('b.js'),
      c: files.has('c.js'),
    }).toStrictEqual({ a: true, b: true, c: false })
  })

  test('pins the first build for a client that connects before it', () => {
    const { files, retained, build } = setup()
    retained.pin('early')
    build(chunk('a.js'))
    build(chunk('b.js'))
    build(chunk('c.js'))
    build(chunk('d.js'))
    expect({ a: files.has('a.js'), b: files.has('b.js') }).toStrictEqual({
      a: true,
      b: false,
    })
  })

  test('keeps the first pins on a repeated hello', () => {
    const { files, retained, build } = setup()
    build(chunk('a.js'))
    retained.pin('client')
    build(chunk('b.js'))
    retained.pin('client')
    build(chunk('c.js'))
    build(chunk('d.js'))
    build(chunk('e.js'))
    expect(files.has('c.js')).toBe(false)
  })

  test('releases pinned builds once their client disconnects', () => {
    const { files, retained, build } = setup()
    build(chunk('a.js'))
    retained.pin('client')
    build(chunk('b.js'))
    build(chunk('c.js'))
    expect(files.has('a.js')).toBe(true)
    retained.unpin('client')
    expect(files.has('a.js')).toBe(false)
  })
})
