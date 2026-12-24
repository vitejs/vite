import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, test } from 'vitest'
import type { ResolvedConfig } from '../../../config'
import { createLogger } from '../../../logger'
import { type ProxyOptions, proxyMiddleware } from '../proxy'

describe('proxyMiddleware WebSocket object targets', () => {
  const servers: http.Server[] = []

  afterEach(async () => {
    await Promise.all(
      servers.splice(0).map(
        (server) =>
          new Promise<void>((resolve) => {
            server.close(() => resolve())
            server.closeAllConnections?.()
          }),
      ),
    )
  })

  async function startProxyUpgradeTest(
    createProxyOptions: (backendPort: number) => ProxyOptions,
  ) {
    let receivedOrigin: string | undefined

    const backend = http.createServer()
    backend.on('upgrade', (req, socket) => {
      receivedOrigin = req.headers.origin
      socket.end(
        'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n',
      )
    })
    servers.push(backend)
    await new Promise<void>((resolve) =>
      backend.listen(0, '127.0.0.1', resolve),
    )
    const backendPort = (backend.address() as AddressInfo).port

    const frontend = http.createServer()
    servers.push(frontend)
    proxyMiddleware(frontend, { '/ws': createProxyOptions(backendPort) }, {
      logger: createLogger('silent'),
    } as ResolvedConfig)
    await new Promise<void>((resolve) =>
      frontend.listen(0, '127.0.0.1', resolve),
    )
    const frontendPort = (frontend.address() as AddressInfo).port

    await new Promise<void>((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port: frontendPort,
        path: '/ws',
        headers: {
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          Origin: 'http://client.example.test',
        },
      })
      req.setTimeout(2000, () => {
        req.destroy(new Error('Upgrade request timed out'))
      })
      req.on('upgrade', (_res, socket) => {
        socket.end()
        resolve()
      })
      req.on('error', reject)
      req.end()
    })

    return { backendPort, receivedOrigin }
  }

  test('rewrites Origin using hostname and port for object targets', async () => {
    const { backendPort, receivedOrigin } = await startProxyUpgradeTest(
      (port) => ({
        target: { protocol: 'http:', hostname: '127.0.0.1', port },
        ws: true,
        rewriteWsOrigin: true,
      }),
    )

    expect(receivedOrigin).toBe(`http://127.0.0.1:${backendPort}`)
  })

  test('includes port when object target specifies host without port', async () => {
    const { backendPort, receivedOrigin } = await startProxyUpgradeTest(
      (port) => ({
        target: { protocol: 'http:', host: '127.0.0.1', port },
        ws: true,
        rewriteWsOrigin: true,
      }),
    )

    expect(receivedOrigin).toBe(`http://127.0.0.1:${backendPort}`)
  })

  test('detects ws: protocol on object targets without explicit ws: true', async () => {
    const { backendPort, receivedOrigin } = await startProxyUpgradeTest(
      (port) => ({
        target: { protocol: 'ws:', hostname: '127.0.0.1', port },
        rewriteWsOrigin: true,
      }),
    )

    expect(receivedOrigin).toBe(`ws://127.0.0.1:${backendPort}`)
  })

  test('strips path from string targets when rewriting Origin', async () => {
    const { backendPort, receivedOrigin } = await startProxyUpgradeTest(
      (port) => ({
        target: `http://127.0.0.1:${port}/api`,
        ws: true,
        rewriteWsOrigin: true,
      }),
    )

    expect(receivedOrigin).toBe(`http://127.0.0.1:${backendPort}`)
  })
})
