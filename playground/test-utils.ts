// test utils used in e2e tests for playgrounds.
// `import { getColor } from '~utils'`

import fs from 'node:fs'
import path from 'node:path'
import {
  fromComment,
  fromMapFileComment,
  removeComments,
} from 'convert-source-map'
import colors from 'css-color-names'
import type {
  ConsoleMessage,
  ElementHandle,
  Frame,
  Locator,
} from 'playwright-chromium'
import { xSync, type Result as TinyExecResult } from 'tinyexec'
import type { DepOptimizationMetadata, Manifest } from 'vite'
import { normalizePath } from 'vite'
import { expect } from 'vitest'
import type { TaskMeta, TestOptions } from 'vitest'
import {
  isBundledDev,
  isWindows,
  page,
  sourcemapSnapshot,
  testDir,
  viteServer,
  watchBuilds,
  watchIdleSince,
} from './vitestSetupUtils'

export * from './vitestSetupUtils'

// make sure these ports are unique
export const ports = {
  cli: 9510,
  'cli-module': 9511,
  json: 9512,
  'legacy/ssr': 9520,
  lib: 9521,
  'optimize-missing-deps': 9522,
  'legacy/client-and-ssr': 9523,
  'assets/encoded-base': 9554, // not imported but used in `assets/vite.config-encoded-base.js`
  'assets/url-base': 9525, // not imported but used in `assets/vite.config-url-base.js`
  ssr: 9600,
  'ssr-deps': 9601,
  'ssr-html': 9602,
  'ssr-noexternal': 9603,
  'ssr-pug': 9604,
  'ssr-wasm': 9608,
  'ssr-webworker': 9605,
  'proxy-bypass': 9606, // not imported but used in `proxy-hmr/vite.config.js`
  'proxy-bypass/non-existent-app': 9607, // not imported but used in `proxy-hmr/other-app/vite.config.js`
  'ssr-hmr': 9609, // not imported but used in `hmr-ssr/__tests__/hmr.spec.ts`
  'proxy-hmr': 9616, // not imported but used in `proxy-hmr/vite.config.js`
  'proxy-hmr/other-app': 9617, // not imported but used in `proxy-hmr/other-app/vite.config.js`
  'ssr-conditions': 9620,
  'ssr-bundled-dev': 9621,
  'css/postcss-caching': 5005,
  'css/postcss-plugins-different-dir': 5006,
  'css/dynamic-import': 5007,
  'css/lightningcss-proxy': 5008,
  'backend-integration': 5009,
  'client-reload': 5010,
  'client-reload/hmr-port': 5011,
  'client-reload/cross-origin': 5012,
}
export const hmrPorts = {
  'optimize-missing-deps': 24680,
  ssr: 24681,
  'ssr-deps': 24682,
  'ssr-html': 24683,
  'ssr-noexternal': 24684,
  'ssr-pug': 24685,
  'ssr-wasm': 24691,
  'css/lightningcss-proxy': 24686,
  json: 24687,
  'ssr-conditions': 24688,
  'client-reload/hmr-port': 24689,
  'client-reload/cross-origin': 24690,
  'ssr-bundled-dev': 24692,
}

const hexToNameMap: Record<string, string> = {}
Object.keys(colors).forEach((color) => {
  hexToNameMap[colors[color]] = color
})

function componentToHex(c: number): string {
  const hex = c.toString(16)
  return hex.length === 1 ? '0' + hex : hex
}

function rgbToHex(rgb: string): string | undefined {
  const match = rgb.match(/rgb\((\d+),\s*(\d+),\s*(\d+)\)/)
  if (match) {
    const [_, rs, gs, bs] = match
    return (
      '#' +
      componentToHex(parseInt(rs, 10)) +
      componentToHex(parseInt(gs, 10)) +
      componentToHex(parseInt(bs, 10))
    )
  }
  return undefined
}

async function toEl(
  el: string | ElementHandle | Locator,
): Promise<ElementHandle> {
  if (typeof el === 'string') {
    const realEl = await page.$(el)
    if (realEl == null) {
      throw new Error(`Cannot find element: "${el}"`)
    }
    return realEl
  }
  if ('elementHandle' in el) {
    return el.elementHandle()
  }
  return el
}

export async function getColor(
  el: string | ElementHandle | Locator,
): Promise<string> {
  el = await toEl(el)
  const rgb = await el.evaluate((el) => getComputedStyle(el as Element).color)
  return hexToNameMap[rgbToHex(rgb)] ?? rgb
}

export async function getBg(
  el: string | ElementHandle | Locator,
): Promise<string> {
  el = await toEl(el)
  return el.evaluate((el) => getComputedStyle(el as Element).backgroundImage)
}

/**
 * Unlike `getBg`, this function returns the raw value of the `background-image` CSS property.
 *
 * `getBg` returns the resolved value, which has the hostname and port prepended due to `computedStyle` call.
 */
export async function getCssRuleBg(selector: string): Promise<string> {
  return page.evaluate((sel) => {
    for (const sheet of document.styleSheets) {
      try {
        for (const rule of sheet.cssRules) {
          if (rule instanceof CSSStyleRule && rule.selectorText === sel) {
            return rule.style.backgroundImage
          }
        }
      } catch (_e) {}
    }
  }, selector)
}

export async function getBgColor(
  el: string | ElementHandle | Locator,
): Promise<string> {
  el = await toEl(el)
  const rgb = await el.evaluate(
    (el) => getComputedStyle(el as Element).backgroundColor,
  )
  return hexToNameMap[rgbToHex(rgb)] ?? rgb
}

export function readFile(filename: string, encoding?: BufferEncoding): string
export function readFile(filename: string, encoding: null): Buffer
export function readFile(
  filename: string,
  encoding?: BufferEncoding | null,
): Buffer | string {
  if (encoding === undefined) encoding = 'utf-8'
  return fs.readFileSync(path.resolve(testDir, filename), encoding)
}

export function editFile(
  filename: string,
  replacer: (content: string) => string,
): void
export function editFile(
  filename: string,
  encoding: null,
  replacer: (content: Buffer) => Buffer,
): void
export function editFile(
  filename: string,
  encoding: BufferEncoding | null,
  replacer: ((content: Buffer) => Buffer) | ((content: string) => string),
): void
export function editFile(
  filename: string,
  encodingOrReplacer: BufferEncoding | null | ((content: string) => string),
  maybeReplacer?: ((content: Buffer) => Buffer) | ((content: string) => string),
): void {
  filename = path.resolve(testDir, filename)
  const [encoding, replacer] = maybeReplacer
    ? [encodingOrReplacer as BufferEncoding | null, maybeReplacer]
    : ['utf-8' as const, encodingOrReplacer as (content: string) => string]
  const content: string | Buffer = fs.readFileSync(filename, encoding)
  const modified = (replacer as (content: string | Buffer) => string | Buffer)(
    content,
  )
  if (Buffer.byteLength(modified) === Buffer.byteLength(content)) {
    const e = new Error(
      `editFile("${filename}") did not change the file size. The polling ` +
        `watcher used in tests may miss same-length edits and cause flaky ` +
        `failures; change the edit so the file's byte length changes. See ` +
        `https://github.com/vitejs/vite/blob/main/CONTRIBUTING.md#test-env-and-helpers`,
    )
    Error.captureStackTrace(e, editFile)
    throw e
  }
  fs.writeFileSync(filename, modified)
}

export function addFile(filename: string, content: string): void {
  const resolvedFilename = path.resolve(testDir, filename)
  fs.mkdirSync(path.dirname(resolvedFilename), { recursive: true })
  fs.writeFileSync(resolvedFilename, content)
}

export function removeFile(filename: string): void {
  fs.unlinkSync(path.resolve(testDir, filename))
}

export function listAssets(base = ''): string[] {
  const assetsDir = path.join(testDir, 'dist', base, 'assets')
  return fs.readdirSync(assetsDir)
}

export function findAssetFile(
  match: string | RegExp,
  base = '',
  assets = 'assets',
  matchAll = false,
): string | undefined {
  const assetsDir = path.join(testDir, 'dist', base, assets)
  let files: string[]
  try {
    files = fs.readdirSync(assetsDir)
  } catch (e) {
    if (e.code === 'ENOENT') {
      return undefined
    }
    throw e
  }
  if (matchAll) {
    const matchedFiles = files.filter((file) => file.match(match))
    return matchedFiles.length
      ? matchedFiles
          .map((file) =>
            fs.readFileSync(path.resolve(assetsDir, file), 'utf-8'),
          )
          .join('')
      : undefined
  } else {
    const matchedFile = files.find((file) => file.match(match))
    return matchedFile
      ? fs.readFileSync(path.resolve(assetsDir, matchedFile), 'utf-8')
      : undefined
  }
}

export function readManifest(base = ''): Manifest {
  return JSON.parse(
    fs.readFileSync(
      path.join(testDir, 'dist', base, '.vite/manifest.json'),
      'utf-8',
    ),
  )
}

export function readDepOptimizationMetadata(
  environmentName = 'client',
): DepOptimizationMetadata {
  const suffix = environmentName === 'client' ? '' : `_${environmentName}`
  return JSON.parse(
    fs.readFileSync(
      path.join(testDir, `node_modules/.vite/deps${suffix}/_metadata.json`),
      'utf-8',
    ),
  )
}

export async function gotoLatestBuild(url: string): Promise<void> {
  if (isBundledDev) {
    // Earlier HMR edits leave the bundled-dev output stale. Opening a page then
    // serves the fallback page first, which reloads into the real page later.
    const bundledDev = viteServer.environments.client.bundledDev as any
    await bundledDev.devEngine.ensureLatestBuildOutput()
  }
  await page.goto(url)
}

/**
 * Wait for every output containing the edited module to finish rebuilding.
 * Workaround for Rolldown emitting END per output before all outputs finish:
 * https://github.com/rolldown/rolldown/issues/10613
 * Call immediately after a synchronous edit, before yielding to watcher callbacks.
 *
 * Wait for 100 ms of idle time to allow queued rebuilds to empty and refill outDir.
 */
export async function waitForRebuild(filename: string): Promise<void> {
  const id = path.resolve(testDir, filename)
  const builds = watchBuilds
    .filter((build) => build.files.has(id))
    .map((build) => ({
      build,
      version: build.invalidated.get(id) ?? 0,
    }))
  if (!builds.length) {
    throw new Error(`No build output contains "${filename}"`)
  }
  await expect
    .poll(() =>
      builds.every(
        ({ build, version }) => (build.completed.get(id) ?? 0) > version,
      ),
    )
    .toBe(true)
  await expect.poll(() => performance.now() - watchIdleSince > 100).toBe(true)
}

export function hotUpdatedLog(file: string): string {
  return isBundledDev
    ? `[vite] hot updated: ${normalizePath(path.relative(process.cwd(), testDir))}/${file}`
    : `[vite] hot updated: /${file}`
}

export const logWaitTimeout = process.env.CI ? 20000 : 5000

type UntilBrowserLogAfterCallback = (logs: string[]) => PromiseLike<void> | void

export async function untilBrowserLogAfter(
  operation: () => any,
  target: string | RegExp | Array<string | RegExp>,
  expectOrder?: boolean,
  callback?: UntilBrowserLogAfterCallback,
): Promise<string[]>
export async function untilBrowserLogAfter(
  operation: () => any,
  target: string | RegExp | Array<string | RegExp>,
  callback?: UntilBrowserLogAfterCallback,
): Promise<string[]>
export async function untilBrowserLogAfter(
  operation: () => any,
  target: string | RegExp | Array<string | RegExp>,
  arg3?: boolean | UntilBrowserLogAfterCallback,
  arg4?: UntilBrowserLogAfterCallback,
): Promise<string[]> {
  const expectOrder = typeof arg3 === 'boolean' ? arg3 : false
  const callback = typeof arg3 === 'boolean' ? arg4 : arg3

  const promise = untilBrowserLog(target, expectOrder)
  await operation()
  const logs = await promise
  if (callback) {
    await callback(logs)
  }
  return logs
}

/**
 * Like `untilBrowserLogAfter`, for an `operation` that opens a page. Only logs
 * from the page that ends up open count: the previous page can still log while
 * it unloads, and in bundled dev a stale build is served as a fallback page
 * that reloads into the real one. Either could otherwise end the wait before
 * the real page's HMR client has connected.
 */
export async function untilBrowserLogAfterNavigation(
  operation: () => any,
  target: string | RegExp | Array<string | RegExp>,
  callback?: UntilBrowserLogAfterCallback,
): Promise<string[]> {
  const promise = untilBrowserLog(target, false, true)
  await operation()
  const logs = await promise
  if (callback) {
    await callback(logs)
  }
  return logs
}

async function untilBrowserLog(
  target?: string | RegExp | Array<string | RegExp>,
  expectOrder = true,
  restartOnNavigation = false,
): Promise<string[]> {
  const { promise, resolve, reject } = promiseWithResolvers<void>()
  let timeoutId: ReturnType<typeof setTimeout>

  const logs = []

  const handleNavigation = (frame: Frame) => {
    if (frame !== page.mainFrame()) return
    logs.length = 0
    processMsg = createProcessMsg()
  }

  const isMatch = (matcher: string | RegExp) => (text: string) =>
    typeof matcher === 'string' ? text === matcher : matcher.test(text)

  const createProcessMsg = (): ((text: string) => boolean) => {
    if (!target) {
      return () => true
    }
    if (Array.isArray(target)) {
      if (expectOrder) {
        const remainingTargets = [...target]
        return (text: string) => {
          const nextTarget = remainingTargets.shift()
          expect(text).toMatch(nextTarget)
          return remainingTargets.length === 0
        }
      }
      const remainingMatchers = target.map(isMatch)
      return (text: string) => {
        const nextIndex = remainingMatchers.findIndex((matcher) =>
          matcher(text),
        )
        if (nextIndex >= 0) {
          remainingMatchers.splice(nextIndex, 1)
        }
        return remainingMatchers.length === 0
      }
    }
    return isMatch(target)
  }

  let processMsg = createProcessMsg()

  try {
    const handleMsg = (msg: ConsoleMessage) => {
      try {
        const text = msg.text()
        logs.push(text)
        const done = processMsg(text)
        if (done) {
          resolve()
        }
      } catch (err) {
        reject(err)
      }
    }

    timeoutId = setTimeout(() => {
      const nextTarget = Array.isArray(target)
        ? expectOrder
          ? target[0]
          : target.join(', ')
        : target
      reject(
        new Error(
          `Timeout waiting for browser logs. Waiting for: ${nextTarget}`,
        ),
      )
      page.off('console', handleMsg)
    }, logWaitTimeout)

    page.on('console', handleMsg)
    if (restartOnNavigation) {
      page.on('framenavigated', handleNavigation)
    }
  } catch (err) {
    reject(err)
  }

  try {
    await promise
  } finally {
    page.off('framenavigated', handleNavigation)
  }
  clearTimeout(timeoutId)

  return logs
}

export function extractSourcemap(content: string): any
export function extractSourcemap(
  content: string,
  read: (filename: string) => Promise<string>,
): Promise<any>
export function extractSourcemap(
  content: string,
  read?: (filename: string) => Promise<string>,
): any {
  const lines = content.trim().split('\n')
  const lastLine = lines.at(-1)
  if (read) {
    const result = fromMapFileComment(lastLine, async (url) => {
      if (url.startsWith('data:')) {
        throw new Error(`Omit read argument when sourcemap is inline`)
      }
      const content = await read(url)
      return content
    })
    return result.then((r) => r.toObject())
  }
  return fromComment(lastLine).toObject()
}

export const formatSourcemapForSnapshot = (
  map: any,
  code: string,
  withoutContent = false,
): any => {
  const root = normalizePath(testDir)
  const m = { ...map }
  delete m.file
  if (m.names && m.names.length === 0) {
    delete m.names
  }
  if (m.ignoreList && m.ignoreList.length === 0) {
    delete m.ignoreList
  }
  if (m.debugId) {
    m.debugId = '00000000-0000-0000-0000-000000000000'
  }
  m.sources = m.sources.map((source) => source.replace(root, '/root'))
  if (m.sourceRoot) {
    m.sourceRoot = m.sourceRoot.replace(root, '/root')
  }
  const normalized = Object.fromEntries(
    Object.keys(m)
      .filter((key) => m[key] != null)
      .sort()
      .map((key) => [key, m[key]]),
  )
  const c = removeComments(code.replace(/\?v=[\da-f]{8}/g, '?v=00000000'))
  return { map: normalized, code: c, [sourcemapSnapshot]: { withoutContent } }
}

// helper function to kill process, uses taskkill on windows to ensure child process is killed too
export async function killProcess(
  serverProcess: TinyExecResult,
): Promise<void> {
  if (isWindows) {
    try {
      xSync('taskkill', ['/pid', `${serverProcess.pid}`, '/T', '/F'])
    } catch (e) {
      console.error('failed to taskkill:', e)
    }
  } else {
    serverProcess.kill('SIGTERM')
    // follow up with SIGKILL if the process has not exited after 3 seconds
    const forceKillTimer = setTimeout(() => {
      if (serverProcess.exitCode === undefined) {
        serverProcess.kill('SIGKILL')
      }
    }, 3000)
    serverProcess.process?.once('close', () => clearTimeout(forceKillTimer))
  }
}

export interface PromiseWithResolvers<T> {
  promise: Promise<T>
  resolve: (value: T | PromiseLike<T>) => void
  reject: (reason?: any) => void
}
export function promiseWithResolvers<T>(): PromiseWithResolvers<T> {
  let resolve: any
  let reject: any
  const promise = new Promise<T>((_resolve, _reject) => {
    resolve = _resolve
    reject = _reject
  })
  return { promise, resolve, reject }
}

type BundledDevIssues = NonNullable<TaskMeta['issues']>

/**
 * Test options for a case that does not pass under bundled dev yet.
 * See the `bundled-dev/*` tags in `vitest.config.e2e.ts`.
 */
export function bundledDevTodo(
  reason: string,
  issues?: BundledDevIssues,
): TestOptions {
  return { tags: ['bundled-dev/todo'], meta: { reason, issues } }
}

/** Test options for a case that does not apply to bundled dev, by design. */
export function bundledDevUnsupported(
  reason: string,
  issues?: BundledDevIssues,
): TestOptions {
  return { tags: ['bundled-dev/unsupported'], meta: { reason, issues } }
}

/**
 * The numbers of a module set in a bundled dev pull query: `b` is a base64url
 * bitset (bit `n` for number `n`), `d` base64url LEB128 varints of the gaps.
 */
export function decodeModuleNumSet(value: string): number[] {
  const bytes = Buffer.from(value.slice(1), 'base64url')
  const nums: number[] = []
  if (value[0] === 'b') {
    bytes.forEach((byte, index) => {
      for (let bit = 0; bit < 8; bit++) {
        if ((byte >> bit) & 1) nums.push(index * 8 + bit)
      }
    })
    return nums
  }
  let previous = 0
  for (let at = 0; at < bytes.length;) {
    let gap = 0
    for (let shift = 0; ; shift += 7) {
      const byte = bytes[at++]
      gap += (byte & 0x7f) * 2 ** shift
      if (byte < 0x80) break
    }
    previous += gap
    nums.push(previous)
  }
  return nums
}

/**
 * The stable ids of the lazy `import()` targets that a bundled dev pull names
 * in its `l` set. `query` is the query string of the request or the body of
 * its POST. Session numbers differ between runs, so they are read through the
 * page's `__rolldown_runtime__`.
 */
export async function lazyTargetsOf(query: string): Promise<string[]> {
  const lazy = new URLSearchParams(query.slice(query.indexOf('?') + 1)).get('l')
  if (!lazy) return []
  const nums = decodeModuleNumSet(lazy)
  return page.evaluate((nums) => {
    const ids: string[] = []
    for (const [id, num] of (globalThis as any).__rolldown_runtime__.nums) {
      if (nums.includes(num)) ids.push(id)
    }
    return ids
  }, nums)
}
