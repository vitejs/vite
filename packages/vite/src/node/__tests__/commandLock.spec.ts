import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, onTestFinished, test as baseTest, vi } from 'vitest'
import { createCommandLock } from '../commandLock'
import { resolveConfig } from '../config'
import type { InlineConfig, ResolvedConfig } from '../config'
import * as processStartTime from '../processStartTime'
import { getHash } from '../utils'

const test = baseTest.extend<{
  tempDir: string
  config: ResolvedConfig
  lockDir: string
}>({
  // eslint-disable-next-line no-empty-pattern -- Vitest requires fixture dependencies to be destructured.
  tempDir: async ({}, use) => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vite-command-lock-'))
    const spy = vi
      .spyOn(processStartTime, 'getProcessStartTime')
      .mockResolvedValue('current-start')
    try {
      await use(tempDir)
    } finally {
      spy.mockRestore()
      fs.rmSync(tempDir, { recursive: true, force: true })
    }
  },
  config: async ({ tempDir }, use) => {
    await use(await createConfig(tempDir))
  },
  lockDir: async ({ config }, use) => {
    await use(path.join(config.cacheDir, 'lock'))
  },
})

function createConfig(root: string, overrides: InlineConfig = {}) {
  return resolveConfig(
    { root, configFile: false, logLevel: 'silent', ...overrides },
    'serve',
  )
}

function writeExistingLock(
  config: ResolvedConfig,
  startTime?: string,
  pid = process.ppid,
  outDir?: string,
) {
  const lockDir = path.join(config.cacheDir, 'lock')
  fs.mkdirSync(lockDir, { recursive: true })
  const lockPath = path.join(lockDir, 'existing.json')
  fs.writeFileSync(
    lockPath,
    JSON.stringify({
      command: 'build',
      root: config.root,
      configFile: config.configFile ?? null,
      mode: config.mode,
      pid,
      startTime,
      urls: null,
      outDir,
    }),
  )
  return lockPath
}

describe('command lock', () => {
  test('writes a content-addressed record and releases it', async ({
    config,
    lockDir,
  }) => {
    const urls = {
      local: ['http://localhost:4173/'],
      network: ['http://192.168.1.10:4173/'],
    }
    const lock = await createCommandLock(config, 'preview', urls)
    onTestFinished(() => lock.release())

    const files = fs.readdirSync(lockDir)
    expect(files).toHaveLength(1)

    const content = fs.readFileSync(path.join(lockDir, files[0]), 'utf8')
    expect(files[0]).toBe(`${getHash(content, 16)}.json`)
    expect(JSON.parse(content)).toStrictEqual({
      command: 'preview',
      root: config.root,
      configFile: null,
      mode: 'development',
      pid: process.pid,
      startTime: 'current-start',
      urls,
    })

    lock.release()
    expect(fs.readdirSync(lockDir)).toStrictEqual([])
  })

  test('ignores malformed records', async ({ config, lockDir }) => {
    fs.mkdirSync(lockDir, { recursive: true })
    fs.writeFileSync(path.join(lockDir, 'malformed.json'), '{')

    const lock = await createCommandLock(config, 'build', null)
    onTestFinished(() => lock.release())

    const files = fs.readdirSync(lockDir)
    expect(files).toHaveLength(2)
    expect(files).toContain('malformed.json')
  })

  test('continues when the lock directory cannot be created', async ({
    tempDir,
  }) => {
    const cacheDir = path.join(tempDir, 'cache-file')
    fs.writeFileSync(cacheDir, '')
    const lock = await createCommandLock(
      await createConfig(tempDir, { cacheDir }),
      'build',
      null,
    )
    onTestFinished(() => lock.release())
    expect(fs.existsSync(path.join(cacheDir, 'lock'))).toBe(false)
  })

  for (const startTime of ['current-start', 'previous-start', undefined]) {
    test(`handles the current PID with recorded start time ${startTime}`, async ({
      config,
    }) => {
      const lockPath = writeExistingLock(config, startTime, process.pid)
      const lock = await createCommandLock(config, 'build', null)
      onTestFinished(() => lock.release())
      expect(fs.existsSync(lockPath)).toBe(startTime !== 'previous-start')
      expect(
        processStartTime.getProcessStartTime,
      ).toHaveBeenCalledExactlyOnceWith(process.pid)
    })
  }

  for (const actualStartTime of ['recorded-start', 'reused-start', undefined]) {
    test(`validates another live PID with actual start time ${actualStartTime}`, async ({
      config,
    }) => {
      vi.mocked(processStartTime.getProcessStartTime).mockImplementation(
        async (pid) =>
          pid === process.pid ? 'current-start' : actualStartTime,
      )
      const lockPath = writeExistingLock(config, 'recorded-start')
      const result = createCommandLock(config, 'build', null)
      if (actualStartTime === 'reused-start') {
        const lock = await result
        onTestFinished(() => lock.release())
        expect(fs.existsSync(lockPath)).toBe(false)
      } else {
        await expect(result).rejects.toThrow('Found another Vite build process')
        expect(fs.existsSync(lockPath)).toBe(true)
      }
      expect(processStartTime.getProcessStartTime).toHaveBeenCalledWith(
        process.ppid,
      )
    })
  }

  test('checks a live PID without a recorded start time using liveness alone', async ({
    config,
  }) => {
    writeExistingLock(config)
    await expect(createCommandLock(config, 'build', null)).rejects.toThrow(
      'Found another Vite build process',
    )
    expect(
      processStartTime.getProcessStartTime,
    ).toHaveBeenCalledExactlyOnceWith(process.pid)
  })

  // Simulates a PID reused by a privileged process: process.kill(pid, 0) throws EPERM.
  function mockEpermPid(pid: number) {
    const spy = vi.spyOn(process, 'kill').mockImplementation(((
      target: number,
      signal?: string | number,
    ) => {
      if (target === pid && signal === 0) {
        const error = new Error('kill EPERM') as NodeJS.ErrnoException
        error.code = 'EPERM'
        throw error
      }
      return true
    }) as typeof process.kill)
    onTestFinished(() => spy.mockRestore())
  }

  const epermPid = 43219876

  test('discards a stale lock when an inaccessible process has an unreadable start time', async ({
    config,
  }) => {
    mockEpermPid(epermPid)
    vi.mocked(processStartTime.getProcessStartTime).mockImplementation(
      async (pid) => (pid === process.pid ? 'current-start' : undefined),
    )
    const lockPath = writeExistingLock(config, 'recorded-start', epermPid)
    const lock = await createCommandLock(config, 'build', null)
    onTestFinished(() => lock.release())
    expect(fs.existsSync(lockPath)).toBe(false)
  })

  test('discards a stale lock when an inaccessible process has a different start time', async ({
    config,
  }) => {
    mockEpermPid(epermPid)
    vi.mocked(processStartTime.getProcessStartTime).mockImplementation(
      async (pid) => (pid === process.pid ? 'current-start' : 'reused-start'),
    )
    const lockPath = writeExistingLock(config, 'recorded-start', epermPid)
    const lock = await createCommandLock(config, 'build', null)
    onTestFinished(() => lock.release())
    expect(fs.existsSync(lockPath)).toBe(false)
  })

  test('discards a stale lock without a start time held by an inaccessible process', async ({
    config,
  }) => {
    mockEpermPid(epermPid)
    const lockPath = writeExistingLock(config, undefined, epermPid)
    const lock = await createCommandLock(config, 'build', null)
    onTestFinished(() => lock.release())
    expect(fs.existsSync(lockPath)).toBe(false)
  })

  test('rejects when an inaccessible process start time matches the record', async ({
    config,
  }) => {
    mockEpermPid(epermPid)
    vi.mocked(processStartTime.getProcessStartTime).mockImplementation(
      async (pid) => (pid === process.pid ? 'current-start' : 'recorded-start'),
    )
    const lockPath = writeExistingLock(config, 'recorded-start', epermPid)
    await expect(createCommandLock(config, 'build', null)).rejects.toThrow(
      'Found another Vite build process',
    )
    expect(fs.existsSync(lockPath)).toBe(true)
  })

  test('publishes a lock when the current start time cannot be read', async ({
    config,
    lockDir,
  }) => {
    vi.mocked(processStartTime.getProcessStartTime).mockResolvedValue(undefined)
    const lock = await createCommandLock(config, 'build', null)
    onTestFinished(() => lock.release())
    const files = fs.readdirSync(lockDir)
    expect(files).toHaveLength(1)
    const record = JSON.parse(
      fs.readFileSync(path.join(lockDir, files[0]), 'utf8'),
    )
    expect(record.pid).toBe(process.pid)
    expect(record.startTime).toBeUndefined()
  })

  test('records the resolved outDir for builds', async ({
    config,
    lockDir,
  }) => {
    const lock = await createCommandLock(config, 'build', null)
    onTestFinished(() => lock.release())
    const files = fs.readdirSync(lockDir)
    const record = JSON.parse(
      fs.readFileSync(path.join(lockDir, files[0]), 'utf8'),
    )
    expect(record.outDir).toBe(path.resolve(config.root, 'dist'))
  })

  test('allows a parallel build into a different outDir', async ({
    tempDir,
  }) => {
    const clientConfig = await createConfig(tempDir, {
      build: { outDir: 'dist/client' },
    })
    writeExistingLock(
      clientConfig,
      undefined,
      undefined,
      path.resolve(tempDir, 'dist/client'),
    )
    const serverConfig = await createConfig(tempDir, {
      build: { outDir: 'dist/server' },
    })
    const lock = await createCommandLock(serverConfig, 'build', null)
    onTestFinished(() => lock.release())
  })

  test('checks a parallel build into the same outDir', async ({ config }) => {
    writeExistingLock(
      config,
      undefined,
      undefined,
      path.resolve(config.root, 'dist'),
    )
    await expect(createCommandLock(config, 'build', null)).rejects.toThrow(
      'Found another Vite build process',
    )
  })

  test('checks for duplicates when the current start time cannot be read', async ({
    config,
  }) => {
    vi.mocked(processStartTime.getProcessStartTime).mockResolvedValue(undefined)
    writeExistingLock(config)
    await expect(createCommandLock(config, 'build', null)).rejects.toThrow(
      'Found another Vite build process',
    )
  })
})
