import { describe, expect, test, vi } from 'vitest'
import {
  SendBeforeConnectError,
  normalizeModuleRunnerTransport,
} from '../moduleRunnerTransport'

describe('normalizeModuleRunnerTransport', () => {
  test('throws SendBeforeConnectError when send is called before initial connect', async () => {
    const send = vi.fn()
    const transport = normalizeModuleRunnerTransport({
      connect: vi.fn(),
      send,
    })

    await expect(
      transport.send({ type: 'custom', event: 'test', data: 1 }),
    ).rejects.toBeInstanceOf(SendBeforeConnectError)
    expect(send).not.toHaveBeenCalled()
  })

  test('ignores send after disconnection instead of throwing SendBeforeConnectError', async () => {
    const send = vi.fn()
    let triggerDisconnection: (() => void) | undefined
    const transport = normalizeModuleRunnerTransport({
      connect({ onDisconnection }) {
        triggerDisconnection = onDisconnection
      },
      send,
    })

    await transport.connect!()
    await transport.send({ type: 'custom', event: 'before', data: 1 })
    expect(send).toHaveBeenCalledTimes(1)

    triggerDisconnection!()
    await expect(
      transport.send({ type: 'custom', event: 'after-disconnect', data: 2 }),
    ).resolves.toBeUndefined()
    expect(send).toHaveBeenCalledTimes(1)

    // Reconnecting resumes delivery
    await transport.connect!()
    await transport.send({ type: 'custom', event: 'reconnected', data: 3 })
    expect(send).toHaveBeenCalledTimes(2)
  })

  test('ignores send after explicit disconnect', async () => {
    const send = vi.fn()
    const transport = normalizeModuleRunnerTransport({
      connect: vi.fn(),
      disconnect: vi.fn(),
      send,
    })

    await transport.connect!()
    await transport.disconnect!()
    await expect(
      transport.send({ type: 'custom', event: 'after-close', data: 1 }),
    ).resolves.toBeUndefined()
    expect(send).not.toHaveBeenCalled()
  })
})
