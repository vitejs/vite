import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import escapeHTML from 'escape-html'
import MagicString from 'magic-string'
import type { DefaultTreeAdapterMap, Token } from 'parse5'
import type { SourceMapInput } from 'rolldown'
import type { Connect } from '#dep-types/connect'
import type { PreviewServer, ResolvedConfig, ViteDevServer } from '../..'
import { BUNDLED_DEV_GENERATION_META_NAME } from '../../../shared/constants'
import { cleanUrl, moduleUrlToBrowserUrl } from '../../../shared/utils'
import { getNodeAssetAttributes } from '../../assetSource'
import { CLIENT_PUBLIC_PATH, FS_PREFIX } from '../../constants'
import { getHmrImplementation } from '../../plugins/clientInjections'
import type { IndexHtmlTransformHook } from '../../plugins/html'
import {
  addToHTMLProxyCache,
  applyHtmlTransforms,
  extractImportExpressionFromClassicScript,
  findNeedTransformStyleAttribute,
  getScriptInfo,
  htmlEnvHook,
  htmlProxyResult,
  injectCspNonceMetaTagHook,
  injectToHead,
  injectNonceAttributeTagHook,
  nodeIsElement,
  overwriteAttrValue,
  postImportMapHook,
  preImportMapHook,
  removeViteIgnoreAttr,
  resolveHtmlTransforms,
  traverseHtml,
} from '../../plugins/html'
import { checkPublicFile } from '../../publicDir'
import {
  decodeURIIfPossible,
  ensureWatchedFile,
  getHash,
  injectQuery,
  isCSSRequest,
  isDevServer,
  isJSRequest,
  isParentDirectory,
  normalizePath,
  processSrcSetSync,
  tryStatSync,
} from '../../utils'
import {
  addHtmlRequestToSafeModulePaths,
  getHtmlAssetFetchDest,
  htmlUrlToRequestUrl,
} from '../htmlSafeModulePaths'
import { browserUrlToModuleUrl, moduleUrlToFilePath } from '../moduleUrl'
import {
  BasicMinimalPluginContext,
  basePluginContextMeta,
} from '../pluginContainer'
import { send } from '../send'
import { getCodeWithSourcemap, injectSourcesContent } from '../sourcemap'
import { checkLoadingAccess, respondWithAccessDenied } from './static'

interface AssetNode {
  start: number
  end: number
  code: string
}

interface InlineStyleAttribute {
  index: number
  location: Token.Location
  code: string
}

export function createDevHtmlTransformFn(
  config: ResolvedConfig,
): (
  server: ViteDevServer,
  url: string,
  html: string,
  originalUrl?: string,
) => Promise<string> {
  const [preHooks, normalHooks, postHooks] = resolveHtmlTransforms(
    config.plugins,
  )
  const transformHooks = [
    preImportMapHook(config),
    injectCspNonceMetaTagHook(config),
    ...preHooks,
    htmlEnvHook(config),
    devHtmlHook,
    ...normalHooks,
    ...postHooks,
    injectNonceAttributeTagHook(config),
    postImportMapHook(config),
  ]
  const pluginContext = new BasicMinimalPluginContext(
    { ...basePluginContextMeta, watchMode: true },
    config.logger,
  )
  return (
    server: ViteDevServer,
    url: string,
    html: string,
    originalUrl?: string,
  ): Promise<string> => {
    return applyHtmlTransforms(html, transformHooks, pluginContext, {
      path: url,
      filename: getHtmlFilename(url, server),
      server,
      originalUrl,
    })
  }
}

function getHtmlFilename(url: string, server: ViteDevServer) {
  return moduleUrlToFilePath(
    decodeURIComponent(cleanUrl(url)),
    server.config.root,
  )
}

function shouldPreTransform(url: string, config: ResolvedConfig) {
  return (
    !checkPublicFile(url, config) && (isJSRequest(url) || isCSSRequest(url))
  )
}

const wordCharRE = /\w/

function isBareRelative(url: string) {
  return wordCharRE.test(url[0]) && !url.includes(':')
}

const multipleLeadingSlashesRE = /^\/{2,}/g

const devHtmlHook: IndexHtmlTransformHook = async (
  html,
  { path: htmlPath, filename, server, originalUrl },
) => {
  // There's no way to express a relative URL that starts with `//`. URLs starting with `//` is relative to the scheme.
  // The relative URL is needed to generate the URL in script tags and link tags.
  // We replace `//` with `/` here for workaround, which is the best we can do.
  if (htmlPath.startsWith('//')) {
    htmlPath = htmlPath.replace(multipleLeadingSlashesRE, '/')
  }

  const { config, watcher } = server!
  const base = config.base || '/'
  const decodedBase = config.decodedBase || '/'

  let proxyModulePath: string
  let proxyModuleUrl: string

  const trailingSlash = htmlPath.endsWith('/')
  if (!trailingSlash && tryStatSync(filename)?.isFile()) {
    ensureWatchedFile(watcher, filename, config.root)
    // If htmlPath is a /@fs/ URL (e.g. vitest-browser always uses this form
    // for testerHtmlPath), normalise to an absolute FS path so proxyCacheUrl
    // is always root-relative.
    proxyModulePath = htmlPath.startsWith(FS_PREFIX) ? filename : htmlPath
    proxyModuleUrl = htmlPath
  } else {
    // There are users of vite.transformIndexHtml calling it with url '/'
    // for SSR integrations #7993, filename is root for this case
    // A user may also use a valid name for a virtual html file
    // Mark the path as virtual in both cases so sourcemaps aren't processed
    // and ids are properly handled
    const validPath = `${htmlPath}${trailingSlash ? 'index.html' : ''}`
    proxyModulePath = `\0${validPath}`
    proxyModuleUrl = proxyModulePath
  }
  const s = new MagicString(html)
  let inlineModuleIndex = -1
  // The key to the proxyHtml cache is decoded, as it will be compared
  // against decoded URLs by the HTML plugins.
  const proxyCacheUrl = decodeURI(
    cleanUrl(proxyModulePath).replace(normalizePath(config.root), ''),
  )
  const styleUrl: AssetNode[] = []
  const inlineStyles: InlineStyleAttribute[] = []
  const inlineModuleUrls: string[] = []
  const safeModulePathRegistrations: Promise<void>[] = []
  const processNodeUrl = (
    url: string,
    useSrcSetReplacer: boolean,
    fetchDest?: string,
    scriptType?: 'module' | 'classic',
  ): string => {
    const replacer = (url: string) => {
      // Prefix absolute URLs with base, and relative URLs when serving the SPA
      // fallback so they resolve from the root HTML document.
      if (
        (url[0] === '/' && url[1] !== '/') ||
        ((url[0] === '.' || isBareRelative(url)) &&
          originalUrl &&
          originalUrl !== '/' &&
          htmlPath === '/index.html')
      ) {
        url = path.posix.join(config.base, url)
      }

      const requestUrl = htmlUrlToRequestUrl(url, base, {
        path: htmlPath,
        originalUrl,
      })
      if (!requestUrl) return url

      if (scriptType) {
        const decodedUrl = decodeURIIfPossible(requestUrl)
        if (decodedUrl === undefined) return url
        const moduleUrl = browserUrlToModuleUrl(decodedUrl, '')
        const mod =
          server!.environments.client.moduleGraph.urlToModuleMap.get(moduleUrl)
        if (mod && mod.lastHMRTimestamp > 0) {
          url = injectQuery(url, `t=${mod.lastHMRTimestamp}`)
        }
        if (scriptType === 'module' && shouldPreTransform(decodedUrl, config)) {
          preTransformRequest(server!, moduleUrl)
        }
      }

      if (scriptType !== 'classic') {
        safeModulePathRegistrations.push(
          addHtmlRequestToSafeModulePaths(requestUrl, server!, fetchDest),
        )
      }
      return url
    }

    return useSrcSetReplacer
      ? processSrcSetSync(url, ({ url }) => replacer(url))
      : replacer(url)
  }

  const addInlineModule = (
    node: DefaultTreeAdapterMap['element'],
    ext: 'js',
  ) => {
    inlineModuleIndex++

    const contentNode = node.childNodes[0] as DefaultTreeAdapterMap['textNode']

    const code = contentNode.value

    let map: SourceMapInput | undefined
    if (proxyModulePath[0] !== '\0') {
      map = new MagicString(html)
        .snip(
          contentNode.sourceCodeLocation!.startOffset,
          contentNode.sourceCodeLocation!.endOffset,
        )
        .generateMap({ hires: 'boundary' })
      map.sources = [filename]
      map.file = filename
    }

    // add HTML Proxy to Map
    addToHTMLProxyCache(config, proxyCacheUrl, inlineModuleIndex, { code, map })

    // inline js module. convert to src="proxy" (dev only, base is never relative)
    const moduleUrl = `${proxyModuleUrl}?html-proxy&index=${inlineModuleIndex}.${ext}`
    inlineModuleUrls.push(moduleUrl)
    const browserUrl = moduleUrlToBrowserUrl(moduleUrl, decodedBase)
    if (config.server.fs.strict === 'extended') {
      safeModulePathRegistrations.push(
        addHtmlRequestToSafeModulePaths(moduleUrl, server!, 'script'),
      )
    }

    s.update(
      node.sourceCodeLocation!.startOffset,
      node.sourceCodeLocation!.endOffset,
      `<script type="module" src="${escapeHTML(browserUrl)}"></script>`,
    )
    preTransformRequest(server!, moduleUrl)
  }

  await traverseHtml(html, filename, config.logger.warn, (node) => {
    if (!nodeIsElement(node)) {
      return
    }

    // script tags
    if (node.nodeName === 'script') {
      const { src, srcSourceCodeLocation, isModule, isIgnored } =
        getScriptInfo(node)

      if (isIgnored) {
        removeViteIgnoreAttr(s, node.sourceCodeLocation!)
      } else if (src) {
        const processedUrl = processNodeUrl(
          src.value,
          /* useSrcSetReplacer */ false,
          'script',
          isModule ? 'module' : 'classic',
        )
        if (processedUrl !== src.value) {
          overwriteAttrValue(s, srcSourceCodeLocation!, processedUrl)
        }
      } else if (isModule && node.childNodes.length) {
        addInlineModule(node, 'js')
      } else if (node.childNodes.length) {
        const scriptNode = node.childNodes.at(
          -1,
        ) as DefaultTreeAdapterMap['textNode']
        for (const {
          url,
          start,
          end,
        } of extractImportExpressionFromClassicScript(scriptNode)) {
          const processedUrl = processNodeUrl(url, false, 'script')
          if (processedUrl !== url) {
            s.update(start, end, processedUrl)
          }
        }
      }
    }

    const inlineStyle = findNeedTransformStyleAttribute(node)
    if (inlineStyle) {
      inlineModuleIndex++
      inlineStyles.push({
        index: inlineModuleIndex,
        location: inlineStyle.location!,
        code: inlineStyle.attr.value,
      })
    }

    if (node.nodeName === 'style' && node.childNodes.length) {
      const children = node.childNodes[0] as DefaultTreeAdapterMap['textNode']
      styleUrl.push({
        start: children.sourceCodeLocation!.startOffset,
        end: children.sourceCodeLocation!.endOffset,
        code: children.value,
      })
    }

    // elements with [href/src] attrs
    const assetAttributes = getNodeAssetAttributes(
      node,
      config.html?.additionalAssetSources,
    )
    for (const attr of assetAttributes) {
      if (attr.type === 'remove') {
        s.remove(attr.location.startOffset, attr.location.endOffset)
      } else {
        const processedUrl = processNodeUrl(
          attr.value,
          attr.type === 'srcset',
          getHtmlAssetFetchDest(node.nodeName, attr.key, attr.attributes),
        )
        if (processedUrl !== attr.value) {
          overwriteAttrValue(s, attr.location, processedUrl)
        }
      }
    }
  })

  await Promise.all(safeModulePathRegistrations)

  // invalidate the module so the newly cached contents will be served
  const clientModuleGraph = server?.environments.client.moduleGraph
  if (clientModuleGraph) {
    await Promise.all(
      inlineModuleUrls.map(async (url) => {
        const module = await clientModuleGraph._getUnresolvedUrlToModule(url)
        if (module) {
          clientModuleGraph.invalidateModule(module)
        }
      }),
    )
  }

  await Promise.all([
    ...styleUrl.map(async ({ start, end, code }, index) => {
      const url = `${proxyModulePath}?html-proxy&direct&index=${index}.css`

      // ensure module in graph after successful load
      const mod =
        await server!.environments.client.moduleGraph.ensureEntryFromUrl(
          url,
          false,
        )

      const result =
        await server!.environments.client.pluginContainer.transform(
          code,
          mod.id!,
        )
      let content = ''
      if (result.map && 'version' in result.map) {
        if (result.map.mappings) {
          await injectSourcesContent(result.map, proxyModulePath, config.logger)
        }
        content = getCodeWithSourcemap('css', result.code, result.map)
      } else {
        content = result.code
      }
      s.overwrite(start, end, content)
    }),
    ...inlineStyles.map(async ({ index, location, code }) => {
      // will transform with css plugin and cache result with css-post plugin
      const url = `${proxyModulePath}?html-proxy&inline-css&style-attr&index=${index}.css`

      const mod =
        await server!.environments.client.moduleGraph.ensureEntryFromUrl(
          url,
          false,
        )

      await server?.environments.client.pluginContainer.transform(code, mod.id!)

      const hash = getHash(cleanUrl(mod.id!))
      const result = htmlProxyResult.get(`${hash}_${index}`)
      overwriteAttrValue(s, location, result ?? '')
    }),
  ])

  html = s.toString()

  // Insert the client script after authored classic scripts but before the
  // first module script or modulepreload link, so a classic script can
  // insert an import map at runtime before any module load is triggered.
  // Module scripts are deferred and execute in document order, so the
  // client still runs before the entry module.
  const clientScript = `<script type="module" src="${escapeHTML(
    path.posix.join(base, CLIENT_PUBLIC_PATH),
  )}"></script>`
  const firstModuleRE =
    /[ \t]*<script[^>]*type\s*=\s*(?:"module"|'module'|module)[^>]*>|[ \t]*<link[^>]*rel\s*=\s*(?:"modulepreload"|'modulepreload'|modulepreload)[\s\S]*?>/i
  const firstModuleIndex = html.search(firstModuleRE)
  // If the first module script is in the body and no classic script sits
  // between </head> and it, keep the client script in the head instead:
  // postImportMapHook moves the authored import map to just before the
  // first module script, so a client script in the body would drag the
  // import map out of <head>.
  const classicScriptRE = /<script\b[^>]*>/gi
  const headCloseIndex = html.search(/<\/head>/i)
  let insertIndex = firstModuleIndex
  if (
    firstModuleIndex >= 0 &&
    headCloseIndex >= 0 &&
    headCloseIndex < firstModuleIndex &&
    !classicScriptRE.test(html.slice(headCloseIndex, firstModuleIndex))
  ) {
    insertIndex = headCloseIndex
  }
  if (insertIndex >= 0) {
    html =
      html.slice(0, insertIndex) + clientScript + '\n' + html.slice(insertIndex)
  } else if (headCloseIndex >= 0) {
    html = html.replace(/([ \t]*)<\/head>/i, `$1${clientScript}\n$&`)
  } else {
    html = clientScript + '\n' + html
  }

  return { html, tags: [] }
}

export function indexHtmlMiddleware(
  root: string,
  server: ViteDevServer | PreviewServer,
): Connect.NextHandleFunction {
  const isDev = isDevServer(server)
  const fullBundle = isDev && server.environments.client.bundledDev

  // Keep the named function. The name is visible in debug logs via `DEBUG=connect:dispatcher ...`
  return async function viteIndexHtmlMiddleware(req, res, next) {
    if (res.writableEnded) {
      return next()
    }

    const url = req.url && cleanUrl(req.url)
    // htmlFallbackMiddleware appends '.html' to URLs
    if (url?.endsWith('.html') && req.headers['sec-fetch-dest'] !== 'script') {
      if (fullBundle) {
        let pathname
        try {
          pathname = decodeURIComponent(url)
        } catch {
          // ignore malformed URI
          return next()
        }
        const filePath = pathname.slice(1) // remove first /

        let file = fullBundle.memoryFiles.get(filePath)
        let isOutputFile = true
        if (!file && fullBundle.hasBuildOutput) {
          return next()
        }
        const secFetchDest = req.headers['sec-fetch-dest']
        const isDocumentRequest = [
          'document',
          'iframe',
          'frame',
          'fencedframe',
          '',
          undefined,
        ].includes(secFetchDest)
        if (isDocumentRequest) {
          if (await fullBundle.prepareOutputForPageLoad()) {
            file = undefined
          } else {
            // the output may have been rebuilt meanwhile
            file = fullBundle.memoryFiles.get(filePath)
            if (!file && fullBundle.hasBuildOutput) {
              return next()
            }
          }
          if (!file) {
            file = {
              source: await generateFallbackHtml(server),
            }
            isOutputFile = false
          }
        }
        if (!file) {
          return next()
        }

        const html =
          typeof file.source === 'string'
            ? file.source
            : Buffer.from(file.source).toString('utf-8')
        const headers = server.config.server.headers
        const generation = fullBundle.outputGeneration
        if (generation === undefined || !isOutputFile) {
          return send(req, res, html, 'html', { headers, etag: file.etag })
        }
        // The page starts at the generation of the output it loads. It goes
        // in the HTML, so that the output code stays the same when only the
        // generation moved. The etag is then calculated from this HTML.
        const htmlWithGeneration = injectToHead(
          html,
          [
            {
              tag: 'meta',
              attrs: {
                name: BUNDLED_DEV_GENERATION_META_NAME,
                content: String(generation),
              },
              injectTo: 'head-prepend',
            },
          ],
          true,
        )
        return send(req, res, htmlWithGeneration, 'html', { headers })
      }

      let filePath: string
      if (isDev) {
        filePath = moduleUrlToFilePath(decodeURIComponent(url), root)
      } else {
        filePath = normalizePath(
          path.resolve(path.join(root, decodeURIComponent(url))),
        )
      }

      if (isDev) {
        const servingAccessResult = checkLoadingAccess(
          server.environments.client,
          filePath,
        )
        if (servingAccessResult === 'denied') {
          return respondWithAccessDenied(filePath, server, res)
        }
        if (servingAccessResult === 'fallback') {
          return next()
        }
        servingAccessResult satisfies 'allowed'
      } else {
        // `server.fs` options does not apply to the preview server.
        // But we should disallow serving files outside the output directory.
        if (!isParentDirectory(root, filePath)) {
          return next()
        }
      }

      if (fs.existsSync(filePath)) {
        const headers = isDev
          ? server.config.server.headers
          : server.config.preview.headers

        try {
          let html = await fsp.readFile(filePath, 'utf-8')
          if (isDev) {
            html = await server.transformIndexHtml(url, html, req.originalUrl)
          }
          return send(req, res, html, 'html', { headers })
        } catch (e) {
          return next(e)
        }
      }
    }
    next()
  }
}

/** Warm a decoded ModuleURL for a client-side HTML dependency. */
function preTransformRequest(server: ViteDevServer, url: string) {
  if (!server.config.server.preTransformRequests) return

  server.environments.client.warmupRequest(url)
}

async function generateFallbackHtml(server: ViteDevServer) {
  const hmrRuntime = await getHmrImplementation(server.config)
  // The charset must be declared: the inlined HMR runtime contains non-ASCII
  // characters, and without it browsers may decode this page with a legacy
  // encoding (e.g. GBK), corrupting the inline module script below.
  return /* html */ `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <script>globalThis.__vite_is_fallback_page__ = true</script>
  <script type="module">
    ${hmrRuntime.replaceAll('</script>', '<\\/script>')}
  </script>
  <style>
    :root {
      --page-bg: #ffffff;
      --text-color: #1d1d1f;
      --spinner-track: #f5f5f7;
      --spinner-accent: #0071e3;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --page-bg: #1e1e1e;
        --text-color: #f5f5f5;
        --spinner-track: #424242;
      }
    }

    body {
      margin: 0;
      min-height: 100vh;
      display: flex;
      background-color: var(--page-bg);
      color: var(--text-color);
    }

    .container {
      margin: auto;
      padding: 2rem;
      text-align: center;
      border-radius: 1rem;
    }

    .spinner {
      width: 3rem;
      height: 3rem;
      margin: 2rem auto;
      border: 3px solid var(--spinner-track);
      border-top-color: var(--spinner-accent);
      border-radius: 50%;
      animation: spin 1s linear infinite;
    }

    @keyframes spin { to { transform: rotate(360deg) } }
  </style>
</head>
<body>
  <div class="container">
    <h1>Bundling in progress</h1>
    <p>The page will automatically reload when ready.</p>
    <div class="spinner"></div>
  </div>
</body>
</html>
`
}
