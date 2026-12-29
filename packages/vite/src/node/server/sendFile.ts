import fs from 'node:fs'
import type {
  IncomingMessage,
  OutgoingHttpHeaders,
  ServerResponse,
} from 'node:http'
import path from 'node:path'
import * as mrmime from 'mrmime'
import type { Connect } from '#dep-types/connect'
import { tryStatSync } from '../utils'

export interface StaticFile {
  path: string
  stats: fs.Stats
}

// A file stream reads this much at a time, so a file within it gains nothing
// from being streamed.
const CHUNK_SIZE = 64 * 1024

const rangeRE = /^bytes=(?:(\d+)-(\d*)|-(\d+))$/

/**
 * The returned function takes a decoded URL pathname and finds the file it
 * names inside `dir`.
 */
export function createFileFinder(
  dir: string,
): (pathname: string) => StaticFile | undefined {
  dir = path.resolve(dir)
  if (!dir.endsWith(path.sep)) dir += path.sep

  return (pathname) => {
    const file = path.join(
      dir,
      pathname.endsWith('/') ? pathname.slice(0, -1) : pathname,
    )
    if (!file.startsWith(dir)) return
    const stats = tryStatSync(file)
    if (stats?.isFile()) return { path: file, stats }
  }
}

export function sendFile(
  req: IncomingMessage,
  res: ServerResponse,
  next: Connect.NextFunction,
  { path: file, stats }: StaticFile,
  headers: OutgoingHttpHeaders | undefined,
): void {
  setHeaders(res, headers)
  const { size, mtime } = stats
  const etag = `W/"${size}-${mtime.getTime()}"`
  if (sendNotModified(req, res, etag)) return

  const content: Content = {
    size,
    etag,
    lastModified: mtime.toUTCString(),
    type: mrmime.lookup(file),
  }
  // a timeout can answer the request, or the client can leave, during the read
  // (`res.destroyed` does not exist in HTTP/2)
  const isOver = () => res.headersSent || res.destroyed || req.aborted

  if (size <= CHUNK_SIZE && req.method !== 'HEAD') {
    fs.readFile(file, (err, data) => {
      if (isOver()) return
      if (err) return next(err)
      sendContent(req, res, data, content)
    })
    return
  }

  const body = selectBody(req, res, content)
  if (!body) return
  const { start, end, writeHeaders } = body
  const stream = fs.createReadStream(file, { start, end })
  let started = false
  stream.once('open', () => {
    if (isOver()) return stream.destroy()
    started = true
    writeHeaders()
    stream.pipe(res)
  })
  // once the response has begun it can only be cut short
  stream.once('error', (err) => {
    if (started) res.destroy()
    else if (!isOver()) next(err)
  })
  // the file shrank, so the bytes that `Content-Length` promised do not exist
  stream.once('end', () => {
    if (stream.bytesRead <= end - start) res.destroy()
  })
  // `compression` redirects `res.on` and `res.once` to its own stream, which
  // does not close with the response
  res.prependOnceListener('close', () => stream.destroy())
}

/**
 * Sends content that is held in memory the way `sendFile` sends a file.
 */
export function sendBytes(
  req: IncomingMessage,
  res: ServerResponse,
  source: string | Uint8Array,
  etag: string | undefined,
  type: string | undefined,
  headers: OutgoingHttpHeaders | undefined,
): void {
  setHeaders(res, headers)
  if (sendNotModified(req, res, etag)) return

  const bytes = typeof source === 'string' ? Buffer.from(source) : source
  sendContent(req, res, bytes, { etag, lastModified: undefined, type })
}

function sendContent(
  req: IncomingMessage,
  res: ServerResponse,
  bytes: Uint8Array,
  content: Omit<Content, 'size'>,
): void {
  const body = selectBody(req, res, { ...content, size: bytes.byteLength })
  if (!body) return

  body.writeHeaders()
  res.end(bytes.subarray(body.start, body.end + 1))
}

/**
 * Sets the configured headers. This is done before anything asynchronous, so
 * that a value that is not valid throws where the caller can still catch it.
 */
function setHeaders(
  res: ServerResponse,
  headers: OutgoingHttpHeaders | undefined,
): void {
  if (headers) {
    for (const name in headers) {
      res.setHeader(name, headers[name]!)
    }
  }
}

function writeHeaders(
  res: ServerResponse,
  status: number,
  etag: string | undefined,
): void {
  res.statusCode = status
  setDefaultHeader(res, 'Cache-Control', 'no-cache')
  if (etag) setDefaultHeader(res, 'ETag', etag)
}

function sendNotModified(
  req: IncomingMessage,
  res: ServerResponse,
  etag: string | undefined,
): boolean {
  if (!etag || !matchesEtag(req.headers['if-none-match'], etag)) return false
  writeHeaders(res, 304, etag)
  res.end()
  return true
}

interface Content {
  size: number
  etag: string | undefined
  lastModified: string | undefined
  type: string | undefined
}

interface Body {
  start: number
  end: number
  /**
   * The status and the headers that describe the content are not written
   * before the bytes are at hand, so that content that cannot be read is
   * still answered as an error.
   */
  writeHeaders: () => void
}

/**
 * Finds which bytes of the content the request asks for. A request that asks
 * for none is answered here.
 */
function selectBody(
  req: IncomingMessage,
  res: ServerResponse,
  { size, etag, lastModified, type }: Content,
): Body | undefined {
  let start = 0
  let end = size - 1
  const ifRange = req.headers['if-range']
  const range =
    req.headers.range !== undefined &&
    // an entity tag has to match strongly here, which a weak one never does
    (ifRange === undefined || ifRange === lastModified) &&
    rangeRE.exec(req.headers.range)
  if (range) {
    if (range[3]) {
      start = Math.max(size - +range[3], 0)
    } else {
      start = +range[1]
      if (range[2]) end = Math.min(+range[2], end)
    }
    if (start > end) {
      writeHeaders(res, 416, etag)
      res.setHeader('Content-Range', `bytes */${size}`)
      res.end()
      return
    }
  }

  const writeBodyHeaders = () => {
    writeHeaders(res, range ? 206 : 200, etag)
    if (type) {
      setDefaultHeader(
        res,
        'Content-Type',
        type === 'text/html' ? 'text/html;charset=utf-8' : type,
      )
    }
    if (lastModified) setDefaultHeader(res, 'Last-Modified', lastModified)
    setDefaultHeader(res, 'Accept-Ranges', 'bytes')
    res.setHeader('Content-Length', end - start + 1)
    if (range) {
      res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`)
    }
  }

  if (req.method === 'HEAD' || start > end) {
    writeBodyHeaders()
    res.end()
    return
  }
  return { start, end, writeHeaders: writeBodyHeaders }
}

function setDefaultHeader(
  res: ServerResponse,
  name: string,
  value: string,
): void {
  if (!res.hasHeader(name)) {
    res.setHeader(name, value)
  }
}

function matchesEtag(ifNoneMatch: string | undefined, etag: string): boolean {
  if (ifNoneMatch === undefined) return false
  if (ifNoneMatch === etag || ifNoneMatch.trim() === '*') return true
  const opaqueTag = etag.slice(2)
  return ifNoneMatch.split(',').some((tag) => {
    tag = tag.trim()
    return (tag.startsWith('W/') ? tag.slice(2) : tag) === opaqueTag
  })
}
