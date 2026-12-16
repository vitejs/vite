import fs from 'node:fs'
import type * as http from 'node:http'
import path from 'node:path'
import { chromium } from 'playwright-chromium'
import type { Browser, Page } from 'playwright-chromium'
import type {
  RolldownWatcher,
  RolldownWatcherEvent,
  RollupError,
} from 'rolldown'
import type {
  ConfigEnv,
  InlineConfig,
  Logger,
  Plugin,
  PluginOption,
  PreviewServer,
  ResolvedConfig,
  UserConfig,
  ViteDevServer,
} from 'vite'
import {
  build,
  createBuilder,
  createServer,
  loadConfigFromFile,
  mergeConfig,
  preview,
} from 'vite'
import { inject, vi } from 'vitest'
import type { RunnerTestSuite } from 'vitest'

export const sourcemapSnapshot = Symbol()

// #region env

export const workspaceRoot = path.resolve(import.meta.dirname, '../')

const playgroundMode = inject('playgroundMode')
export const playgroundTempDir = inject('playgroundTempDir')
export const isBuild = playgroundMode === 'build'
export const isServe = !isBuild
/**
 * Serve mode with `experimental.bundledDev` force-enabled for every playground
 * (the `serve-bundled` project). `isServe` stays `true` in this mode; mark cases
 * that don't pass under bundled dev with `bundledDevTodo()` or
 * `bundledDevUnsupported()` from `test-utils.ts`.
 */
export const isBundledDev = playgroundMode === 'serve-bundled'
export const isBundled = isBuild || isBundledDev
export const isWindows = process.platform === 'win32'
export const viteBinPath = path.posix.join(
  workspaceRoot,
  'packages/vite/bin/vite.js',
)

// #endregion

// #region context

let server: ViteDevServer | PreviewServer | http.Server

/**
 * Vite Dev Server when testing serve
 */
export let viteServer: ViteDevServer
/**
 * Root of the Vite fixture
 */
export let rootDir: string
/**
 * Path to the current test file
 */
export let testPath: string
/**
 * Path to the test folder
 */
export let testDir: string
/**
 * Test folder name
 */
export let testName: string

export const serverLogs: string[] = []
export const browserLogs: string[] = []
export const browserErrors: Error[] = []
/**
 * Requests of `page` that failed or got an error status. The console message
 * of such a request does not name its URL.
 */
export const failedRequests: string[] = []

export let page: Page = undefined!
export let browser: Browser = undefined!
export let viteTestUrl: string = ''
export let watcher: RolldownWatcher | undefined = undefined

export const watchBuilds: {
  files: Set<string>
  invalidated: Map<string, number>
  written: Map<string, number>
  completed: Map<string, number>
}[] = []

/** When build watch became idle; Infinity while a rebuild is pending or running. */
export let watchIdleSince = Infinity

export function setViteUrl(url: string): void {
  viteTestUrl = url
}

function throwHtmlParseError() {
  return {
    name: 'vite-plugin-throw-html-parse-error',
    configResolved(config: ResolvedConfig) {
      const warn = config.logger.warn
      config.logger.warn = (msg, opts) => {
        // convert HTML parse warnings to make it easier to test
        if (msg.includes('Unable to parse HTML;')) {
          throw new Error(msg)
        }
        warn.call(config.logger, msg, opts)
      }
    },
  }
}
// #endregion

export async function setupTest(suite: RunnerTestSuite) {
  server = viteServer = undefined!
  rootDir = undefined!
  page = browser = undefined!
  viteTestUrl = ''
  watcher = undefined
  watchBuilds.length = 0
  watchIdleSince = Infinity
  serverLogs.length = 0
  browserLogs.length = 0
  browserErrors.length = 0
  failedRequests.length = 0

  const cwd = process.cwd()
  const warn = console.warn
  const cleanup = async () => {
    try {
      await page?.close()
      await server?.close()
      await watcher?.close()
      await browser?.close()
    } finally {
      process.chdir(cwd)
      console.warn = warn
    }
  }

  testPath = suite.file.filepath!
  testName = slash(testPath).match(/playground\/([\w-]+)\//)?.[1]
  testDir = path.dirname(testPath)
  if (testName) {
    testDir = path.resolve(playgroundTempDir, testName)
  }

  // skip browser setup for hmr-ssr playground
  if (testName === 'hmr-ssr') {
    return
  }

  const wsEndpoint = inject('wsEndpoint')
  if (!wsEndpoint) {
    throw new Error('wsEndpoint not found')
  }

  browser = await chromium.connect(wsEndpoint)
  page = await browser.newPage()

  try {
    page.on('console', (msg) => {
      // ignore favicon request in headed browser
      if (
        process.env.VITE_DEBUG_SERVE &&
        msg.text().includes('Failed to load resource:') &&
        msg.location().url.includes('favicon.ico')
      ) {
        return
      }
      browserLogs.push(msg.text())
    })
    page.on('pageerror', (error) => {
      browserErrors.push(error)
    })
    page.on('requestfailed', (request) => {
      failedRequests.push(`${request.url()}: ${request.failure()?.errorText}`)
    })
    page.on('response', (response) => {
      if (response.status() >= 400) {
        failedRequests.push(`${response.url()}: ${response.status()}`)
      }
    })

    // if this is a test placed under playground/xxx/__tests__
    // start a vite server in that directory.
    if (testName) {
      // when `root` dir is present, use it as vite's root
      const testCustomRoot = path.resolve(testDir, 'root')
      rootDir = fs.existsSync(testCustomRoot) ? testCustomRoot : testDir

      // separate rootDir for variant
      const variantName = path.basename(path.dirname(testPath))
      if (variantName !== '__tests__') {
        const variantTestDir = testDir + '__' + variantName
        if (fs.existsSync(variantTestDir)) {
          rootDir = testDir = variantTestDir
        }
      }

      const testCustomServe = [
        path.resolve(path.dirname(testPath), 'serve.ts'),
        path.resolve(path.dirname(testPath), 'serve.js'),
      ].find((i) => fs.existsSync(i))

      if (testCustomServe) {
        // test has custom server configuration.
        const mod = await import(testCustomServe)
        const serve = mod.serve || mod.default?.serve
        const preServe = mod.preServe || mod.default?.preServe
        if (preServe) {
          await preServe()
        }
        if (serve) {
          server = (await serve()) ?? server
          viteServer = mod.viteServer ?? viteServer
        }
      } else {
        await startDefaultServe()
      }
    }
  } catch (e) {
    // Closing the page since an error in the setup, for example a runtime error
    // when building the playground should skip further tests.
    // If the page remains open, a command like `await page.click(...)` produces
    // a timeout with an exception that hides the real error in the console.
    await cleanup()
    throw e
  }

  return cleanup
}

async function loadConfig(configEnv: ConfigEnv) {
  let config: UserConfig | null = null

  // config file named by convention as the *.spec.ts folder
  const variantName = path.basename(path.dirname(testPath))
  if (variantName !== '__tests__') {
    const configVariantPath = path.resolve(
      rootDir,
      `vite.config-${variantName}.js`,
    )
    if (fs.existsSync(configVariantPath)) {
      const res = await loadConfigFromFile(configEnv, configVariantPath)
      if (res) {
        config = res.config
      }
    }
  }
  // config file from test root dir
  if (!config) {
    const res = await loadConfigFromFile(configEnv, undefined, rootDir)
    if (res) {
      config = res.config
    }
  }

  const options: InlineConfig = {
    root: rootDir,
    logLevel: 'silent',
    configFile: false,
    server: {
      fs: { allow: [], strict: 'extended' },
      watch: {
        // During tests we edit the files too fast and sometimes chokidar
        // misses change events, so enforce polling for consistency
        usePolling: true,
        interval: 100,
      },
    },
    build: {
      // esbuild do not minify ES lib output since that would remove pure annotations and break tree-shaking
      // skip transpilation during tests to make it faster
      target: 'esnext',
    },
    customLogger: createInMemoryLogger(serverLogs),
    plugins: [throwHtmlParseError()],
  }
  let merged = mergeConfig(options, config || {})
  // applied after the merge so the playground's own config cannot turn it off —
  // the whole point of the bundled-dev run is to force the mode everywhere
  if (isBundledDev) {
    merged = mergeConfig(merged, { experimental: { bundledDev: true } })
  }
  return merged
}

type LogPositions = [
  server: number,
  browser: number,
  errors: number,
  requests: number,
]

export function logPositions(): LogPositions {
  return [
    serverLogs.length,
    browserLogs.length,
    browserErrors.length,
    failedRequests.length,
  ]
}

const maxPrintedLogLines = 100

/**
 * Prints what the server and the page logged since `start`. A test can clear
 * a log; then the whole log is printed.
 */
export function printLogsSince(start: LogPositions): void {
  const logs: [string, string[]][] = [
    ['server logs', serverLogs],
    ['browser logs', browserLogs],
    ['browser errors', browserErrors.map((error) => error.stack ?? `${error}`)],
    ['failed requests', failedRequests],
  ]
  const sections = logs.map(([name, log], i) => {
    const lines = log.slice(start[i] > log.length ? 0 : start[i])
    const left = lines.length - maxPrintedLogLines
    const shown = left > 0 ? lines.slice(left) : lines
    return [
      `--- ${name} (${lines.length})`,
      ...(left > 0 ? [`(${left} earlier lines left out)`] : []),
      ...shown,
    ].join('\n')
  })
  console.error(sections.join('\n'))
}

export async function startDefaultServe(): Promise<void> {
  await server?.close()
  await watcher?.close()
  watcher = undefined
  watchBuilds.length = 0
  watchIdleSince = Infinity
  setupConsoleWarnCollector(serverLogs)

  if (!isBuild) {
    process.env.VITE_INLINE = 'inline-serve'
    const config = await loadConfig({ command: 'serve', mode: 'development' })
    viteServer = server = await (await createServer(config)).listen()
    viteTestUrl = stripTrailingSlashIfNeeded(
      server.resolvedUrls.local[0],
      server.config.base,
    )
    await page.goto(viteTestUrl)
    // bundled dev serves a self-reloading fallback page until the first
    // bundle completes; tests must not assert against that placeholder.
    // Wait server-side for the first build to settle (success or error) so
    // slow builds (e.g. many HTML inputs) don't race a fixed page timeout.
    // A playground whose first bundle fails keeps the fallback page, and its
    // tests are expected to handle that state themselves.
    // hmr-full-bundle-mode is exempt — it asserts the fallback page itself.
    if (isBundledDev && testName !== 'hmr-full-bundle-mode') {
      // `initialBuildCompleted` / `lastBuildError` are private — the harness
      // reaches in rather than widening the public API for tests only.
      const bundledDev = viteServer.environments.client.bundledDev as any
      if (bundledDev) {
        await vi.waitUntil(
          () => bundledDev.initialBuildCompleted || bundledDev.lastBuildError,
          { timeout: 40_000 },
        )
      }
      if (bundledDev?.initialBuildCompleted) {
        await page
          .waitForFunction(
            () => !(globalThis as any).__vite_is_fallback_page__,
            undefined,
            { timeout: 15_000 },
          )
          .catch(() => {})
        // TODO: workaround — an edit fired while no client is connected is
        // dropped (vitejs/vite#23028). Remove this wait once the server
        // buffers updates for clients that connect later. A page that never
        // loads the client runtime (e.g. SSR-rendered pages) cannot register
        // a client; a fully loaded page with no runtime counts as settled.
        await vi.waitUntil(
          async () => {
            const state = await page
              .evaluate(() => ({
                loaded: document.readyState === 'complete',
                hasRuntime: !!(globalThis as any).__rolldown_runtime__,
                clientId: (globalThis as any).__rolldown_runtime__?.clientId,
              }))
              .catch(() => undefined)
            if (!state) return false
            if (state.clientId && bundledDev.clients?.get(state.clientId)) {
              return true
            }
            return state.loaded && !state.hasRuntime
          },
          { timeout: 10_000 },
        )
      }
    }
  } else {
    process.env.VITE_INLINE = 'inline-build'
    let resolvedConfig: ResolvedConfig
    // determine build watch
    const resolvedPlugin: () => PluginOption = () => ({
      name: 'vite-plugin-watcher',
      configResolved(config) {
        resolvedConfig = config
      },
    })
    const buildConfig = mergeConfig(
      await loadConfig({ command: 'build', mode: 'production' }),
      {
        plugins: [resolvedPlugin(), buildWatchPlugin()],
      },
    )
    if (buildConfig.builder) {
      const builder = await createBuilder(buildConfig)
      await builder.buildApp()
    } else {
      const rollupOutput = await build(buildConfig)
      const isWatch = !!resolvedConfig!.build.watch
      // in build watch,call startStaticServer after the build is complete
      if (isWatch) {
        watcher = rollupOutput as RolldownWatcher
        await notifyRebuildComplete(watcher)
      }
      if (buildConfig.__test__) {
        buildConfig.__test__()
      }
    }

    const previewConfig = await loadConfig({
      command: 'serve',
      mode: 'development',
      isPreview: true,
    })
    const _nodeEnv = process.env.NODE_ENV
    const previewServer = (server = await preview(previewConfig))
    // prevent preview change NODE_ENV
    process.env.NODE_ENV = _nodeEnv
    viteTestUrl = stripTrailingSlashIfNeeded(
      previewServer.resolvedUrls.local[0],
      previewServer.config.base,
    )
    await page.goto(viteTestUrl)
  }
}

// Workaround for Rolldown emitting END per output before all outputs finish:
// https://github.com/rolldown/rolldown/issues/10613
function buildWatchPlugin(): Plugin {
  let subscribedWatcher: RolldownWatcher | undefined
  const onEvent = (event: RolldownWatcherEvent): void => {
    watchIdleSince = event.code === 'END' ? performance.now() : Infinity
    for (const state of watchBuilds) {
      if (event.code === 'END') state.completed = state.written
      if (event.code === 'ERROR') state.written = state.completed
    }
  }
  return {
    name: 'test-watch-builds',
    buildStart() {
      // The initial build can start before build() returns the watcher.
      if (this.meta.watchMode && watcher && subscribedWatcher !== watcher) {
        subscribedWatcher = watcher
        subscribedWatcher.on('event', onEvent)
      }
    },
    closeWatcher() {
      subscribedWatcher?.off('event', onEvent)
      subscribedWatcher = undefined
    },
    options(options) {
      if (!this.meta.watchMode) return

      // Rolldown creates a separate watch task for each output.
      const state = {
        files: new Set<string>(),
        invalidated: new Map<string, number>(),
        written: new Map<string, number>(),
        completed: new Map<string, number>(),
      }
      watchBuilds.push(state)
      let building = new Map<string, number>()
      const watch = options.watch || {}
      return {
        ...options,
        watch: {
          ...watch,
          onInvalidate(id) {
            watchIdleSince = Infinity
            const filename = path.normalize(id)
            state.invalidated.set(
              filename,
              (state.invalidated.get(filename) ?? 0) + 1,
            )
            watch.onInvalidate?.(id)
          },
        },
        plugins: [
          options.plugins,
          {
            name: 'test-watch-build-completion',
            buildStart() {
              building = new Map(state.invalidated)
            },
            writeBundle() {
              state.files = new Set(
                [...this.getModuleIds()].map((id) =>
                  path.normalize(id.split('?')[0]),
                ),
              )
              state.written = building
            },
          },
        ],
      }
    },
  }
}

/**
 * Send the rebuild complete message in build watch
 */
export async function notifyRebuildComplete(
  watcher: RolldownWatcher,
): Promise<void> {
  let resolveFn: undefined | (() => void)
  const callback = (event: RolldownWatcherEvent): void => {
    if (event.code === 'END') {
      resolveFn?.()
    }
  }
  watcher.on('event', callback)
  await new Promise<void>((resolve) => {
    resolveFn = resolve
  })

  watcher.off('event', callback)
}

export function createInMemoryLogger(logs: string[]): Logger {
  const loggedErrors = new WeakSet<Error | RollupError>()
  const warnedMessages = new Set<string>()

  const logger: Logger = {
    hasWarned: false,
    hasErrorLogged: (err) => loggedErrors.has(err),
    clearScreen: () => {},
    info(msg) {
      logs.push(msg)
    },
    warn(msg) {
      logs.push(msg)
      logger.hasWarned = true
    },
    warnOnce(msg) {
      if (warnedMessages.has(msg)) return
      logs.push(msg)
      logger.hasWarned = true
      warnedMessages.add(msg)
    },
    error(msg, opts) {
      logs.push(msg)
      if (opts?.error) {
        loggedErrors.add(opts.error)
      }
    },
  }

  return logger
}

function setupConsoleWarnCollector(logs: string[]) {
  const warn = console.warn
  console.warn = (...args) => {
    logs.push(args.join(' '))
    return warn.call(console, ...args)
  }
}

export function slash(p: string): string {
  return p.replace(/\\/g, '/')
}

function stripTrailingSlashIfNeeded(url: string, base: string): string {
  if (base === '/') {
    return url.replace(/\/$/, '')
  }
  return url
}

declare module 'vite' {
  export interface UserConfig {
    /**
     * special test only hook
     *
     * runs after build and before preview
     */
    __test__?: () => void
  }
}

declare module 'vitest' {
  export interface ProvidedContext {
    wsEndpoint: string
    playgroundMode: 'serve' | 'serve-bundled' | 'build'
    playgroundTempDir: string
  }
  export interface TaskMeta {
    /** Why a `bundled-dev/*` tagged test does not pass under bundled dev. */
    reason?: string
    /** Issue numbers that track the gap, in vitejs/vite and rolldown/rolldown. */
    issues?: { vite?: number[]; rolldown?: number[] }
  }
}
