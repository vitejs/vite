import type {
  IncomingMessage,
  OutgoingHttpHeaders,
  ServerResponse,
} from 'node:http'
import path from 'node:path'
import convertSourceMap from 'convert-source-map'
import getEtag from 'etag'
import type { SourceMap } from 'rolldown'
import { createDebugger, removeTimestampQuery } from '../utils'
import {
  genFallbackSourceMap,
  getCodeWithSourcemap,
  getCodeWithSourcemapUrl,
} from './sourcemap'

const debug = createDebugger('vite:send', {
  onlyWhenFocused: true,
})

const alias: Record<string, string | undefined> = {
  js: 'text/javascript',
  css: 'text/css',
  html: 'text/html',
  json: 'application/json',
}

export interface SendOptions {
  etag?: string
  cacheControl?: string
  headers?: OutgoingHttpHeaders
  map?: SourceMap | { mappings: '' } | null
}

/**
 * Sourcemaps larger than this (JSON size in bytes) are served as a separate
 * `.map` request instead of being inlined as a base64 data URL. Inlining
 * bloats a large module's response (the map in #23407 was 72% of a 7.85MB
 * response), and when the tab's renderer is starved the oversized response
 * sits in socket backpressure while the request looks pending. Below the
 * threshold the whole response fits in the OS socket buffers and finishes
 * even while the renderer is frozen, so inlining is kept for the common
 * case. The 1MB value is a judgement call, not a measurement: a maintainer
 * read on the threshold (and whether it should be configurable) is still
 * open on #23407.
 */
export const INLINE_SOURCEMAP_LIMIT: number = 1024 * 1024

function getExternalSourcemapUrl(req: IncomingMessage): string {
  // Reference the sourcemap as a separate request, served by
  // transformMiddleware's `.map` handler from the module's transform
  // result (or regenerated there for the fallback map). The timestamp
  // query is stripped so the URL matches the module's registered URL;
  // any other query is kept after `.map` so the handler resolves the
  // same module (getModuleByUrl strips `?import` and the timestamp).
  const url = removeTimestampQuery(req.url!)
  const queryIndex = url.indexOf('?')
  return queryIndex === -1
    ? `${url}.map`
    : `${url.slice(0, queryIndex)}.map${url.slice(queryIndex)}`
}

export function send(
  req: IncomingMessage,
  res: ServerResponse,
  content: string | Buffer,
  type: string,
  options: SendOptions,
): void {
  const {
    etag = getEtag(content, { weak: true }),
    cacheControl = 'no-cache',
    headers,
    map,
  } = options

  if (res.writableEnded) {
    return
  }

  if (req.headers['if-none-match'] === etag) {
    res.statusCode = 304
    res.end()
    return
  }

  res.setHeader('Content-Type', alias[type] || type)
  res.setHeader('Cache-Control', cacheControl)
  res.setHeader('Etag', etag)

  if (headers) {
    for (const name in headers) {
      res.setHeader(name, headers[name]!)
    }
  }

  // inject source map reference
  if (map && 'version' in map && map.mappings) {
    if (type === 'js' || type === 'css') {
      const code = content.toString()
      // Above the size threshold, reference the sourcemap as a separate
      // request instead of inlining it: the inflated bytes are what hold
      // the response in socket backpressure when the client renderer is
      // frozen (#23407). Below it, keep inlining.
      content =
        JSON.stringify(map).length > INLINE_SOURCEMAP_LIMIT
          ? getCodeWithSourcemapUrl(type, code, getExternalSourcemapUrl(req))
          : getCodeWithSourcemap(type, code, map)
    }
  }
  // inject fallback sourcemap for js for improved debugging
  // https://github.com/vitejs/vite/pull/13514#issuecomment-1592431496
  else if (type === 'js' && (!map || map.mappings !== '')) {
    const code = content.toString()
    // if the code has existing inline sourcemap, assume it's correct and skip
    if (convertSourceMap.mapFileCommentRegex.test(code)) {
      debug?.(`Skipped injecting fallback sourcemap for ${req.url}`)
    } else {
      const urlWithoutTimestamp = removeTimestampQuery(req.url!)
      const fallbackMap = genFallbackSourceMap(
        code,
        path.basename(urlWithoutTimestamp),
      )
      content =
        JSON.stringify(fallbackMap).length > INLINE_SOURCEMAP_LIMIT
          ? getCodeWithSourcemapUrl(type, code, getExternalSourcemapUrl(req))
          : getCodeWithSourcemap(type, code, fallbackMap)
    }
  }

  res.statusCode = 200
  if (req.method === 'HEAD') {
    res.end()
  } else {
    res.end(content)
  }
  return
}
