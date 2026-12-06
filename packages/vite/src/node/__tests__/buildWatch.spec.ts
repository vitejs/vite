import { EventEmitter } from 'node:events'
import { resolve } from 'node:path'
import { beforeEach, expect, test, vi } from 'vitest'
import { build } from '../build'
import { createLogger } from '../logger'

const dirname = import.meta.dirname
const { watchMock } = vi.hoisted(() => ({ watchMock: vi.fn() }))

vi.mock('rolldown', async (importOriginal) => {
  const actual = await importOriginal<typeof import('rolldown')>()
  return { ...actual, watch: watchMock }
})

beforeEach(() => {
  watchMock.mockReset()
})

async function buildWithWatch(
  watch: Record<string, unknown>,
  rolldownWatch?: Record<string, unknown>,
  logger = createLogger('silent'),
) {
  const watcher = new EventEmitter()
  watchMock.mockReturnValue(watcher)
  await build({
    root: resolve(dirname, 'fixtures/watch-rebuild-manifest'),
    configFile: false,
    customLogger: logger,
    build: {
      watch,
      write: false,
      rolldownOptions: {
        input: '/entry.js',
        watch: rolldownWatch,
      },
    },
  })
  return watcher
}

test('build watch preserves native watcher options while converting chokidar polling options', async () => {
  await buildWithWatch(
    {
      chokidar: { usePolling: true, interval: 123 },
      watcher: { useDebounce: true, debounceDelay: 456 },
    },
    {
      watcher: { compareContentsForPolling: true, debounceTickRate: 10 },
    },
  )

  const options = watchMock.mock.calls[0][0]
  expect(options.watch.watcher).toStrictEqual({
    compareContentsForPolling: true,
    debounceTickRate: 10,
    useDebounce: true,
    debounceDelay: 456,
    usePolling: true,
    pollInterval: 123,
  })
})

test('build watch warns about chokidar options that Rolldown cannot use', async () => {
  const logger = createLogger()
  const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {})

  await buildWithWatch(
    { chokidar: { ignored: '**/generated/**', awaitWriteFinish: true } },
    undefined,
    logger,
  )

  expect(warn).toHaveBeenCalledOnce()
  expect(warn.mock.calls[0][0]).toContain('ignored, awaitWriteFinish')
  expect(warn.mock.calls[0][0]).toContain('will be ignored')
})

test('build watch closes the result on error events', async () => {
  const watcher = await buildWithWatch({})
  const close = vi.fn()

  watcher.emit('event', {
    code: 'ERROR',
    error: new Error('build failed'),
    result: { close },
  })

  expect(close).toHaveBeenCalledOnce()
})
