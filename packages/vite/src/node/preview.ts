import fs from 'node:fs'
import path from 'node:path'
import compression from '@polka/compression'
import { disableCache } from '@voidzero-dev/vite-task-client'
import connect from 'connect'
import corsMiddleware from 'cors'
import sirv from 'sirv'
import type { Connect } from '#dep-types/connect'
import { resolveConfig } from './config'
import type { InlineConfig, ResolvedConfig } from './config'
import { DEFAULT_PREVIEW_PORT } from './constants'
import type { CommonServerOptions } from './http'
import {
  httpServerStart,
  resolveHttpServer,
  resolveHttpsConfig,
  setClientErrorHandler,
} from './http'
import { printServerUrls } from './logger'
import type { MinimalPluginContextWithoutEnvironment } from './plugin'
import { createPreviewWatcher } from './previewWatch'
import type {
  HttpServer,
  ResolvedServerOptions,
  ResolvedServerUrls,
} from './server'
import { createServerCloseFn } from './server'
import { baseMiddleware } from './server/middlewares/base'
import { hostValidationMiddleware } from './server/middlewares/hostCheck'
import { htmlFallbackMiddleware } from './server/middlewares/htmlFallback'
import { indexHtmlMiddleware } from './server/middlewares/indexHtml'
import { notFoundMiddleware } from './server/middlewares/notFound'
import { proxyMiddleware } from './server/middlewares/proxy'
import { openBrowser } from './server/openBrowser'
import {
  BasicMinimalPluginContext,
  basePluginContextMeta,
} from './server/pluginContainer'
import { bindCLIShortcuts } from './shortcuts'
import type { BindCLIShortcutsOptions, ShortcutsState } from './shortcuts'
import type { RequiredExceptFor } from './typeUtils'
import {
  getServerUrlByHost,
  normalizePath,
  resolveHostname,
  resolveServerUrls,
  setupSIGTERMListener,
  shouldServeFile,
  teardownSIGTERMListener,
} from './utils'

export interface PreviewOptions extends CommonServerOptions {
  /**
   * Reload pages when files in the build output directory change.
   * @default false
   */
  watch?: boolean
}

export interface ResolvedPreviewOptions extends RequiredExceptFor<
  PreviewOptions,
  'host' | 'https' | 'proxy'
> {}

export function resolvePreviewOptions(
  preview: PreviewOptions | undefined,
  server: ResolvedServerOptions,
): ResolvedPreviewOptions {
  // The preview server inherits every CommonServerOption from the `server` config
  // except for the port to enable having both the dev and preview servers running
  // at the same time without extra configuration
  return {
    port: preview?.port ?? DEFAULT_PREVIEW_PORT,
    strictPort: preview?.strictPort ?? server.strictPort,
    host: preview?.host ?? server.host,
    allowedHosts: preview?.allowedHosts ?? server.allowedHosts,
    https: preview?.https ?? server.https,
    open: preview?.open ?? server.open,
    proxy: preview?.proxy ?? server.proxy,
    cors: preview?.cors ?? server.cors,
    headers: preview?.headers ?? server.headers,
    watch: preview?.watch ?? false,
  }
}

export interface PreviewServer {
  /**
   * The resolved vite config object
   */
  config: ResolvedConfig
  /**
   * Stop the server.
   */
  close(): Promise<void>
  /**
   * A connect app instance.
   * - Can be used to attach custom middlewares to the preview server.
   * - Can also be used as the handler function of a custom http server
   *   or as a middleware in any connect-style Node.js frameworks
   *
   * https://github.com/senchalabs/connect#use-middleware
   */
  middlewares: Connect.Server
  /**
   * native Node http server instance
   */
  httpServer: HttpServer
  /**
   * The resolved urls Vite prints on the CLI (URL-encoded). Returns `null`
   * if the server is not listening on any port.
   */
  resolvedUrls: ResolvedServerUrls | null
  /**
   * Print server urls
   */
  printUrls(): void
  /**
   * Bind CLI shortcuts
   */
  bindCLIShortcuts(options?: BindCLIShortcutsOptions<PreviewServer>): void
  /**
   * @internal
   */
  _shortcutsState?: ShortcutsState<PreviewServer>
}

export type PreviewServerHook = (
  this: MinimalPluginContextWithoutEnvironment,
  server: PreviewServer,
) => (() => void) | void | Promise<(() => void) | void>

export type ClosePreviewServerHook = (
  this: MinimalPluginContextWithoutEnvironment,
) => void | Promise<void>

/**
 * Starts the Vite server in preview mode, to simulate a production deployment
 */
export async function preview(
  inlineConfig: InlineConfig = {},
): Promise<PreviewServer> {
  // The preview server is a long-running, interactive process whose
  // responses cannot be replayed from a cache.
  disableCache()

  const config = await resolveConfig(
    inlineConfig,
    'serve',
    'production',
    'production',
    true,
  )

  const clientOutDir = config.environments.client.build.outDir
  const distDir = path.resolve(config.root, clientOutDir)
  if (
    !fs.existsSync(distDir) &&
    // error if no plugins implement `configurePreviewServer`
    config.plugins.every(
      (plugin) =>
        !plugin.configurePreviewServer || plugin.name === 'vite:command-lock',
    ) &&
    // error if called in CLI only. programmatic usage could access `httpServer`
    // and affect file serving
    process.argv[1]?.endsWith(path.normalize('bin/vite.js')) &&
    process.argv[2] === 'preview'
  ) {
    throw new Error(
      `The directory "${clientOutDir}" does not exist. Did you build your project?`,
    )
  }

  const httpsOptions = await resolveHttpsConfig(config.preview.https)
  const app = connect() as Connect.Server
  const httpServer = await resolveHttpServer(app, httpsOptions)
  setClientErrorHandler(httpServer, config.logger)

  const options = config.preview
  const logger = config.logger

  const closeHttpServer = createServerCloseFn(httpServer)
  let watcher: ReturnType<typeof createPreviewWatcher> | undefined

  // Promise used by `server.close()` to ensure `closeServer()` is only called once
  let closeServerPromise: Promise<void> | undefined
  const closeServer = async () => {
    teardownSIGTERMListener(closeServerAndExit)

    await Promise.all([watcher?.close(), closeHttpServer()])
    server.resolvedUrls = null

    // Run `closePreviewServer` plugin hooks after the server has been torn down.
    const closePreviewServerContext = new BasicMinimalPluginContext(
      { ...basePluginContextMeta, watchMode: false },
      config.logger,
    )
    await Promise.all(
      config
        .getSortedPluginHooks('closePreviewServer')
        .map((hook) => hook.call(closePreviewServerContext)),
    )
  }

  const server: PreviewServer = {
    config,
    middlewares: app,
    httpServer,
    async close() {
      if (!closeServerPromise) {
        closeServerPromise = closeServer()
      }
      return closeServerPromise
    },
    resolvedUrls: null,
    printUrls() {
      if (server.resolvedUrls) {
        printServerUrls(server.resolvedUrls, options.host, logger.info)
      } else {
        throw new Error('Cannot print server URLs before server is listening.')
      }
    },
    bindCLIShortcuts(options) {
      bindCLIShortcuts(server as PreviewServer, options)
    },
  }

  const closeServerAndExit = async (_: unknown, exitCode?: number) => {
    try {
      await server.close()
    } finally {
      process.exitCode ??= exitCode ? 128 + exitCode : undefined
      process.exit()
    }
  }

  setupSIGTERMListener(closeServerAndExit)

  try {
    // cors
    const { cors } = config.preview
    if (cors !== false) {
      app.use(corsMiddleware(typeof cors === 'boolean' ? {} : cors))
    }

    // host check (to prevent DNS rebinding attacks)
    const { allowedHosts } = config.preview
    // no need to check for HTTPS as HTTPS is not vulnerable to DNS rebinding attacks
    if (allowedHosts !== true && !config.preview.https) {
      app.use(hostValidationMiddleware(allowedHosts, true))
    }

    // apply server hooks from plugins
    const configurePreviewServerContext = new BasicMinimalPluginContext(
      { ...basePluginContextMeta, watchMode: false },
      config.logger,
    )
    const postHooks: ((() => void) | void)[] = []
    for (const hook of config.getSortedPluginHooks('configurePreviewServer')) {
      postHooks.push(await hook.call(configurePreviewServerContext, server))
    }

    // proxy
    const { proxy } = config.preview
    if (proxy) {
      app.use(proxyMiddleware(httpServer, proxy, config))
    }

    // Compression defers response listeners until the first write, but a poll
    // needs to observe disconnects before it sends any data.
    if (options.watch) {
      watcher = createPreviewWatcher(distDir, config)
      await watcher.ready
      app.use(watcher.middleware)
    }

    app.use(
      compression({
        // Compress text and structured data, plus mime-db types such as WebAssembly.
        mimes: /text|javascript|\/json|xml|application\/wasm/i,
      }),
    )

    // base
    if (config.base !== '/') {
      app.use(baseMiddleware(config.rawBase, false))
    }

    // static assets
    const headers = config.preview.headers
    const viteAssetMiddleware = (...args: readonly [any, any?, any?]) =>
      sirv(distDir, {
        etag: true,
        dev: true,
        extensions: [],
        ignores: false,
        setHeaders(res) {
          if (headers) {
            for (const name in headers) {
              res.setHeader(name, headers[name]!)
            }
          }
        },
        shouldServe(filePath) {
          // Direct HTML requests need the same reload script as fallback pages.
          if (watcher && filePath.endsWith('.html')) return false
          return shouldServeFile(filePath, distDir)
        },
      })(...args)

    app.use(viteAssetMiddleware)

    // html fallback
    const htmlFallback = config.appType === 'spa' || config.appType === 'mpa'
    if (htmlFallback) {
      app.use(htmlFallbackMiddleware(distDir, config.appType === 'spa'))
    }

    // apply post server hooks from plugins
    postHooks.forEach((fn) => fn && fn())

    if (htmlFallback || watcher) {
      app.use(
        indexHtmlMiddleware(normalizePath(distDir), server, watcher?.getScript),
      )
    }

    if (htmlFallback) {
      // handle 404s
      app.use(notFoundMiddleware())
    }

    const hostname = await resolveHostname(options.host)

    httpServer.prependOnceListener('listening', () => {
      server.resolvedUrls = resolveServerUrls(
        httpServer,
        config.preview,
        hostname,
        httpsOptions,
        config,
      )
    })

    await httpServerStart(httpServer, {
      port: options.port,
      strictPort: options.strictPort,
      host: hostname.host,
      logger,
    })

    if (options.open) {
      const url = getServerUrlByHost(server.resolvedUrls, options.host)
      if (url) {
        const path =
          typeof options.open === 'string'
            ? new URL(options.open, url).href
            : url
        openBrowser(path, true, logger)
      }
    }

    return server as PreviewServer
  } catch (e) {
    // close everything we started, because the caller never gets a server to call
    // close() on when preview() rejects. This goes through server.close() because
    // plugins wrap it, and the closePreviewServer hook releases what they started.
    try {
      await server.close()
    } catch {}
    throw e
  }
}
