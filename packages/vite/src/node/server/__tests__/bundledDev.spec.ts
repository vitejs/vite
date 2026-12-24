import { describe, expect, test, vi } from 'vitest'
import { PendingReloads } from '../bundledDev'

describe('PendingReloads', () => {
  const clientA = { send: vi.fn() }
  const clientB = { send: vi.fn() }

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
    reloads.requestClient(clientA)
    reloads.requestClient(clientB)
    reloads.buildEnded(true)
    expect(reloads.takeClients()).toStrictEqual([])
    expect(reloads.hasClients).toBe(true)
    reloads.buildEnded(false)
    expect(reloads.takeClients()).toStrictEqual([clientA, clientB])
    expect(reloads.hasClients).toBe(false)
    expect(reloads.takeClients()).toStrictEqual([])
  })

  test('a client that left gets no reload', () => {
    const reloads = new PendingReloads()
    reloads.requestClient(clientA)
    reloads.requestClient(clientB)
    reloads.dropClient(clientA)
    expect(reloads.takeClients()).toStrictEqual([clientB])
  })

  test('client reloads and the reload of every page are separate', () => {
    const reloads = new PendingReloads()
    reloads.requestClient(clientA)
    expect(reloads.buildEnded(false)).toBe(false)
    expect(reloads.hasClients).toBe(true)
    reloads.requestAll()
    expect(reloads.takeClients()).toStrictEqual([clientA])
    expect(reloads.buildEnded(false)).toBe(true)
  })

  test('the reload of every page takes the client reloads too', () => {
    const reloads = new PendingReloads()
    reloads.requestClient(clientA)
    reloads.requestAll()
    expect(reloads.buildEnded(false)).toBe(true)
    expect(reloads.hasClients).toBe(false)
    expect(reloads.takeClients()).toStrictEqual([])
  })
})
