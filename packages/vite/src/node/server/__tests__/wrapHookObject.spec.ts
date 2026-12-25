import { resolve } from 'node:path'
import { describe, expect, onTestFinished, test } from 'vitest'
import { createTestServer } from '../../__tests__/testUtils'

const dirname = import.meta.dirname

describe('wrapHookObject', () => {
  const cases = [
    [false, 'delete'],
    [false, 'assign'],
    [true, 'delete'],
    [true, 'assign'],
  ] as const

  for (const [bundledDev, mode] of cases) {
    test(`allows ${mode === 'delete' ? 'deleting' : 'reassigning'} hook filter and order in options (bundledDev=${bundledDev}, mode=${mode})`, async () => {
      const virtualId = 'virtual:pwa-register'
      const resolvedVirtualId = `\0${virtualId}`

      const pwaLikePlugin: any = {
        name: 'pwa-like-options-hook-mutation',
        apply: 'serve',
        options() {
          if (mode === 'delete') {
            delete pwaLikePlugin.resolveId.filter
            delete pwaLikePlugin.resolveId.order
            delete pwaLikePlugin.load.filter
            delete pwaLikePlugin.load.order
          } else {
            pwaLikePlugin.resolveId.filter = undefined
            pwaLikePlugin.resolveId.order = 'pre'
            pwaLikePlugin.load.filter = undefined
            pwaLikePlugin.load.order = 'pre'
          }
        },
        resolveId: {
          order: 'post',
          filter: { id: /^virtual:pwa-register$/ },
          handler(id: string) {
            if (id === virtualId) return resolvedVirtualId
          },
        },
        load: {
          order: 'post',
          filter: { id: /^\0virtual:pwa-register$/ },
          handler(id: string) {
            if (id === resolvedVirtualId) return `export const reg = 'ok'`
          },
        },
      }

      const server = await createTestServer({
        root: resolve(dirname, '../../__tests__/packages/build-project'),
        configFile: false,
        logLevel: 'silent',
        server: { middlewareMode: true },
        experimental: { bundledDev },
        plugins: [pwaLikePlugin],
      })
      onTestFinished(() => server.close())

      const virtualRes = await server.transformRequest(virtualId)
      expect(virtualRes?.code).toContain('ok')

      if (mode === 'delete') {
        expect('filter' in pwaLikePlugin.resolveId).toBe(false)
        expect('order' in pwaLikePlugin.resolveId).toBe(false)
        expect('filter' in pwaLikePlugin.load).toBe(false)
        expect('order' in pwaLikePlugin.load).toBe(false)
      } else {
        expect(pwaLikePlugin.resolveId.filter).toBeUndefined()
        expect(pwaLikePlugin.resolveId.order).toBe('pre')
        expect(pwaLikePlugin.load.filter).toBeUndefined()
        expect(pwaLikePlugin.load.order).toBe('pre')
      }
    })
  }
})
