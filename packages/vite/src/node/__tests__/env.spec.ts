import { join } from 'node:path'
import debug from 'obug'
import { describe, expect, test, vi } from 'vitest'
import { loadEnv } from '../env'

const dirname = import.meta.dirname

describe('loadEnv', () => {
  test('basic', () => {
    expect(loadEnv('development', join(dirname, './env')))
      .toMatchInlineSnapshot(`
        {
          "VITE_APP_BASE_ROUTE": "/",
          "VITE_APP_BASE_URL": "/",
          "VITE_ENV1": "ENV1",
          "VITE_ENV2": "ENV2",
          "VITE_ENV3": "ENV3",
        }
      `)
  })

  test('specific prefix', () => {
    expect(loadEnv('development', join(dirname, './env'), 'VVITE'))
      .toMatchInlineSnapshot(`
        {
          "VVITE_A": "A",
          "VVITE_B": "B",
        }
      `)
  })

  test('override', () => {
    expect(loadEnv('production', join(dirname, './env')))
      .toMatchInlineSnapshot(`
        {
          "VITE_APP_BASE_ROUTE": "/app/",
          "VITE_APP_BASE_URL": "/app/",
        }
      `)
  })

  test('override 2', () => {
    expect(loadEnv('development2', join(dirname, './env')))
      .toMatchInlineSnapshot(`
        {
          "VITE_APP_BASE_ROUTE": "source",
          "VITE_APP_BASE_URL": "source",
          "VITE_SOURCE": "source",
        }
      `)
  })

  test('VITE_USER_NODE_ENV', () => {
    loadEnv('development', join(dirname, './env'))
    expect(process.env.VITE_USER_NODE_ENV).toBeUndefined()
  })

  test('VITE_USER_NODE_ENV for dev behaviour in build', () => {
    const _nodeEnv = process.env.NODE_ENV
    process.env.NODE_ENV = 'production'
    loadEnv('testing', join(dirname, './env'))
    expect(process.env.VITE_USER_NODE_ENV).toBe('development')
    process.env.NODE_ENV = _nodeEnv
  })

  test('Already exists VITE_USER_NODE_ENV', () => {
    process.env.VITE_USER_NODE_ENV = 'test'
    loadEnv('development', join(dirname, './env'))
    expect(process.env.VITE_USER_NODE_ENV).toBe('test')
  })

  test('prioritize existing process.env', () => {
    process.env.VITE_ENV_TEST_ENV = 'EXIST'
    expect(loadEnv('existing', join(dirname, './env'))).toMatchInlineSnapshot(`
        {
          "VITE_APP_BASE_ROUTE": "/",
          "VITE_APP_BASE_URL": "/",
          "VITE_ENV_TEST_ENV": "EXIST",
          "VITE_USER_NODE_ENV": "test",
        }
      `)
  })

  describe('vite:env debug logging', () => {
    async function runWithDebug(
      fn: (loadEnvFn: typeof loadEnv) => void,
    ): Promise<string> {
      const prevNamespaces = debug.disable()
      const chunks: string[] = []
      const stderrSpy = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation((chunk) => {
          chunks.push(
            typeof chunk === 'string'
              ? chunk
              : Buffer.from(chunk).toString('utf-8'),
          )
          return true
        })

      try {
        debug.enable('vite:env')
        vi.resetModules()
        const { loadEnv: debugLoadEnv } = await import('../env')
        fn(debugLoadEnv)
      } finally {
        stderrSpy.mockRestore()
        if (prevNamespaces) {
          debug.enable(prevNamespaces)
        } else {
          debug.disable()
        }
        vi.resetModules()
      }

      return chunks.join('')
    }

    test('logs only env keys and does not leak values with empty prefix', async () => {
      process.env.TEST_LOAD_ENV_SECRET = 'super-secret-unprefixed-value'
      try {
        let env: Record<string, string> = {}
        const output = await runWithDebug((debugLoadEnv) => {
          env = debugLoadEnv('development', join(dirname, './env'), '')
        })

        expect(env.TEST_LOAD_ENV_SECRET).toBe('super-secret-unprefixed-value')
        expect(env.VITE_ENV1).toBe('ENV1')
        expect(env.VVITE_A).toBe('A')
        expect(output).toContain('using resolved env keys:')
        const resolvedLog = output.slice(
          output.indexOf('using resolved env keys:'),
        )
        expect(resolvedLog).toContain('VITE_ENV1')
        expect(resolvedLog).toContain('VVITE_A')
        expect(output).not.toContain('super-secret-unprefixed-value')
      } finally {
        delete process.env.TEST_LOAD_ENV_SECRET
      }
    })

    test('logs only env keys and does not leak values with default prefix', async () => {
      process.env.VITE_DEBUG_TEST_KEY = 'prefixed-secret-value'
      try {
        let env: Record<string, string> = {}
        const output = await runWithDebug((debugLoadEnv) => {
          env = debugLoadEnv('production', join(dirname, './env'))
        })

        expect(env.VITE_DEBUG_TEST_KEY).toBe('prefixed-secret-value')
        expect(env.VITE_APP_BASE_ROUTE).toBe('/app/')
        expect(output).toContain('using resolved env keys:')
        const resolvedLog = output.slice(
          output.indexOf('using resolved env keys:'),
        )
        expect(resolvedLog).toContain('VITE_APP_BASE_ROUTE')
        expect(resolvedLog).toContain('VITE_DEBUG_TEST_KEY')
        expect(resolvedLog).not.toContain('/app/')
        expect(output).not.toContain('prefixed-secret-value')
      } finally {
        delete process.env.VITE_DEBUG_TEST_KEY
      }
    })

    test('logs only env keys and does not leak values with custom prefix', async () => {
      process.env.SERVER_DEBUG_TEST_SECRET = 'server-secret-value'
      try {
        let env: Record<string, string> = {}
        const output = await runWithDebug((debugLoadEnv) => {
          env = debugLoadEnv('development', join(dirname, './env'), 'SERVER_')
        })

        expect(env.SERVER_DEBUG_TEST_SECRET).toBe('server-secret-value')
        expect(output).toContain('using resolved env keys:')
        const resolvedLog = output.slice(
          output.indexOf('using resolved env keys:'),
        )
        expect(resolvedLog).toContain('SERVER_DEBUG_TEST_SECRET')
        expect(output).not.toContain('server-secret-value')
      } finally {
        delete process.env.SERVER_DEBUG_TEST_SECRET
      }
    })
  })
})
