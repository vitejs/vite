import { once } from 'node:events'
import type { ServerResponse } from 'node:http'
import chokidar from 'chokidar'
import type { Connect } from '#dep-types/connect'
import { cleanUrl, joinUrlSegments } from '../shared/utils'
import type { ResolvedConfig } from './config'
import type { HtmlTagDescriptor } from './plugins/html'
import { send } from './server/send'

function previewWatchClient() {
  const url = new URL(/** #__KEEP__ */ import.meta.url)
  url.pathname += '/poll'

  // Release the connection while the page is in the back/forward cache.
  window.addEventListener('pageshow', async () => {
    const controller = new AbortController()
    window.addEventListener('pagehide', () => controller.abort(), {
      once: true,
    })
    const { signal } = controller
    while (!signal.aborted) {
      try {
        const response = await fetch(url, { signal })
        if (response.status === 204) continue
        if (response.status === 205) {
          // A build may empty outDir long before it writes the new HTML.
          const page = await fetch(location.href, {
            method: 'HEAD',
            headers: { Accept: 'text/html' },
            cache: 'no-store',
            signal,
          })
          if (page.ok) return location.reload()

          // Wait for the next output change, including writes during the probe.
          const version = response.headers.get('X-Vite-Preview-Version')
          if (page.status === 404 && version) {
            url.searchParams.set('v', version)
            continue
          }
        }
      } catch {
        if (signal.aborted) return
      }
      await new Promise((resolve) => setTimeout(resolve, 1000))
    }
  })
}

interface PreviewWatcher {
  ready: Promise<unknown>
  middleware: Connect.NextHandleFunction
  getScript(): HtmlTagDescriptor
  close(): Promise<void>
}

export function createPreviewWatcher(
  distDir: string,
  config: ResolvedConfig,
): PreviewWatcher {
  const startedAt = Date.now()
  const watcher = chokidar.watch(distDir, {
    ignoreInitial: true,
    disableGlobbing: true,
    atomic: false,
    alwaysStat: process.platform === 'darwin',
  })
  const clientPath = joinUrlSegments(config.base, '/@vite/preview-watch')
  const pollPath = clientPath + '/poll'
  const pending = new Map<ServerResponse, string>()
  let version = startedAt
  let timer: NodeJS.Timeout | undefined

  function checkForUpdate(res: ServerResponse, url: string) {
    if (url !== `${pollPath}?v=${version}`) {
      res.writeHead(205, { 'X-Vite-Preview-Version': version }).end()
    }
  }

  watcher.on('error', (error) => {
    config.logger.error(`file watcher error: ${error.message}`)
  })
  watcher.on('all', (_event, _path, stats) => {
    // FSEvents can replay writes from before the initial scan.
    if (process.platform === 'darwin' && stats && stats.ctimeMs < startedAt)
      return

    // Update the version immediately so pages served during the debounce
    // window can already observe the latest output.
    version++
    clearTimeout(timer)
    timer = setTimeout(() => {
      timer = undefined
      for (const [res, url] of pending) checkForUpdate(res, url)
    }, 100)
  })

  const client = `(${previewWatchClient.toString()})()`
  const middleware: Connect.NextHandleFunction = (req, res, next) => {
    if (req.method !== 'GET') return next()
    const path = cleanUrl(req.url!)
    if (path === clientPath) {
      return send(req, res, client, 'js', {
        headers: config.preview.headers,
      })
    }
    if (path !== pollPath) return next()

    res.setHeader('Cache-Control', 'no-store')
    pending.set(res, req.url!)
    const timeout = setTimeout(() => res.writeHead(204).end(), 30_000)
    res.once('close', () => {
      clearTimeout(timeout)
      pending.delete(res)
    })
    // A change may have happened before the client connected or between polls.
    if (!timer) checkForUpdate(res, req.url!)
  }

  return {
    ready: once(watcher, 'ready'),
    middleware,
    getScript(): HtmlTagDescriptor {
      return {
        tag: 'script',
        attrs: {
          type: 'module',
          src: `${clientPath}?v=${version}`,
          nonce: config.html?.cspNonce || false,
        },
      }
    },
    close() {
      clearTimeout(timer)
      for (const res of pending.keys()) res.end()
      return watcher.close()
    },
  }
}
