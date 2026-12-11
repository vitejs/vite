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
  const { size, mtime } = stats
  const etag = `W/"${size}-${mtime.getTime()}"`

  // Nothing is written to the response before the outcome is known, so that
  // a file that cannot be read is still answered as an error.
  const writeHeaders = (status: number) => {
    res.statusCode = status
    if (headers) {
      for (const name in headers) {
        res.setHeader(name, headers[name]!)
      }
    }
    setDefaultHeader(res, 'Cache-Control', 'no-cache')
    setDefaultHeader(res, 'ETag', etag)
  }

  if (matchesEtag(req.headers['if-none-match'], etag)) {
    writeHeaders(304)
    res.end()
    return
  }

  const lastModified = mtime.toUTCString()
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
      writeHeaders(416)
      res.setHeader('Content-Range', `bytes */${size}`)
      res.end()
      return
    }
  }

  const writeFileHeaders = () => {
    writeHeaders(range ? 206 : 200)
    const type = mrmime.lookup(file)
    if (type) {
      setDefaultHeader(
        res,
        'Content-Type',
        type === 'text/html' ? 'text/html;charset=utf-8' : type,
      )
    }
    setDefaultHeader(res, 'Last-Modified', lastModified)
    res.setHeader('Accept-Ranges', 'bytes')
    res.setHeader('Content-Length', end - start + 1)
    if (range) {
      res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`)
    }
  }

  if (req.method === 'HEAD' || start > end) {
    writeFileHeaders()
    res.end()
  } else if (size <= CHUNK_SIZE) {
    fs.readFile(file, (err, data) => {
      if (err) return next(err)
      writeFileHeaders()
      res.end(data.subarray(start, end + 1))
    })
  } else {
    const stream = fs.createReadStream(file, { start, end })
    stream.once('open', () => {
      writeFileHeaders()
      stream.pipe(res)
    })
    stream.once('error', (err) => (stream.pending ? next(err) : res.destroy()))
    res.once('close', () => stream.destroy())
  }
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
