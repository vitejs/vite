import { describe, expect, test, vi } from 'vitest'
import {
  SendBeforeConnectError,
  createWebSocketModuleRunnerTransport,
  normalizeModuleRunnerTransport,
} from '../moduleRunnerTransport'
import { promiseWithResolvers } from '../utils'

describe('normalizeModuleRunnerTransport', () => {
  test('allows reconnecting after a failed connect()', async () => {
    let attempts = 0
    const send = vi.fn()
    const transport = normalizeModuleRunnerTransport({
      async connect() {
        attempts++
        if (attempts === 1) {
          throw new Error('initial failure')
        }
      },
      send,
    })

    await expect(transport.connect!()).rejects.toThrow('initial failure')
    await expect(transport.send({ type: 'full-reload' })).rejects.toThrow(
      SendBeforeConnectError,
    )

    await expect(transport.connect!()).resolves.toBeUndefined()
    await transport.send({ type: 'full-reload' })
    expect(attempts).toBe(2)
    expect(send).toHaveBeenCalledTimes(1)
  })

  test('disconnects when disconnect() is called while connect() is pending', async () => {
    const pendingConnect = promiseWithResolvers<void>()
    const disconnect = vi.fn()
    const transport = normalizeModuleRunnerTransport({
      connect: () => pendingConnect.promise,
      disconnect,
      send: vi.fn(),
    })

    const connectPromise = transport.connect!()
    const disconnectPromise = transport.disconnect!()

    pendingConnect.resolve()
    await Promise.all([connectPromise, disconnectPromise])

    expect(disconnect).toHaveBeenCalledTimes(1)
    await expect(transport.send({ type: 'full-reload' })).rejects.toThrow(
      SendBeforeConnectError,
    )
  })

  test('does not call underlying disconnect() if pending connect() rejects', async () => {
    const pendingConnect = promiseWithResolvers<void>()
    const disconnect = vi.fn()
    const transport = normalizeModuleRunnerTransport({
      connect: () => pendingConnect.promise,
      disconnect,
      send: vi.fn(),
    })

    const connectPromise = transport.connect!()
    const disconnectPromise = transport.disconnect!()

    pendingConnect.reject(new Error('connect failed'))
    await expect(connectPromise).rejects.toThrow('connect failed')
    await expect(disconnectPromise).resolves.toBeUndefined()
    expect(disconnect).not.toHaveBeenCalled()
  })

  test('clears pending invoke timeout timers on disconnect()', async () => {
    vi.useFakeTimers()
    try {
      const transport = normalizeModuleRunnerTransport({
        connect: vi.fn(),
        disconnect: vi.fn(),
        send: vi.fn(),
        timeout: 5000,
      })

      await transport.connect!()
      const invokePromise = transport.invoke('getBuiltins', [])
      expect(vi.getTimerCount()).toBe(1)

      await transport.disconnect!()
      await expect(invokePromise).rejects.toThrow('transport was disconnected')
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('createWebSocketModuleRunnerTransport', () => {
  function createMockSocket(initialReadyState: number) {
    const target = new EventTarget()
    return Object.assign(target, {
      OPEN: 1,
      CONNECTING: 0,
      CLOSED: 3,
      readyState: initialReadyState,
      send: vi.fn(),
      close: vi.fn(),
    }) as unknown as WebSocket & {
      readyState: number
      send: ReturnType<typeof vi.fn>
    }
  }

  test('clears ping interval when socket closes unexpectedly', async () => {
    vi.useFakeTimers()
    try {
      const socket = createMockSocket(0)
      const transport = createWebSocketModuleRunnerTransport({
        createConnection: () => socket,
        pingInterval: 1000,
      })
      const onMessage = vi.fn()
      const onDisconnection = vi.fn()

      const connectPromise = transport.connect({ onMessage, onDisconnection })
      socket.readyState = 1
      socket.dispatchEvent(new Event('open'))
      await connectPromise

      expect(vi.getTimerCount()).toBe(1)

      socket.readyState = 3
      socket.dispatchEvent(new Event('close'))

      expect(onDisconnection).toHaveBeenCalledTimes(1)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  test('handles close event when socket is already OPEN on connect()', async () => {
    vi.useFakeTimers()
    try {
      const socket = createMockSocket(1)
      const transport = createWebSocketModuleRunnerTransport({
        createConnection: () => socket,
        pingInterval: 1000,
      })
      const onMessage = vi.fn()
      const onDisconnection = vi.fn()

      await transport.connect({ onMessage, onDisconnection })
      expect(vi.getTimerCount()).toBe(1)

      socket.readyState = 3
      socket.dispatchEvent(new Event('close'))

      expect(onDisconnection).toHaveBeenCalledTimes(1)
      expect(onMessage).toHaveBeenCalledWith({
        type: 'custom',
        event: 'vite:ws:disconnect',
        data: { webSocket: socket },
      })
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })
})
