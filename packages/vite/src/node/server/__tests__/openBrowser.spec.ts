import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from 'vitest'
import { createLogger } from '../../logger'
import { resolveOpenBrowserTarget } from '../openBrowser'

describe('resolveOpenBrowserTarget', () => {
  const base = 'http://localhost:5173/'

  test('true opens the base url with the default browser', () => {
    expect(resolveOpenBrowserTarget(true, base)).toStrictEqual({
      url: base,
      browser: true,
    })
  })

  test('string is used as the pathname', () => {
    expect(resolveOpenBrowserTarget('/docs/index.html', base)).toStrictEqual({
      url: 'http://localhost:5173/docs/index.html',
      browser: true,
    })
  })

  test('object with path and app', () => {
    const app = {
      name: ['google chrome', 'chrome'],
      arguments: ['--incognito'],
    }
    expect(
      resolveOpenBrowserTarget({ path: '/docs/index.html', app }, base),
    ).toStrictEqual({
      url: 'http://localhost:5173/docs/index.html',
      browser: app,
    })
  })

  test('object without app falls back to the default browser', () => {
    expect(resolveOpenBrowserTarget({}, base)).toStrictEqual({
      url: base,
      browser: true,
    })
  })
})

describe('openBrowser', () => {
  const open = vi.fn(async () => ({ on: vi.fn() }))
  let openBrowser: typeof import('../openBrowser').openBrowser

  // test files share the module graph (`isolate: false`), so load a fresh
  // copy of openBrowser with `open` mocked
  beforeAll(async () => {
    vi.resetModules()
    vi.doMock('open', () => ({ default: open }))
    ;({ openBrowser } = await import('../openBrowser'))
  })

  afterAll(() => {
    vi.doUnmock('open')
    vi.resetModules()
  })

  const originalPlatform = process.platform
  const originalBrowser = process.env.BROWSER
  const originalBrowserArgs = process.env.BROWSER_ARGS

  beforeEach(() => {
    // avoid the macOS JXA path so that `open` is always used
    Object.defineProperty(process, 'platform', { value: 'linux' })
    open.mockClear()
  })

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: originalPlatform })
    process.env.BROWSER = originalBrowser
    process.env.BROWSER_ARGS = originalBrowserArgs
    if (originalBrowser === undefined) delete process.env.BROWSER
    if (originalBrowserArgs === undefined) delete process.env.BROWSER_ARGS
  })

  test('passes the configured app to open', async () => {
    process.env.BROWSER = 'firefox'
    process.env.BROWSER_ARGS = '--private-window'
    const app = {
      name: ['google chrome', 'chrome'],
      arguments: ['--incognito'],
    }
    openBrowser('http://localhost:5173/', app, createLogger('silent'))
    await vi.waitFor(() => expect(open).toHaveBeenCalledOnce())
    expect(open).toHaveBeenCalledWith('http://localhost:5173/', { app })
  })

  test('uses BROWSER and BROWSER_ARGS when no app is configured', async () => {
    process.env.BROWSER = 'firefox'
    process.env.BROWSER_ARGS = '--private-window'
    openBrowser('http://localhost:5173/', true, createLogger('silent'))
    await vi.waitFor(() => expect(open).toHaveBeenCalledOnce())
    expect(open).toHaveBeenCalledWith('http://localhost:5173/', {
      app: { name: 'firefox', arguments: ['--private-window'] },
    })
  })
})
