import type { ErrorPayload, HotPayload } from '#types/hmrPayload'
import type { ViteHotContext } from '#types/hot'
import type { BundledDevHMRClient } from '../shared/bundledDevHmr'
import { setupForwardConsoleHandler } from '../shared/forwardConsole'
import { HMRClient, HMRContext } from '../shared/hmr'
import { createHMRHandler } from '../shared/hmrHandler'
import {
  createWebSocketModuleRunnerTransport,
  normalizeModuleRunnerTransport,
} from '../shared/moduleRunnerTransport'
import { moduleUrlToBrowserUrl } from '../shared/utils'
import type { RuntimeErrorsToast } from './overlay'
import {
  ErrorOverlay,
  cspNonce,
  overlayId,
  runtimeErrorsToastId,
} from './overlay'
// @ts-expect-error internal virtual module
import '@vite/env'

// injected by the hmr plugin when served
declare const __BASE__: string
declare const __SERVER_HOST__: string
declare const __HMR_PROTOCOL__: string | null
declare const __HMR_HOSTNAME__: string | null
declare const __HMR_PORT__: number | null
declare const __HMR_DIRECT_TARGET__: string
declare const __HMR_BASE__: string
declare const __HMR_TIMEOUT__: number
declare const __HMR_ENABLE_OVERLAY__: boolean
declare const __HMR_RUNTIME_ERRORS__: boolean
declare const __WS_TOKEN__: string
declare const __SERVER_FORWARD_CONSOLE__: any

console.debug('[vite] connecting...')

const importMetaUrl = new URL(import.meta.url)

// use server configuration, then fallback to inference
const serverHost = __SERVER_HOST__
const socketProtocol =
  __HMR_PROTOCOL__ || (importMetaUrl.protocol === 'https:' ? 'wss' : 'ws')
const hmrPort = __HMR_PORT__
const socketHost = `${__HMR_HOSTNAME__ || importMetaUrl.hostname}:${
  hmrPort || importMetaUrl.port
}${__HMR_BASE__}`
const directSocketHost = __HMR_DIRECT_TARGET__
export const base = __BASE__ || '/'
const hmrTimeout = __HMR_TIMEOUT__
const wsToken = __WS_TOKEN__
const forwardConsole = __SERVER_FORWARD_CONSOLE__
const runtimeErrors = __HMR_RUNTIME_ERRORS__
const enableOverlay = __HMR_ENABLE_OVERLAY__

const runtimeErrorList: Error[] = []
const runtimeErrorResolvedList: Promise<ErrorPayload['err']>[] = []
const pendingRuntimeErrorRequests = new Map<
  string,
  (resolved: ErrorPayload['err']) => void
>()
export const transport = normalizeModuleRunnerTransport(
  (() => {
    let wsTransport = createWebSocketModuleRunnerTransport({
      createConnection: () =>
        new WebSocket(
          `${socketProtocol}://${socketHost}?token=${wsToken}`,
          'vite-hmr',
        ),
      pingInterval: hmrTimeout,
    })

    return {
      async connect(handlers) {
        try {
          await wsTransport.connect(handlers)
        } catch (e) {
          // only use fallback when port is inferred and was not connected before to prevent confusion
          if (!hmrPort) {
            wsTransport = createWebSocketModuleRunnerTransport({
              createConnection: () =>
                new WebSocket(
                  `${socketProtocol}://${directSocketHost}?token=${wsToken}`,
                  'vite-hmr',
                ),
              pingInterval: hmrTimeout,
            })
            try {
              await wsTransport.connect(handlers)
              console.info(
                '[vite] Direct websocket connection fallback. Check out https://vite.dev/config/server-options.html#server-hmr to remove the previous connection error.',
              )
            } catch (e) {
              if (
                e instanceof Error &&
                e.message.includes('WebSocket closed without opened.')
              ) {
                const currentScriptHostURL = new URL(import.meta.url)
                const currentScriptHost =
                  currentScriptHostURL.host +
                  currentScriptHostURL.pathname.replace(/@vite\/client$/, '')
                console.error(
                  '[vite] failed to connect to websocket.\n' +
                    'your current setup:\n' +
                    `  (browser) ${currentScriptHost} <--[HTTP]--> ${serverHost} (server)\n` +
                    `  (browser) ${socketHost} <--[WebSocket (failing)]--> ${directSocketHost} (server)\n` +
                    'Check out your Vite / network configuration and https://vite.dev/config/server-options.html#server-hmr .',
                )
              }
            }
            return
          }
          console.error(`[vite] failed to connect to websocket (${e}). `)
          throw e
        }
      },
      async disconnect() {
        await wsTransport.disconnect()
      },
      send(data) {
        wsTransport.send(data)
      },
    }
  })(),
)

let willUnload = false
if (typeof window !== 'undefined') {
  // window can be misleadingly defined in a worker if using define (see #19307)
  window.addEventListener?.('beforeunload', () => {
    willUnload = true
  })

  if (enableOverlay && runtimeErrors) {
    window.addEventListener?.('error', (event) => {
      // `ErrorEvent` doesn't necessarily have `ErrorEvent.error`.
      // Use `ErrorEvent.message` as fallback e.g. for ResizeObserver error.
      // https://developer.mozilla.org/en-US/docs/Web/API/ErrorEvent/error
      // https://developer.mozilla.org/en-US/docs/Web/API/ResizeObserver#observation_errors
      const error =
        event.error ?? (event.message ? new Error(event.message) : event)
      handlerRuntimeError(error)
    })
    window.addEventListener?.('unhandledrejection', (event) => {
      handlerRuntimeError(event.reason)
    })
  }
}

const directQueryRE = /(^\?|&)(?:direct(?:=[^&]*)?(?:&|$))+/g
const trailingSeparatorRE = /^\?$|&$/

function removeDirectQuery(search: string): string {
  // Keep bare query flags such as lang.scss intact.
  return search.replace(directQueryRE, '$1').replace(trailingSeparatorRE, '')
}

function cleanUrl(pathname: string): string {
  const url = new URL(pathname, 'http://vite.dev')
  return url.pathname + removeDirectQuery(url.search)
}

let isFirstUpdate = true
const outdatedLinkTags = new WeakSet<HTMLLinkElement>()

const debounceReload = (time: number) => {
  let timer: ReturnType<typeof setTimeout> | null
  return () => {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    timer = setTimeout(() => {
      location.reload()
    }, time)
  }
}
export const pageReload = debounceReload(20)

const hmrClient = new HMRClient(
  {
    error: (err) => console.error('[vite]', err),
    debug: (...msg) => console.debug('[vite]', ...msg),
  },
  transport,
  async function importUpdatedModule({
    acceptedPath,
    timestamp,
    explicitImportRequired,
    isWithinCircularImport,
  }) {
    const [acceptedPathWithoutQuery, query] = acceptedPath.split(`?`)
    const moduleUrl = `${acceptedPathWithoutQuery}?${explicitImportRequired ? 'import&' : ''}t=${timestamp}${
      query ? `&${query}` : ''
    }`
    const browserUrl = moduleUrlToBrowserUrl(moduleUrl, base)
    const importPromise = import(/* @vite-ignore */ browserUrl)
    if (isWithinCircularImport) {
      importPromise.catch(() => {
        console.info(
          `[hmr] ${acceptedPath} failed to apply HMR as it's within a circular import. Reloading page to reset the execution order. ` +
            `To debug and break the circular import, you can run \`vite --debug hmr\` to log the circular dependency path if a file change triggered it.`,
        )
        pageReload()
      })
    }
    return await importPromise
  },
)
// set by the full-bundle-mode entry (`bundledDevClient.ts`); the `import type` above keeps
// `BundledDevHMRClient` compile-time only, so `client.mjs` bundles no bundled-dev code
let bundledDevClient: BundledDevHMRClient | undefined
export function registerBundledDevClient(client: BundledDevHMRClient): void {
  bundledDevClient = client
}
transport.connect!(createHMRHandler(handleMessage))

setupForwardConsoleHandler(transport, forwardConsole)

// if this is the first update and there's already an error overlay, it means the
// page opened with existing server compile error and the whole module script failed
// to load (since one of the nested imports is 500). in this case a normal update
// won't work and a full reload is needed.
export function clearOverlayOrReloadOnFirstUpdate(): 'reload' | 'continue' {
  if (hasDocument) {
    if (isFirstUpdate && hasErrorOverlay()) {
      location.reload()
      return 'reload'
    }
    if (enableOverlay) {
      clearErrorOverlay()
    }
    isFirstUpdate = false
  }
  return 'continue'
}

async function handleMessage(payload: HotPayload) {
  const activeHmrClient = bundledDevClient ?? hmrClient
  switch (payload.type) {
    case 'connected':
      console.debug(`[vite] connected.`)
      break
    case 'bundled-dev-update':
      bundledDevClient!.handlePush(payload)
      break
    case 'update':
      await activeHmrClient.notifyListeners('vite:beforeUpdate', payload)
      if (clearOverlayOrReloadOnFirstUpdate() === 'reload') {
        return
      }
      await Promise.all(
        payload.updates.map(async (update): Promise<void> => {
          if (update.type === 'js-update') {
            return hmrClient.queueUpdate(update)
          }

          // css-update
          // this is only sent when a css file referenced with <link> is updated
          const { path, timestamp } = update
          const searchUrl = cleanUrl(path)
          // can't use querySelector with `[href*=]` here since the link may be
          // using relative paths so we need to use link.href to grab the full
          // URL for the include check.
          const el = Array.from(
            document.querySelectorAll<HTMLLinkElement>('link'),
          ).find(
            (e) =>
              !outdatedLinkTags.has(e) && cleanUrl(e.href).includes(searchUrl),
          )

          if (!el) {
            return
          }

          const moduleUrl = `${searchUrl}${searchUrl.includes('?') ? '&' : '?'}t=${timestamp}`
          const browserUrl = moduleUrlToBrowserUrl(moduleUrl, base)

          // rather than swapping the href on the existing tag, we will
          // create a new link tag. Once the new stylesheet has loaded we
          // will remove the existing link tag. This removes a Flash Of
          // Unstyled Content that can occur when swapping out the tag href
          // directly, as the new stylesheet has not yet been loaded.
          return new Promise((resolve) => {
            const newLinkTag = el.cloneNode() as HTMLLinkElement
            newLinkTag.href = new URL(browserUrl, el.href).href
            const removeOldEl = () => {
              el.remove()
              console.debug(`[vite] css hot updated: ${searchUrl}`)
              resolve()
            }
            newLinkTag.addEventListener('load', removeOldEl)
            newLinkTag.addEventListener('error', removeOldEl)
            outdatedLinkTags.add(el)
            el.after(newLinkTag)
          })
        }),
      )
      await activeHmrClient.notifyListeners('vite:afterUpdate', payload)
      break
    case 'custom': {
      await activeHmrClient.notifyListeners(payload.event, payload.data)
      if (payload.event === 'vite:runtime-error:response') {
        const response = payload.data
        const resolve = pendingRuntimeErrorRequests.get(response.id)
        if (resolve) {
          pendingRuntimeErrorRequests.delete(response.id)
          resolve({
            message: response.message,
            stack: response.stack,
            loc: response.loc,
            frame: response.frame,
          })
        }
      }
      if (payload.event === 'vite:ws:disconnect') {
        if (hasDocument && !willUnload) {
          console.log(`[vite] server connection lost. Polling for restart...`)
          const socket = payload.data.webSocket as WebSocket
          const url = new URL(socket.url)
          url.search = '' // remove query string including `token`
          await waitForSuccessfulPing(url.href)
          location.reload()
        }
      }
      break
    }
    case 'full-reload':
      if (
        payload.ifFallback &&
        bundledDevClient &&
        !bundledDevClient.isFallbackPage()
      ) {
        break
      }
      await activeHmrClient.notifyListeners('vite:beforeFullReload', payload)
      if (hasDocument) {
        if (payload.path && payload.path.endsWith('.html')) {
          // if html file is edited, only reload the page if the browser is
          // currently on that page.
          const pagePath = decodeURI(location.pathname)
          const payloadPath = base + payload.path.slice(1)
          if (
            pagePath === payloadPath ||
            payload.path === '/index.html' ||
            (pagePath.endsWith('/') && pagePath + 'index.html' === payloadPath)
          ) {
            pageReload()
          }
          return
        } else {
          pageReload()
        }
      }
      break
    case 'prune':
      await activeHmrClient.notifyListeners('vite:beforePrune', payload)
      await activeHmrClient.prunePaths(payload.paths)
      break
    case 'error': {
      bundledDevClient?.recordError()
      await activeHmrClient.notifyListeners('vite:error', payload)
      if (hasDocument) {
        const err = payload.err
        if (enableOverlay) {
          createErrorOverlay(err)
        } else {
          console.error(
            `[vite] Internal Server Error\n${err.message}\n${err.stack}`,
          )
        }
      }
      break
    }
    case 'ping': // noop
      break
    default: {
      const check: never = payload
      return check
    }
  }
}

const hasDocument = 'document' in globalThis

function createErrorOverlay(
  err: ErrorPayload['err'] | Error,
  runtimeErrors: boolean = false,
) {
  clearErrorOverlay()
  const { customElements } = globalThis
  if (customElements) {
    const ErrorOverlayConstructor = customElements.get(overlayId)!
    document.body.appendChild(
      new ErrorOverlayConstructor(err, true, runtimeErrors),
    )
  }
}

function clearErrorOverlay() {
  document.querySelectorAll<ErrorOverlay>(overlayId).forEach((n) => n.close())
}

function hasErrorOverlay() {
  return document.querySelectorAll(overlayId).length
}

function createRuntimeToast(errs: Error[], toggleDetail: () => void) {
  clearRuntimeToast()
  const { customElements } = globalThis
  if (customElements) {
    const RuntimeErrorsToastConstructor =
      customElements.get(runtimeErrorsToastId)!
    document.body.appendChild(
      new RuntimeErrorsToastConstructor(errs, toggleDetail, () => {
        // Clear both parallel lists when the toast is explicitly dismissed
        runtimeErrorList.length = 0
        runtimeErrorResolvedList.length = 0
      }),
    )
  }
}

function clearRuntimeToast() {
  document
    .querySelectorAll<RuntimeErrorsToast>(runtimeErrorsToastId)
    .forEach((n) => n.close())
}

function hasRuntimeToast() {
  return document.querySelectorAll(runtimeErrorsToastId).length
}

function updateRuntimeToast() {
  const toast = document.querySelector<RuntimeErrorsToast>(runtimeErrorsToastId)
  if (toast) {
    if (runtimeErrorList.length === 0) {
      toast.close()
    } else {
      toast.updateErrorList(runtimeErrorList)
    }
  }
}

function handlerRuntimeError(err: Error) {
  const resolvedPromise = sendForSourcemapResolution(err)

  runtimeErrorList.push(err)
  runtimeErrorResolvedList.push(resolvedPromise)

  if (hasRuntimeToast()) {
    const toast =
      document.querySelector<RuntimeErrorsToast>(runtimeErrorsToastId)!
    toast.updateErrorList(runtimeErrorList)
    return
  }
  createRuntimeToast(runtimeErrorList, async () => {
    runtimeErrorList.shift()
    const resolvedErr = await runtimeErrorResolvedList.shift()!
    createErrorOverlay(resolvedErr, true)
    updateRuntimeToast()
  })
}

/**
 * Send a runtime error to the dev server for sourcemap resolution.
 * Falls back to the raw error after a timeout if the server does not respond.
 */
function sendForSourcemapResolution(
  error: Error,
): Promise<ErrorPayload['err']> {
  const fallback: ErrorPayload['err'] = {
    message: error.message,
    stack: error.stack || `${error.name}: ${error.message}`,
  }
  return new Promise((resolve) => {
    const id = Math.random().toString(36).slice(2)
    const timeout = setTimeout(() => {
      if (pendingRuntimeErrorRequests.delete(id)) {
        resolve(fallback)
      }
    }, 5000)
    pendingRuntimeErrorRequests.set(id, (resolved) => {
      clearTimeout(timeout)
      resolve(resolved)
    })
    try {
      transport.send({
        type: 'custom',
        event: 'vite:runtime-error',
        data: {
          id,
          name: error.name,
          message: error.message,
          stack: error.stack,
        },
      })
    } catch {
      clearTimeout(timeout)
      pendingRuntimeErrorRequests.delete(id)
      resolve(fallback)
    }
  })
}

function waitForSuccessfulPing(socketUrl: string) {
  const useMainThreadFallback = () => {
    const visibilityManager: VisibilityManager = {
      currentState: document.visibilityState,
      listeners: new Set(),
    }
    const onVisibilityChange = () => {
      visibilityManager.currentState = document.visibilityState
      for (const listener of visibilityManager.listeners) {
        listener(visibilityManager.currentState)
      }
    }
    document.addEventListener('visibilitychange', onVisibilityChange)
    return waitForSuccessfulPingInternal(socketUrl, visibilityManager)
  }

  if (typeof SharedWorker === 'undefined') {
    return useMainThreadFallback()
  }

  // needs to be inlined to
  //   - load the worker after the server is closed
  //   - make it work with backend integrations
  const blob = new Blob(
    [
      '"use strict";',
      `const waitForSuccessfulPingInternal = ${waitForSuccessfulPingInternal.toString()};`,
      `const fn = ${pingWorkerContentMain.toString()};`,
      `fn(${JSON.stringify(socketUrl)})`,
    ],
    { type: 'application/javascript' },
  )
  const objURL = URL.createObjectURL(blob)

  let sharedWorker: SharedWorker
  try {
    sharedWorker = new SharedWorker(objURL)
  } catch (error) {
    URL.revokeObjectURL(objURL)
    // Trusted Types enforcement rejects string worker URLs.
    if (error instanceof TypeError) {
      return useMainThreadFallback()
    }
    throw error
  }
  return new Promise<void>((resolve, reject) => {
    const onVisibilityChange = () => {
      sharedWorker.port.postMessage({ visibility: document.visibilityState })
    }
    document.addEventListener('visibilitychange', onVisibilityChange)

    sharedWorker.port.addEventListener('message', (event) => {
      document.removeEventListener('visibilitychange', onVisibilityChange)
      sharedWorker.port.close()

      const data: { type: 'success' } | { type: 'error'; error: Error } =
        event.data
      if (data.type === 'error') {
        reject(data.error)
        return
      }
      resolve()
    })

    onVisibilityChange()
    sharedWorker.port.start()
  })
}

type VisibilityManager = {
  currentState: DocumentVisibilityState
  listeners: Set<(newVisibility: DocumentVisibilityState) => void>
}

function pingWorkerContentMain(socketUrl: string) {
  self.addEventListener('connect', (_event) => {
    const event = _event as MessageEvent
    const port = event.ports[0]

    if (!socketUrl) {
      port.postMessage({
        type: 'error',
        error: new Error('socketUrl not found'),
      })
      return
    }

    const visibilityManager: VisibilityManager = {
      currentState: 'visible',
      listeners: new Set(),
    }
    port.addEventListener('message', (event) => {
      const { visibility } = event.data
      visibilityManager.currentState = visibility
      console.debug('[vite] new window visibility', visibility)
      for (const listener of visibilityManager.listeners) {
        listener(visibility)
      }
    })
    port.start()

    console.debug('[vite] connected from window')
    waitForSuccessfulPingInternal(socketUrl, visibilityManager).then(
      () => {
        console.debug('[vite] ping successful')
        try {
          port.postMessage({ type: 'success' })
        } catch (error) {
          port.postMessage({ type: 'error', error })
        }
      },
      (error) => {
        console.debug('[vite] error happened', error)
        try {
          port.postMessage({ type: 'error', error })
        } catch (error) {
          port.postMessage({ type: 'error', error })
        }
      },
    )
  })
}

async function waitForSuccessfulPingInternal(
  socketUrl: string,
  visibilityManager: VisibilityManager,
  ms = 1000,
) {
  function wait(ms: number) {
    return new Promise((resolve) => setTimeout(resolve, ms))
  }

  async function ping() {
    try {
      const socket = new WebSocket(socketUrl, 'vite-ping')
      return new Promise<boolean>((resolve) => {
        function onOpen() {
          resolve(true)
          close()
        }
        function onError() {
          resolve(false)
          close()
        }
        function close() {
          socket.removeEventListener('open', onOpen)
          socket.removeEventListener('error', onError)
          socket.close()
        }
        socket.addEventListener('open', onOpen)
        socket.addEventListener('error', onError)
      })
    } catch {
      return false
    }
  }

  function waitForWindowShow(visibilityManager: VisibilityManager) {
    return new Promise<void>((resolve) => {
      const onChange = (newVisibility: DocumentVisibilityState) => {
        if (newVisibility === 'visible') {
          resolve()
          visibilityManager.listeners.delete(onChange)
        }
      }
      visibilityManager.listeners.add(onChange)
    })
  }

  if (await ping()) {
    return
  }
  await wait(ms)

  while (true) {
    if (visibilityManager.currentState === 'visible') {
      if (await ping()) {
        break
      }
      await wait(ms)
    } else {
      await waitForWindowShow(visibilityManager)
    }
  }
}

const sheetsMap = new Map<string, HTMLStyleElement>()
const linkSheetsMap = new Map<string, HTMLLinkElement>()

// collect existing style elements that may have been inserted during SSR
// to avoid FOUC or duplicate styles
if ('document' in globalThis) {
  document
    .querySelectorAll<HTMLStyleElement>('style[data-vite-dev-id]')
    .forEach((el) => {
      sheetsMap.set(el.getAttribute('data-vite-dev-id')!, el)
    })
  document
    .querySelectorAll<HTMLLinkElement>(
      'link[rel="stylesheet"][data-vite-dev-id]',
    )
    .forEach((el) => {
      linkSheetsMap.set(el.getAttribute('data-vite-dev-id')!, el)
    })
}

// all css imports should be inserted at the same position
// because after build it will be a single css file
let lastInsertedStyle: HTMLStyleElement | undefined

export function updateStyle(id: string, content: string): void {
  if (linkSheetsMap.has(id)) return

  let style = sheetsMap.get(id)
  if (!style) {
    style = document.createElement('style')
    style.setAttribute('type', 'text/css')
    style.setAttribute('data-vite-dev-id', id)
    style.textContent = content
    if (cspNonce) {
      style.setAttribute('nonce', cspNonce)
    }

    if (!lastInsertedStyle) {
      document.head.appendChild(style)

      // reset lastInsertedStyle after async
      // because dynamically imported css will be split into a different file
      setTimeout(() => {
        lastInsertedStyle = undefined
      }, 0)
    } else {
      lastInsertedStyle.insertAdjacentElement('afterend', style)
    }
    lastInsertedStyle = style
  } else if (style.textContent !== content) {
    // skip identical css, e.g. in a server rendered style: rewriting it still
    // replaces the stylesheet, which can re-create the font faces it declares
    style.textContent = content
  }
  sheetsMap.set(id, style)
}

export function removeStyle(id: string): void {
  if (linkSheetsMap.has(id)) {
    // re-select elements since HMR can replace links
    document
      .querySelectorAll<HTMLLinkElement>(
        `link[rel="stylesheet"][data-vite-dev-id="${CSS.escape(id)}"]`,
      )
      .forEach((el) => el.remove())
    linkSheetsMap.delete(id)
  }
  const style = sheetsMap.get(id)
  if (style) {
    document.head.removeChild(style)
    sheetsMap.delete(id)
  }
}

export function createHotContext(moduleUrl: string): ViteHotContext {
  return new HMRContext(hmrClient, moduleUrl)
}

/**
 * urls here are dynamic import() urls that couldn't be statically analyzed
 */
export function injectQuery(url: string, queryToInject: string): string {
  // skip urls that won't be handled by vite
  if (url[0] !== '.' && url[0] !== '/') {
    return url
  }

  // can't use pathname from URL since it may be relative like ../
  const pathname = url.replace(/[?#].*$/, '')
  const { search, hash } = new URL(url, 'http://vite.dev')

  return `${pathname}?${queryToInject}${search ? `&` + search.slice(1) : ''}${
    hash || ''
  }`
}

export { ErrorOverlay }
