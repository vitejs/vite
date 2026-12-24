import path from 'node:path'
import type { DynamicImport, Import } from 'es-module-lexer'
import MagicString from 'magic-string'
import type {
  NormalizedOutputOptions,
  RenderedChunk,
  SourceMapInput,
} from 'rolldown'
import { viteBuildImportAnalysisPlugin as nativeBuildImportAnalysisPlugin } from 'rolldown/experimental'
import { cleanUrl, splitFileAndPostfix } from '../../shared/utils'
import type { PartialEnvironment } from '../baseEnvironment'
import { toOutputFilePathInJS } from '../build'
import {
  getRenderBuiltUrlPlugins,
  relativeBuiltUrl,
  renderBuiltUrl,
  toBuiltAssetUrl,
} from '../builtUrl'
import type { ResolvedConfig } from '../config'
import { ESBUILD_BASELINE_WIDELY_AVAILABLE_TARGET } from '../constants'
import { initEsModuleLexer, parseWithEsModuleLexer } from '../es-module-lexer'
import { perEnvironmentPlugin } from '../plugin'
import type { Plugin } from '../plugin'
import {
  arraify,
  generateCodeFrame,
  getFileStartIndex,
  isExternalUrl,
  numberToPos,
} from '../utils'
import { unescapeHashPlaceholders } from './asset'
import { cssChunkCache, esMap, getCssImportMapKey } from './css'
import { getImportMap, getImportMapFilename } from './html'
import {
  getPreliminaryBuiltImportRewrites,
  rebaseBuiltImportUrl,
  resolveBuiltImportUrl,
} from './renderBuiltImports'

type FileDep = {
  url: string
  runtime: boolean
}

type VitePreloadErrorEvent = Event & { payload: Error }

type PreloadDependency = {
  js?: string
  imports?: readonly string[]
  css?: Iterable<string>
}

function collectPreloadDependencies(
  fileName: string,
  ownerFileName: string,
  getDependency: (
    fileName: string,
    importer: string,
  ) => PreloadDependency | undefined,
): string[] {
  const visited = new Set([ownerFileName])
  const dependencies: string[] = []
  const visit = (fileName: string, importer: string) => {
    if (visited.has(fileName)) return
    const dependency = getDependency(fileName, importer)
    if (!dependency) return
    visited.add(fileName)
    const { js, imports = [], css = [] } = dependency
    if (js !== undefined) {
      dependencies.push(js)
    }
    imports.forEach((file) => visit(file, fileName))
    // Keep this chunk's CSS after its dependencies so its styles take precedence.
    for (const file of css) {
      dependencies.push(file)
    }
  }
  visit(fileName, ownerFileName)
  return dependencies
}

/**
 * A flag for injected helpers. This flag will be set to `false` if the output
 * target is not native es - so that injected helper logic can be conditionally
 * dropped.
 */
export const isModernFlag = `__VITE_IS_MODERN__`
export const preloadMethod = `__vitePreload`
export const preloadMarker = `__VITE_PRELOAD__`

export const preloadHelperId = '\0vite/preload-helper.js'
const preloadMarkerRE = /__VITE_PRELOAD__(?:[\da-f]{32})?/g

const SAFARI_PRELOAD_BUG_FIXED_MAJOR = 17
const safariOrIosTargetRE = /^(?:safari|ios)(\d+)(?:\.\d+)*$/i
const esTargetRE = /^es(6|\d{4})$/i
const SAFARI_PRELOAD_MARK_STMT = `typeof window!=="undefined"&&((w,k,u)=>{var m=w[k];m!==null&&(typeof m==="function"?m(u):(m||(w[k]=new Set())).add(u))})(window,Symbol.for("vite:preloadMark"),import.meta.url);\n`

/**
 * Returns true when `build.target` includes Safari or iOS Safari versions
 * affected by WebKit bug 258540 (fixed in Safari 17.0 / iOS 17.0).
 */
export function hasAffectedSafariTarget(
  target: string | string[] | false,
): boolean {
  if (!target) return false
  for (const raw of arraify(target)) {
    const esMatch = esTargetRE.exec(raw)
    const entries =
      raw === 'baseline-widely-available'
        ? ESBUILD_BASELINE_WIDELY_AVAILABLE_TARGET
        : esMatch
          ? (esMap[esMatch[1] === '6' ? 2015 : Number(esMatch[1])] ?? [])
          : [raw]
    for (const entry of entries) {
      const match = safariOrIosTargetRE.exec(entry)
      if (match && Number(match[1]) < SAFARI_PRELOAD_BUG_FIXED_MAJOR) {
        return true
      }
    }
  }
  return false
}

export function detectSafariPreloadSerialization(): boolean {
  if (typeof document === 'undefined') return false
  const relList = document.createElement('link').relList
  // Covers Safari <= 16.6 and all iOS <= 16.7.x browsers (WKWebView).
  // Also matches Firefox <= 114 (in baseline-widely-available), which is slower
  // but safe since serialization avoids deadlocks.
  return !(relList && relList.supports && relList.supports('modulepreload'))
}

type SerializedImportEntry = {
  run: () => Promise<unknown>
  urls: string[] | undefined
  releaseOn: Set<string> | undefined
  unmatchedMark: boolean
  settled: boolean
  trackedUnsettled: boolean
  resolve: (value: unknown) => void
  reject: (reason: unknown) => void
}

type PreloadMarkHandler = ((url: string) => void) & { s?: Set<string> }
type PreloadMarkSlot = PreloadMarkHandler | Set<string> | null | undefined
type PreloadMarkWindow = Record<symbol, PreloadMarkSlot>

/**
 * Serializes dynamic `import()` calls while each chunk graph is fetching,
 * satisfying, and linking to avoid WebKit bug 258540 on Safari < 17.
 * Releases the lock as soon as any unlinked module in the graph begins
 * evaluating (via the injected `Symbol.for("vite:preloadMark")` call), so
 * nested `.then(() => import())` chains, top-level `await import()`, and
 * cross-module top-level `await` barriers do not deadlock. A bounded watchdog
 * timer is armed only when a deadlock is possible: when an active entry
 * depends on an unsettled linked module (for example top-level `await`), when
 * an unmatched mark indicates redirected/mismatched URLs, or as a fallback for
 * URL-less entries (e.g. `modulePreload: false`, custom `resolveDependencies`,
 * or repeated leaf `.then(() => import())` chains after prior modules linked).
 * Fresh fetches with known URLs (and fresh leaf fetches before any module has
 * linked) do not arm the watchdog, so slow networks never prematurely overlap.
 */
export function createDynamicImportSerializer(
  enabled: boolean,
  releaseOnUnlistedMark: boolean = false,
  targetWindow?: PreloadMarkWindow,
  lockTimeout: number = 500,
): (run: () => Promise<unknown>, urls?: string[]) => Promise<unknown> {
  const markKey = Symbol.for('vite:preloadMark')
  const win: PreloadMarkWindow | undefined =
    targetWindow ||
    (typeof window !== 'undefined'
      ? (window as unknown as PreloadMarkWindow)
      : undefined)

  if (!enabled) {
    if (win && (win[markKey] === undefined || win[markKey] instanceof Set)) {
      win[markKey] = null
    }
    return (run) => run()
  }

  function normalizeUrl(url: string): string {
    const queryOrHash = url.search(/[?#]/)
    return queryOrHash === -1 ? url : url.slice(0, queryOrHash)
  }

  const prev = win ? win[markKey] : undefined
  const sharedMarked =
    prev instanceof Set
      ? prev
      : typeof prev === 'function' && prev.s instanceof Set
        ? prev.s
        : new Set<string>()
  const linked = new Set<string>()
  sharedMarked.forEach((url) => {
    linked.add(normalizeUrl(url))
  })
  const unsettledUrls = new Map<string, number>()
  const queue: SerializedImportEntry[] = []
  let active: SerializedImportEntry | undefined
  let draining = false
  let lockTimer: ReturnType<typeof setTimeout> | undefined
  let lockTimerDelay = 0

  function clearLockTimer() {
    if (lockTimer !== undefined) {
      clearTimeout(lockTimer)
      lockTimer = undefined
      lockTimerDelay = 0
    }
  }

  function hasUnsettledLinkedDep(entry: SerializedImportEntry): boolean {
    if (!entry.urls) return false
    for (let i = 0; i < entry.urls.length; i++) {
      const u = entry.urls[i]
      if (
        (!entry.releaseOn || !entry.releaseOn.has(u)) &&
        unsettledUrls.has(u)
      ) {
        return true
      }
    }
    return false
  }

  function getLockTimeout(entry: SerializedImportEntry): number {
    if (lockTimeout <= 0) return 0
    if (
      entry.unmatchedMark ||
      hasUnsettledLinkedDep(entry) ||
      (!entry.releaseOn && (releaseOnUnlistedMark || unsettledUrls.size > 0))
    ) {
      return lockTimeout
    }
    if (!entry.releaseOn && linked.size > 0) {
      return lockTimeout * 4
    }
    return 0
  }

  function syncLockTimer() {
    const delay = active && queue.length > 0 ? getLockTimeout(active) : 0
    if (delay <= 0) {
      clearLockTimer()
      return
    }
    if (
      (lockTimer !== undefined && lockTimerDelay === delay) ||
      typeof setTimeout !== 'function'
    ) {
      return
    }
    clearLockTimer()
    const entry = active!
    lockTimerDelay = delay
    lockTimer = setTimeout(() => {
      lockTimer = undefined
      lockTimerDelay = 0
      release(entry, false)
    }, delay)
  }

  function scheduleDrain() {
    if (draining || active || queue.length === 0) return
    draining = true
    Promise.resolve().then(drain)
  }

  function markUrlsLinked(urls?: string[]) {
    if (!urls) return
    for (let i = 0; i < urls.length; i++) {
      linked.add(urls[i])
      sharedMarked.add(urls[i])
    }
  }

  function finishEntry(entry: SerializedImportEntry) {
    entry.settled = true
    if (entry.trackedUnsettled && entry.urls) {
      entry.trackedUnsettled = false
      for (let i = 0; i < entry.urls.length; i++) {
        const u = entry.urls[i]
        const next = (unsettledUrls.get(u) || 0) - 1
        if (next <= 0) {
          unsettledUrls.delete(u)
        } else {
          unsettledUrls.set(u, next)
        }
      }
      syncLockTimer()
    }
  }

  function release(entry: SerializedImportEntry, markGraphLinked: boolean) {
    if (active !== entry) return
    clearLockTimer()
    if (markGraphLinked) {
      markUrlsLinked(entry.urls)
      if (!entry.settled && !entry.trackedUnsettled && entry.urls) {
        entry.trackedUnsettled = true
        for (let i = 0; i < entry.urls.length; i++) {
          const u = entry.urls[i]
          unsettledUrls.set(u, (unsettledUrls.get(u) || 0) + 1)
        }
      }
    }
    active = undefined
    scheduleDrain()
  }

  function startEntry(entry: SerializedImportEntry, holdsLock: boolean) {
    let promise: Promise<unknown>
    try {
      promise = Promise.resolve(entry.run())
    } catch (err) {
      finishEntry(entry)
      if (holdsLock) release(entry, false)
      entry.reject(err)
      return
    }
    promise.then(
      (value) => {
        markUrlsLinked(entry.urls)
        finishEntry(entry)
        if (holdsLock) release(entry, false)
        entry.resolve(value)
      },
      (err) => {
        finishEntry(entry)
        if (holdsLock) release(entry, false)
        entry.reject(err)
      },
    )
  }

  function drain() {
    draining = false
    while (!active && queue.length > 0) {
      const entry = queue.shift()!
      if (entry.urls && entry.urls.length > 0) {
        if (linked.has(entry.urls[0])) {
          startEntry(entry, false)
          continue
        }
        const releaseOn = new Set<string>()
        for (let i = 0; i < entry.urls.length; i++) {
          const url = entry.urls[i]
          if (!linked.has(url)) {
            releaseOn.add(url)
          }
        }
        if (releaseOn.size === 0) {
          startEntry(entry, false)
          continue
        }
        entry.releaseOn = releaseOn
      }
      active = entry
      startEntry(entry, true)
      if (active === entry) {
        syncLockTimer()
      }
      break
    }
  }

  function isQueuedUrl(url: string): boolean {
    for (let i = 0; i < queue.length; i++) {
      const urls = queue[i].urls
      if (urls && urls.includes(url)) {
        return true
      }
    }
    return false
  }

  function markStarted(rawUrl: string) {
    const url = normalizeUrl(rawUrl)
    const isNew = !linked.has(url)
    linked.add(url)
    sharedMarked.add(url)
    if (active) {
      // Note: if an uncontrolled loader on the same window (e.g. a separate
      // <script type="module"> or @vite-ignore import) evaluates a chunk in
      // active.releaseOn, this assumes active's own graph has entered evaluation.
      const matchesActive = active.releaseOn ? active.releaseOn.has(url) : isNew
      if (matchesActive) {
        release(active, true)
      } else if (releaseOnUnlistedMark && isNew) {
        release(active, false)
      } else if (isNew && !isQueuedUrl(url)) {
        active.unmatchedMark = true
        syncLockTimer()
      }
    }
  }

  if (win) {
    const prevFn = typeof prev === 'function' ? prev : undefined
    const handler: PreloadMarkHandler = function (url: string) {
      if (prevFn) prevFn(url)
      markStarted(url)
    }
    handler.s = sharedMarked
    win[markKey] = handler
  }

  return function serialize(
    run: () => Promise<unknown>,
    urls?: string[],
  ): Promise<unknown> {
    const normalizedUrls =
      urls && urls.length > 0 ? urls.map(normalizeUrl) : undefined
    if (normalizedUrls && linked.has(normalizedUrls[0])) {
      return run()
    }
    return new Promise((resolve, reject) => {
      queue.push({
        run,
        urls: normalizedUrls,
        releaseOn: undefined,
        unmatchedMark: false,
        settled: false,
        trackedUnsettled: false,
        resolve,
        reject,
      })
      scheduleDrain()
      syncLockTimer()
    })
  }
}

function collectDynamicReachableChunks(
  chunks: Record<string, RenderedChunk>,
  isPureCss: (fileName: string) => boolean,
): Set<string> {
  const reachable = new Set<string>()
  const stack: string[] = []
  const enqueue = (fileName: string) => {
    if (
      !reachable.has(fileName) &&
      !isPureCss(fileName) &&
      Object.hasOwn(chunks, fileName)
    ) {
      reachable.add(fileName)
      stack.push(fileName)
    }
  }
  for (const [fileName, chunk] of Object.entries(chunks)) {
    if (chunk.isDynamicEntry) {
      enqueue(fileName)
    }
    for (const dynamicImport of chunk.dynamicImports) {
      enqueue(dynamicImport)
    }
  }
  while (stack.length > 0) {
    const current = chunks[stack.pop()!]
    if (!current) continue
    for (const dep of current.imports) {
      enqueue(dep)
    }
  }
  return reachable
}

export function isCssPreloadUrl(url: URL): boolean {
  return url.pathname.endsWith('.css')
}

function toRelativePath(filename: string, importer: string) {
  const relPath = path.posix.relative(path.posix.dirname(importer), filename)
  return relPath[0] === '.' ? relPath : `./${relPath}`
}

function findPreloadMarker(
  str: string,
  pos: number = 0,
): RegExpExecArray | null {
  preloadMarkerRE.lastIndex = pos
  return preloadMarkerRE.exec(str)
}

/**
 * Pairs each dynamic `import()` with the `__VITE_PRELOAD__` marker that belongs to it.
 *
 * Each import is wrapped as `__vitePreload(factory, __VITE_PRELOAD__)`, so its marker
 * comes right after it. Nested imports nest the wrappers, so the imports and markers
 * form balanced brackets. For example, in `import('a').then(() => import('b'))`, b's
 * marker ends up before a's. Pairing each import with the next marker would give b's
 * marker to both imports and drop a's CSS to `void 0` (#22700). Instead the markers are
 * matched with a stack in one pass, and each marker closes the innermost import that is
 * still open.
 *
 * The returned array is parallel to `imports`. Entry `i` holds the start position of
 * import `i`'s marker, or -1 when the import has no marker.
 */
export function matchImportsToPreloadMarkers(
  code: string,
  imports: readonly DynamicImport[],
): number[] {
  const importMarkerPos = Array.from<number>({ length: imports.length }).fill(
    -1,
  )
  if (imports.length === 0) return importMarkerPos

  const openImports: number[] = []
  let nextImport = 0
  for (
    let marker = findPreloadMarker(code, imports[0].end);
    marker;
    marker = findPreloadMarker(code, marker.index + marker[0].length)
  ) {
    const markerStartPos = marker.index
    while (
      nextImport < imports.length &&
      imports[nextImport].end <= markerStartPos
    ) {
      openImports.push(nextImport++)
    }
    if (openImports.length) {
      importMarkerPos[openImports.pop()!] = markerStartPos
    }
  }
  // #3051: a lone import whose marker isn't placed after it pairs with the only marker
  if (imports.length === 1 && importMarkerPos[0] === -1) {
    importMarkerPos[0] = findPreloadMarker(code)?.index ?? -1
  }

  return importMarkerPos
}

/**
 * Helper for preloading CSS and direct imports of async chunks in parallel to
 * the async chunk itself.
 */

function detectScriptRel() {
  const relList =
    typeof document !== 'undefined' && document.createElement('link').relList
  return relList && relList.supports && relList.supports('modulepreload')
    ? 'modulepreload'
    : 'preload'
}

type PreloadSeen = Record<string, Promise<unknown> | undefined>

export function preloadOnce(
  seen: PreloadSeen,
  href: string,
  preload: () => Promise<unknown> | undefined,
): Promise<unknown> | undefined {
  if (href in seen) return seen[href]

  const promise = preload()
  if (!promise) {
    seen[href] = undefined
    return
  }

  const preloadPromise = promise.then(
    () => {
      seen[href] = undefined
    },
    (err) => {
      delete seen[href]
      throw err
    },
  )
  seen[href] = preloadPromise
  return preloadPromise
}

declare const scriptRel: string
declare const seen: PreloadSeen
declare const failedCssLinks: Record<string, HTMLLinkElement | undefined>
function preload(
  baseModule: () => Promise<unknown>,
  deps?: string[],
  importerUrl?: string,
) {
  let promise: Promise<PromiseSettledResult<unknown>[] | void> =
    Promise.resolve()
  // @ts-expect-error __VITE_IS_MODERN__ will be replaced with boolean later
  if (__VITE_IS_MODERN__ && deps && deps.length > 0) {
    let preloadedHrefs: { all: Set<string>; styles: Set<string> } | undefined
    const cspNonceMeta = document.querySelector<HTMLMetaElement>(
      'meta[property=csp-nonce]',
    )
    // `.nonce` should be used to get along with nonce hiding (https://developer.mozilla.org/en-US/docs/Web/HTML/Global_attributes/nonce#accessing_nonces_and_nonce_hiding)
    // Firefox 67-74 uses modern chunks and supports CSP nonce, but does not support `.nonce`
    // in that case fallback to getAttribute
    const cspNonce = cspNonceMeta?.nonce || cspNonceMeta?.getAttribute('nonce')

    // Promise.allSettled is not supported by Chrome 64-75, Firefox 67-70, Safari 11.1-12.1
    function allSettled<T>(
      promises: Array<T | PromiseLike<T>>,
    ): Promise<PromiseSettledResult<T>[]> {
      return Promise.all(
        promises.map((p) =>
          Promise.resolve(p).then(
            (value: T) => ({ status: 'fulfilled' as const, value }),
            (reason: unknown) => ({ status: 'rejected' as const, reason }),
          ),
        ),
      )
    }

    function importMetaResolve(specifier: string): URL {
      // @ts-expect-error import.meta.resolve is not supported by all browsers we support
      // But `import.meta.resolve` is only needed when build.chunkImportMap is enabled,
      // and that option requires `import.meta.resolve` support.
      if (import.meta.resolve) {
        return new URL(import.meta.resolve(specifier))
      }
      return new URL(specifier, /** #__KEEP__ */ import.meta.url)
    }

    promise = allSettled(
      deps
        .map((depString) => {
          // @ts-expect-error assetsURL is declared before preload.toString()
          depString = assetsURL(depString, importerUrl)
          const dep = importMetaResolve(depString)
          const isCss = isCssPreloadUrl(dep)

          return preloadOnce(seen, dep.href, () => {
            if (preloadedHrefs === undefined) {
              preloadedHrefs = { all: new Set(), styles: new Set() }
              const links = document.getElementsByTagName('link')
              for (let i = links.length - 1; i >= 0; i--) {
                const link = links[i]
                // The `links[i].href` is an absolute URL thanks to browser doing the work
                // for us. See https://html.spec.whatwg.org/multipage/common-dom-interfaces.html#reflecting-content-attributes-in-idl-attributes:idl-domstring-5
                preloadedHrefs.all.add(link.href)
                if (link.rel === 'stylesheet') {
                  preloadedHrefs.styles.add(link.href)
                }
              }
            }

            // check if the file is already preloaded by SSR markup
            // `importMetaResolve` converts `dep` to an absolute URL
            const preloadedHrefSet = isCss
              ? preloadedHrefs.styles
              : preloadedHrefs.all
            const failedCssLink = isCss ? failedCssLinks[dep.href] : undefined
            if (!failedCssLink && preloadedHrefSet.has(dep.href)) {
              return
            }

            const link = document.createElement('link')
            link.rel = isCss ? 'stylesheet' : scriptRel
            if (!isCss) {
              link.as = 'script'
            }
            link.crossOrigin = ''
            link.href = dep.href
            if (cspNonce) {
              link.setAttribute('nonce', cspNonce)
            }
            if (failedCssLink) {
              delete failedCssLinks[dep.href]
            }
            if (failedCssLink?.isConnected) {
              failedCssLink.replaceWith(link)
            } else {
              document.head.appendChild(link)
            }
            if (isCss) {
              return new Promise((res, rej) => {
                const handleSettle = (e: Event) => {
                  link.removeEventListener('load', handleSettle)
                  link.removeEventListener('error', handleSettle)
                  if (e.type === 'error') {
                    failedCssLinks[dep.href] = link
                    rej(new Error(`Unable to preload CSS for ${dep}`))
                  } else {
                    res(e)
                  }
                }
                link.addEventListener('load', handleSettle)
                link.addEventListener('error', handleSettle)
              })
            }
          })
        })
        // skip undefined to be converted to Promise.resolve for performance
        .filter((p) => p !== undefined),
    )
  }

  function handlePreloadError(err: Error) {
    const e = new Event('vite:preloadError', {
      cancelable: true,
    }) as VitePreloadErrorEvent
    e.payload = err
    window.dispatchEvent(e)
    if (!e.defaultPrevented) {
      throw err
    }
  }

  return promise.then((res) => {
    for (const item of res || []) {
      if (item.status !== 'rejected') continue
      handlePreloadError(item.reason)
    }
    return baseModule().catch(handlePreloadError)
  })
}

function getPreloadCode(
  environment: PartialEnvironment,
  renderBuiltUrlBoolean: boolean,
  isRelativeBase: boolean,
  renderBuiltUrlHook: boolean,
) {
  const { modulePreload } = environment.config.build

  const scriptRel =
    modulePreload && modulePreload.polyfill
      ? `'modulepreload'`
      : `/* @__PURE__ */ (${detectScriptRel.toString()})()`

  // There are two different cases for the preload list format in __vitePreload
  //
  // __vitePreload(() => import(asyncChunk), [ ...deps... ])
  //
  // This is maintained to keep backwards compatibility as some users developed plugins
  // using regex over this list to workaround the fact that module preload wasn't
  // configurable.
  const assetsURL = renderBuiltUrlHook
    ? `function(dep, importerUrl) { return /^(?:\\/|\\.\\.?\\/|[a-z][a-z\\d+.-]*:)/i.test(dep) ? new URL(dep, importerUrl).href : dep }`
    : renderBuiltUrlBoolean || isRelativeBase
      ? // If `experimental.renderBuiltUrl` is used, the dependencies might be relative to the current chunk.
        // If relative base is used, the dependencies are relative to the current chunk.
        // The importerUrl is passed as third parameter to __vitePreload in this case
        `function(dep, importerUrl) { return new URL(dep, importerUrl).href }`
      : // If the base isn't relative, then the deps are relative to the projects `outDir` and the base
        // is appended inside __vitePreload too.
        `function(dep) { return ${JSON.stringify(environment.config.base)}+dep }`
  // replace `import` as a workaround for stackblitz: https://stackblitz.com/edit/node-vqfvv8dy?file=index.js
  const preloadMethodCode = preload.toString().replaceAll('𝐢𝐦𝐩𝐨𝐫𝐭', 'import')
  const baseCode = `const scriptRel = ${scriptRel};const assetsURL = ${assetsURL};const seen = {};const failedCssLinks = {};const isCssPreloadUrl = ${isCssPreloadUrl.toString()};const preloadOnce = ${preloadOnce.toString()};`
  if (!hasAffectedSafariTarget(environment.config.build.target)) {
    return `${baseCode}export const ${preloadMethod} = ${preloadMethodCode}`
  }
  const hasCustomResolveDeps = !!(
    modulePreload && modulePreload.resolveDependencies
  )
  const serializeWithoutDeps = modulePreload === false || hasCustomResolveDeps
  const importMetaResolveCode =
    modulePreload === false
      ? ''
      : `function resolvePreloadUrl(specifier) { if (import.meta.resolve) { return new URL(import.meta.resolve(specifier)) } return new URL(specifier, /** #__KEEP__ */ import.meta.url) }`
  const needsSerializeCode = `const needsSafariSerialize = /* @__PURE__ */ (${detectSafariPreloadSerialization.toString()})();`
  const serializerArgs = serializeWithoutDeps
    ? 'needsSafariSerialize, true, void 0, 2000'
    : 'needsSafariSerialize'
  const serializeCode = `const serializeDynamicImport = /* @__PURE__ */ (${createDynamicImportSerializer.toString()})(${serializerArgs});`
  const wrapperBody =
    modulePreload === false
      ? `rawVitePreload(${isModernFlag} && needsSafariSerialize ? () => serializeDynamicImport(baseModule) : baseModule, deps, importerUrl)`
      : `rawVitePreload(${isModernFlag} && needsSafariSerialize ? (() => { const jsDeps = []; if (deps) { for (let i = 0; i < deps.length; i++) { const url = resolvePreloadUrl(assetsURL(deps[i], importerUrl)); if (!isCssPreloadUrl(url)) jsDeps.push(url.href); } } return jsDeps.length > 0 ? () => serializeDynamicImport(baseModule, jsDeps) : ${hasCustomResolveDeps ? '() => serializeDynamicImport(baseModule)' : 'deps && deps.length > 0 ? baseModule : () => serializeDynamicImport(baseModule)'}; })() : baseModule, deps, importerUrl)`
  return `${baseCode}${importMetaResolveCode}${needsSerializeCode}${serializeCode}const rawVitePreload = ${preloadMethodCode};export const ${preloadMethod} = (baseModule, deps, importerUrl) => ${wrapperBody}`
}

function hasPreloadRenderBuiltUrlHook(config: ResolvedConfig): boolean {
  if (config.experimental.renderBuiltUrl) return false

  // Use the declared hooks to choose a preload format before environment
  // filtering. A declared hook can be inactive in a particular environment.
  return config.plugins.some(({ renderBuiltUrl }) => {
    if (!renderBuiltUrl) return false
    const types =
      typeof renderBuiltUrl === 'object' && renderBuiltUrl.filter?.type
    return !types || types.some((type) => type !== 'public')
  })
}

function getImportUrl(
  code: string,
  imported: DynamicImport,
): string | undefined {
  if (!imported.glob && imported.specifier) return imported.specifier
  const rawUrl = code.slice(imported.start, imported.end)
  if (
    (rawUrl[0] === '"' && rawUrl.at(-1) === '"') ||
    (rawUrl[0] === '`' && rawUrl.at(-1) === '`')
  ) {
    return rawUrl.slice(1, -1)
  }
}

/**
 * Build only. During serve this is performed as part of ./importAnalysis.
 */
export function buildImportAnalysisPlugin(config: ResolvedConfig): Plugin[] {
  const getInsertPreload = (environment: PartialEnvironment) =>
    environment.config.consumer === 'client' &&
    !config.isWorker &&
    !config.build.lib

  const suffixedPreloadsByOutput = new WeakMap<
    NormalizedOutputOptions,
    Set<string>
  >()

  const plugin: Plugin = {
    name: 'vite:build-import-analysis',

    renderChunk: {
      filter: { code: isModernFlag },
      handler(code, _chunk, { format }) {
        // make sure we only perform the preload logic in modern builds.
        const re = new RegExp(isModernFlag, 'g')
        const isModern = String(format === 'es')
        const isModernWithPadding =
          isModern + ' '.repeat(isModernFlag.length - isModern.length)
        return {
          code: code.replace(re, isModernWithPadding),
          map: null,
        }
      },
    },

    renderBundle: {
      order: 'post',
      async handler(opts, bundle) {
        const { format } = opts
        if (format !== 'es') {
          return
        }

        const { chunkImportMap, modulePreload, rolldownOptions, target } =
          this.environment.config.build
        const insertPreload = getInsertPreload(this.environment)
        const serializeSafari = insertPreload && hasAffectedSafariTarget(target)
        const cssChunks = cssChunkCache.get(this.environment)
        const pureCssChunks = config.isOutputOptionsForLegacyChunks?.(opts)
          ? undefined
          : cssChunks?.pureCssChunks
        const hasPureCssChunks = !!pureCssChunks?.size
        if (!insertPreload && !hasPureCssChunks) return

        const isPureCss = (fileName: string) =>
          pureCssChunks?.has(fileName) ?? false
        const dynamicReachable = serializeSafari
          ? collectDynamicReachableChunks(bundle, isPureCss)
          : undefined
        const chunks = Object.values(bundle)
        const rewritten = new Map<
          string,
          { code: string; map: SourceMapInput }
        >()

        const cssImportMap = new Map<string, string>()
        const suffixedPreloads =
          chunkImportMap && modulePreload && modulePreload.resolveDependencies
            ? new Set<string>()
            : undefined
        const chunkCssReferences = cssChunks?.chunkCssReferences
        if (chunkImportMap && chunkCssReferences?.size) {
          const mapOptions = rolldownOptions.experimental?.chunkImportMap
          const include =
            typeof mapOptions === 'object' ? mapOptions?.include : undefined
          const includePatterns = include == null ? undefined : arraify(include)
          let hasImportMap = false
          for (const chunk of chunks) {
            const hashed = /!~\{[\w$]{1,17}\}~/.test(chunk.fileName)
            if (
              hashed &&
              includePatterns &&
              !includePatterns.some((pattern) =>
                typeof pattern === 'string'
                  ? pattern === chunk.name
                  : new RegExp(pattern.source, pattern.flags).test(chunk.name),
              )
            ) {
              continue
            }
            hasImportMap ||= hashed
            const referenceId = chunkCssReferences.get(chunk.fileName)
            if (referenceId) {
              cssImportMap.set(
                this.getFileName(referenceId),
                getCssImportMapKey(chunk.fileName),
              )
            }
          }
          // Rolldown emits an import map when at least one hashed chunk matches.
          if (!hasImportMap) cssImportMap.clear()
        }

        await initEsModuleLexer()

        const { base, experimental } = this.environment.config
        const isRelativeBase = base === './' || base === ''
        const useBuiltUrlHook = hasPreloadRenderBuiltUrlHook(
          this.environment.getTopLevelConfig(),
        )
        const assetHooks = getRenderBuiltUrlPlugins(this.environment, 'asset')

        for (const chunk of chunks) {
          const { code, fileName } = chunk
          const cssImports = hasPureCssChunks
            ? new Set(chunk.imports.filter(isPureCss))
            : undefined
          const hasPreloadMarkers =
            insertPreload && code.includes(preloadMarker)
          const needsSafariMark =
            !!dynamicReachable?.has(fileName) && code !== ''
          const needsImportAnalysis =
            hasPreloadMarkers ||
            !!cssImports?.size ||
            (!insertPreload && code.includes('import'))
          if (!needsImportAnalysis && !needsSafariMark) {
            continue
          }

          const s = new MagicString(code)
          const dynamicImports: DynamicImport[] = []
          const chunkDir = path.posix.dirname(fileName)
          const rewrites = needsImportAnalysis
            ? getPreliminaryBuiltImportRewrites(this, fileName)
            : []
          if (needsImportAnalysis) {
            let imports!: readonly Import[]
            try {
              imports = parseWithEsModuleLexer(code)[0]
            } catch (e: any) {
              const loc = numberToPos(code, e.idx)
              this.error({
                name: e.name,
                message: e.message,
                stack: e.stack,
                cause: e.cause,
                pos: e.idx,
                loc: { ...loc, file: chunk.fileName },
                frame: generateCodeFrame(code, loc),
              })
            }

            for (const imported of imports) {
              if (imported.type === 'dynamic') {
                if (hasPreloadMarkers) {
                  dynamicImports.push(imported)
                } else if (!insertPreload) {
                  const url = getImportUrl(code, imported)
                  if (
                    url &&
                    isPureCss(
                      rewrites.find(
                        (rewrite) =>
                          rewrite.type === 'dynamic-import' &&
                          rewrite.rendered === url,
                      )?.target ?? path.posix.join(chunkDir, cleanUrl(url)),
                    )
                  ) {
                    const { importStart, importEnd } = imported
                    const padding =
                      importEnd - importStart - 'Promise.resolve({})'.length
                    s.update(
                      importStart,
                      importEnd,
                      `Promise.resolve({${''.padEnd(padding)}})`,
                    )
                  }
                }
              } else if (
                cssImports?.size &&
                imported.type === 'static' &&
                imported.phase == null &&
                code.startsWith('import', imported.importStart) &&
                cssImports.has(
                  rewrites.find(
                    (rewrite) =>
                      rewrite.type === 'static-import' &&
                      rewrite.rendered === imported.specifier,
                  )?.target ??
                    path.posix.join(chunkDir, cleanUrl(imported.specifier)),
                )
              ) {
                const { importStart } = imported
                const importEnd =
                  imported.importEnd + Number(code[imported.importEnd] === ';')
                s.update(
                  importStart,
                  importEnd,
                  ''.padEnd(importEnd - importStart),
                )
              }
            }
          }

          const rewroteMarkerStartPos = new Set<number>()

          const fileDeps: FileDep[] = []
          const addFileDep = (url: string, runtime = false): number => {
            const index = fileDeps.findIndex(
              (dep) => dep.url === url && dep.runtime === runtime,
            )
            if (index === -1) {
              return fileDeps.push({ url, runtime }) - 1
            } else {
              return index
            }
          }

          if (dynamicImports.length) {
            const importMarkerPos = matchImportsToPreloadMarkers(
              code,
              dynamicImports,
            )

            for (let index = 0; index < dynamicImports.length; index++) {
              const { importStart: expStart, importEnd: expEnd } =
                dynamicImports[index]
              const url = getImportUrl(code, dynamicImports[index])
              let deps = new Set<string>()
              let hasRemovedPureCssChunk = false

              let normalizedFile: string | undefined = undefined
              const jsUrls = new Map<string, string>()

              if (url) {
                const rewrite = rewrites.find(
                  (rewrite) =>
                    rewrite.type === 'dynamic-import' &&
                    rewrite.rendered === url,
                )
                normalizedFile =
                  rewrite?.target ?? path.posix.join(chunkDir, cleanUrl(url))

                deps = new Set(
                  collectPreloadDependencies(
                    normalizedFile,
                    chunk.fileName,
                    (fileName, importer) => {
                      if (!Object.hasOwn(bundle, fileName)) return
                      const dependency = bundle[fileName]
                      const css = new Set(dependency.viteMetadata?.importedCss)
                      const imports: string[] = []
                      for (const imported of dependency.imports) {
                        if (isPureCss(imported)) {
                          for (const file of bundle[imported]?.viteMetadata
                            ?.importedCss ?? []) {
                            css.add(file)
                          }
                        } else {
                          imports.push(imported)
                        }
                      }
                      if (isPureCss(fileName)) return { css }

                      const rewritten =
                        importer === chunk.fileName
                          ? rewrite
                          : getPreliminaryBuiltImportRewrites(
                              this,
                              importer,
                            ).find(
                              (rewrite) =>
                                rewrite.type === 'static-import' &&
                                rewrite.target === fileName,
                            )
                      if (rewritten) {
                        const url = unescapeHashPlaceholders(
                          resolveBuiltImportUrl(
                            rewritten.rendered,
                            importer,
                            base,
                          ),
                          (placeholder) =>
                            rewritten.rendered.includes(placeholder) ||
                            importer.includes(placeholder),
                        )
                        jsUrls.set(
                          fileName,
                          rebaseBuiltImportUrl(url, chunk.fileName),
                        )
                      }
                      return { js: fileName, imports, css }
                    },
                  ),
                )
                if (isPureCss(normalizedFile)) {
                  hasRemovedPureCssChunk = deps.size > 0
                  s.update(expStart, expEnd, 'Promise.resolve({})')
                }
              }

              const markerStartPos = importMarkerPos[index]

              if (markerStartPos > 0) {
                const marker = findPreloadMarker(code, markerStartPos)!
                // the dep list includes the main chunk, so only need to reload when there are actual other deps.
                let depsArray =
                  deps.size > 1 ||
                  // main chunk is removed
                  (hasRemovedPureCssChunk && deps.size > 0)
                    ? modulePreload === false
                      ? // CSS deps use the same mechanism as module preloads, so even if disabled,
                        // we still need to pass these deps to the preload helper in dynamic imports.
                        [...deps].filter((d) => d.endsWith('.css'))
                      : [...deps]
                    : []

                const resolveDependencies = modulePreload
                  ? modulePreload.resolveDependencies
                  : undefined
                if (resolveDependencies && normalizedFile) {
                  // We can't let the user remove css deps as these aren't really preloads, they are just using
                  // the same mechanism as module preloads for this chunk
                  const cssDeps: string[] = []
                  const otherDeps: string[] = []
                  for (const dep of depsArray) {
                    ;(dep.endsWith('.css') ? cssDeps : otherDeps).push(dep)
                  }
                  const resolvedDeps = resolveDependencies(
                    normalizedFile,
                    otherDeps,
                    {
                      hostId: chunk.fileName,
                      hostType: 'js',
                    },
                  )
                  if (suffixedPreloads) {
                    for (const dep of resolvedDeps) {
                      if (cleanUrl(dep) !== dep) suffixedPreloads.add(dep)
                    }
                  }
                  depsArray = [...resolvedDeps, ...cssDeps]
                }

                let renderedDeps: number[]
                if (useBuiltUrlHook) {
                  renderedDeps = depsArray.map((dep) => {
                    const rewritten = jsUrls.get(dep)
                    if (rewritten !== undefined) return addFileDep(rewritten)
                    // Skip URLs added by resolveDependencies.
                    if (
                      assetHooks.length &&
                      dep.endsWith('.css') &&
                      deps.has(dep)
                    ) {
                      const url = toBuiltAssetUrl(
                        this.environment,
                        dep,
                        '',
                        chunk.fileName,
                        relativeBuiltUrl,
                      )
                      const rendered = renderBuiltUrl(
                        this,
                        url,
                        {
                          type: 'asset',
                          hostId: chunk.fileName,
                          hostType: 'js',
                        },
                        assetHooks,
                      )
                      if (rendered !== undefined && rendered !== url) {
                        return addFileDep(rendered)
                      }
                    }
                    const specifier = cssImportMap.get(dep) ?? dep
                    const { file, postfix } = splitFileAndPostfix(specifier)
                    return addFileDep(
                      isExternalUrl(specifier)
                        ? specifier
                        : toBuiltAssetUrl(
                            this.environment,
                            file,
                            postfix,
                            chunk.fileName,
                            relativeBuiltUrl,
                          ),
                    )
                  })
                } else if (experimental.renderBuiltUrl) {
                  renderedDeps = depsArray.map((dep) => {
                    dep = cssImportMap.get(dep) ?? dep
                    const replacement = toOutputFilePathInJS(
                      this.environment,
                      dep,
                      'asset',
                      chunk.fileName,
                      'js',
                      toRelativePath,
                    )
                    const usesPlaceholder = (placeholder: string) =>
                      dep.includes(placeholder) ||
                      chunk.fileName.includes(placeholder)

                    if (typeof replacement === 'string') {
                      return addFileDep(
                        unescapeHashPlaceholders(replacement, usesPlaceholder),
                      )
                    }

                    return addFileDep(
                      unescapeHashPlaceholders(
                        replacement.runtime,
                        usesPlaceholder,
                      ),
                      true,
                    )
                  })
                } else {
                  renderedDeps = depsArray.map((dep) => {
                    const d = cssImportMap.get(dep) ?? dep
                    // With a relative base, preload URLs are relative to the importing chunk.
                    return isRelativeBase
                      ? addFileDep(toRelativePath(d, chunk.fileName))
                      : addFileDep(d)
                  })
                }

                s.update(
                  markerStartPos,
                  markerStartPos + marker[0].length,
                  renderedDeps.length > 0
                    ? `__vite__mapDeps([${renderedDeps.join(',')}])`
                    : `[]`,
                )
                rewroteMarkerStartPos.add(markerStartPos)
              }
            }
          }

          if (fileDeps.length > 0 || needsSafariMark) {
            const fileStartIndex = getFileStartIndex(code)
            let prefix = ''
            if (fileDeps.length > 0) {
              const fileDepsCode = `[${fileDeps
                .map((fileDep) =>
                  fileDep.runtime ? fileDep.url : JSON.stringify(fileDep.url),
                )
                .join(',')}]`

              prefix += `const __vite__mapDeps=(i,m=__vite__mapDeps,d=(m.f||(m.f=${fileDepsCode})))=>i.map(i=>d[i]);\n`
            }
            if (needsSafariMark) {
              prefix += SAFARI_PRELOAD_MARK_STMT
            }
            // inject extra code at the top or next line of hashbang
            s.prependLeft(fileStartIndex, prefix)
          }

          // there may still be markers due to inlined dynamic imports, remove
          // all the markers regardless
          let marker = hasPreloadMarkers ? findPreloadMarker(code) : null
          while (marker) {
            const markerStartPos = marker.index
            if (!rewroteMarkerStartPos.has(markerStartPos)) {
              s.update(
                markerStartPos,
                markerStartPos + marker[0].length,
                'void 0',
              )
            }
            marker = findPreloadMarker(code, markerStartPos + marker[0].length)
          }

          if (s.hasChanged()) {
            rewritten.set(fileName, {
              code: s.toString(),
              map: this.environment.config.build.sourcemap
                ? s.generateMap({ hires: 'boundary' })
                : null,
            })
          }
        }
        if (suffixedPreloads?.size) {
          suffixedPreloadsByOutput.set(opts, suffixedPreloads)
        }
        return rewritten
      },
    },
  }

  return [
    plugin,
    {
      name: 'vite:legacy-import-map',
      applyToEnvironment(environment) {
        return (
          !!config.isOutputOptionsForLegacyChunks &&
          environment.config.build.chunkImportMap
        )
      },
      generateBundle(opts, bundle) {
        if (
          opts.format !== 'es' ||
          !config.isOutputOptionsForLegacyChunks?.(opts)
        )
          return
        const importMap = getImportMap(bundle, this.environment.config)
        if (importMap) {
          this.emitFile({
            type: 'asset',
            fileName: 'importmap.legacy.json',
            source: importMap.asset.source,
          })
          delete bundle[getImportMapFilename(this.environment.config)]
        }
      },
    },
    {
      name: 'vite:preload-import-map',
      applyToEnvironment(environment) {
        const { chunkImportMap, modulePreload } = environment.config.build
        return !!(
          chunkImportMap &&
          modulePreload &&
          modulePreload.resolveDependencies
        )
      },
      renderStart(opts) {
        suffixedPreloadsByOutput.delete(opts)
      },
      generateBundle: {
        // Rolldown has emitted the map, and Vite has yet to inline it in HTML.
        order: 'pre',
        handler(opts, bundle) {
          const suffixedPreloads = suffixedPreloadsByOutput.get(opts)
          if (!suffixedPreloads) return
          suffixedPreloadsByOutput.delete(opts)

          const { config } = this.environment
          const importMap = getImportMap(bundle, config)
          if (!importMap) return
          const { imports } = importMap.content
          const aliases = new Map(
            Object.entries(imports).map(([alias, url]) => [url, alias]),
          )
          const finalFileNames = new Map<string, string>()
          for (const chunk of Object.values(bundle)) {
            if (chunk.type === 'chunk') {
              finalFileNames.set(chunk.preliminaryFileName, chunk.fileName)
            }
          }
          for (const dep of suffixedPreloads) {
            const { file, postfix } = splitFileAndPostfix(dep)
            const fileName = finalFileNames.get(path.posix.normalize(file))
            if (fileName) {
              const url = config.base + fileName
              const alias = aliases.get(url)
              if (alias) imports[alias + postfix] ??= url + postfix
            }
          }
          importMap.asset.source = JSON.stringify(importMap.content)
        },
      },
    },
    perEnvironmentPlugin('native:import-analysis-build', (environment) => {
      const { base, experimental } = environment.config
      const hasConfigCallback = !!experimental.renderBuiltUrl
      const hasHook = hasPreloadRenderBuiltUrlHook(
        environment.getTopLevelConfig(),
      )
      const isRelativeBase = base === './' || base === ''
      return nativeBuildImportAnalysisPlugin({
        preloadCode: getPreloadCode(
          environment,
          hasConfigCallback,
          isRelativeBase,
          hasHook,
        ),
        insertPreload: getInsertPreload(environment),
        renderBuiltUrl: hasConfigCallback || hasHook,
        isRelativeBase,
      })
    }),
  ]
}
