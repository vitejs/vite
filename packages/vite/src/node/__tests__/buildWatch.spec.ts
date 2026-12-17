import type * as Rolldown from 'rolldown'
import { expect, test, vi } from 'vitest'
import { build } from '../build'
import { createLogger } from '../logger'
import { resolveBuildWatchOptions } from '../watch'

const on = vi.hoisted(() => vi.fn())
vi.mock('rolldown', async (importOriginal) => ({
  ...(await importOriginal<typeof Rolldown>()),
  watch: () => ({ on }),
}))

test('merges native watcher options with legacy polling options', () => {
  const logger = createLogger('silent')
  const options = resolveBuildWatchOptions(
    {
      include: 'src/**',
      chokidar: { interval: 100 },
      watcher: { compareContentsForPolling: true, useDebounce: true },
    },
    {
      chokidar: { usePolling: true, interval: 200 },
      watcher: { usePolling: false, useDebounce: false, debounceDelay: 50 },
    },
    logger,
  )
  expect(options).toStrictEqual({
    include: 'src/**',
    watcher: {
      compareContentsForPolling: true,
      useDebounce: false,
      debounceDelay: 50,
      usePolling: false,
      pollInterval: 200,
    },
  })
  expect(logger.hasWarned).toBe(false)
})

test('uses legacy polling options only as defaults', () => {
  const logger = createLogger('silent')
  expect(
    resolveBuildWatchOptions(
      { watcher: { pollInterval: 100 } },
      { chokidar: { usePolling: true, interval: 200 } },
      logger,
    ).watcher,
  ).toStrictEqual({ usePolling: true, pollInterval: 100 })
  resolveBuildWatchOptions({}, {}, logger)
  expect(logger.hasWarned).toBe(false)
})

test('warns about unsupported user options from either chokidar config', () => {
  const logger = createLogger('silent')
  const warn = vi.spyOn(logger, 'warn')
  resolveBuildWatchOptions(
    { chokidar: { ignored: 'assets/**' } },
    { chokidar: { cwd: 'src', interval: 100 } },
    logger,
  )
  expect(warn).toHaveBeenCalledExactlyOnceWith(
    'Unsupported build.watch.chokidar options: ignored, cwd. ' +
      'Only usePolling and interval are forwarded to Rolldown. ' +
      'Use build.watch.exclude for string or RegExp ignore patterns.',
  )
})

test('does not recommend build.watch.exclude for unrelated chokidar options', () => {
  const logger = createLogger('silent')
  const warn = vi.spyOn(logger, 'warn')
  resolveBuildWatchOptions({}, { chokidar: { depth: 1, cwd: 'src' } }, logger)
  expect(warn).toHaveBeenCalledExactlyOnceWith(
    'Unsupported build.watch.chokidar options: depth, cwd. ' +
      'Only usePolling and interval are forwarded to Rolldown.',
  )
})

test('closes watch results without losing the original build error', async () => {
  const logger = createLogger('silent')
  const logError = vi.spyOn(logger, 'error')
  await build({ configFile: false, customLogger: logger, build: { watch: {} } })
  const [, handleEvent] = on.mock.calls[0]
  const close = vi.fn().mockResolvedValue(undefined)
  await handleEvent({ code: 'BUNDLE_END', duration: 1, result: { close } })
  const error = new Error('build failed')
  await handleEvent({ code: 'ERROR', error, result: { close } })
  expect(close).toHaveBeenCalledTimes(2)
  await handleEvent({ code: 'ERROR', error, result: undefined })
  expect(logError).toHaveBeenCalledTimes(2)
  close.mockRejectedValueOnce(new Error('cleanup failed'))
  await handleEvent({ code: 'ERROR', error, result: { close } })
  expect(logError).toHaveBeenNthCalledWith(
    3,
    expect.stringContaining('build failed'),
    expect.objectContaining({ error }),
  )
  expect(logError.mock.lastCall?.[0]).toContain('cleanup failed')
})
