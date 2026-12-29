import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import http2 from 'node:http2'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import compression from '@polka/compression'
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  onTestFinished,
  test,
  vi,
} from 'vitest'
import { createFileFinder, sendBytes, sendFile } from '../sendFile'

const large = Buffer.from(Array.from({ length: 100 * 1024 }, (_, i) => i % 251))

let dir: string
let server: http.Server
let origin: string
let errors = 0

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vite-send-file-'))
  fs.mkdirSync(path.join(dir, 'nested'))
  fs.writeFileSync(path.join(dir, 'file.txt'), '0123456789')
  fs.writeFileSync(path.join(dir, 'empty.txt'), '')
  fs.writeFileSync(path.join(dir, 'page.html'), '<p>page</p>')
  fs.writeFileSync(path.join(dir, 'unknown'), 'unknown')
  fs.writeFileSync(path.join(dir, 'archive.tar.gz'), 'not really gzip')
  fs.writeFileSync(path.join(dir, 'large.bin'), large)
  fs.writeFileSync(path.join(dir, 'gone.txt'), 'gone')
  fs.writeFileSync(path.join(dir, 'gone.bin'), large)
  fs.writeFileSync(path.join(dir, 'shrinks.txt'), '0123456789')
  fs.writeFileSync(path.join(dir, 'shrinks.bin'), large)
  fs.writeFileSync(path.join(dir, 'huge.txt'), randomBytes(16 * 1024 * 1024))
  fs.writeFileSync(`${dir}-sibling.txt`, 'outside')

  const findFile = createFileFinder(dir)
  server = http.createServer((req, res) => {
    const { pathname, searchParams } = new URL(req.url!, 'http://localhost')
    if (pathname.startsWith('/memory/')) {
      sendBytes(
        req,
        res,
        pathname === '/memory/string' ? 'héllo' : Buffer.from('0123456789'),
        searchParams.has('untagged') ? undefined : 'W/"memory"',
        'text/plain',
        { 'X-Configured': 'yes' },
      )
      return
    }
    const file = findFile(pathname)
    if (!file) {
      res.statusCode = 404
      res.end()
      return
    }
    if (searchParams.has('preset')) {
      res.setHeader('Cache-Control', 'max-age=60')
    }
    if (pathname.startsWith('/gone')) {
      fs.rmSync(file.path)
    }
    const next = (err?: any) => {
      errors++
      res.statusCode = 500
      res.end(err?.code)
    }
    try {
      sendFile(req, res, next, file, {
        'X-Configured': searchParams.has('invalid') ? 'y\nes' : 'yes',
      })
    } catch (e) {
      next(e)
    }
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve))
  fs.rmSync(dir, { recursive: true })
  fs.rmSync(`${dir}-sibling.txt`)
})

function get(pathname: string, headers?: Record<string, string>) {
  return fetch(origin + pathname, { headers })
}

async function respond(handler: http.RequestListener, init?: RequestInit) {
  const server = http.createServer({ keepAliveTimeout: 60_000 }, handler)
  onTestFinished(() => {
    server.close()
    server.closeAllConnections()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return fetch(`http://127.0.0.1:${port}`, init)
}

describe('createFileFinder', () => {
  test('finds files inside the directory only', () => {
    const findFile = createFileFinder(dir)
    expect(findFile('/file.txt')?.path).toBe(path.join(dir, 'file.txt'))
    expect(findFile('/file.txt/')?.path).toBe(path.join(dir, 'file.txt'))
    expect(findFile('/nested/../file.txt')?.stats.size).toBe(10)
    expect(findFile('/nested')).toBeUndefined()
    expect(findFile('/missing.txt')).toBeUndefined()
    expect(findFile(`/../${path.basename(dir)}-sibling.txt`)).toBeUndefined()
  })
})

describe('sendFile', () => {
  test('sends a file with its type, length and validators', async () => {
    const res = await get('/file.txt')
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('0123456789')
    expect(Object.fromEntries(res.headers)).toMatchObject({
      'accept-ranges': 'bytes',
      'cache-control': 'no-cache',
      'content-length': '10',
      'content-type': 'text/plain',
      etag: expect.stringMatching(/^W\/"10-\d+"$/),
      'last-modified': expect.stringMatching(/GMT$/),
      'x-configured': 'yes',
    })
    expect((await get('/page.html')).headers.get('content-type')).toBe(
      'text/html;charset=utf-8',
    )
  })

  test('sends an empty file', async () => {
    const res = await get('/empty.txt')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-length')).toBe('0')
    expect(await res.text()).toBe('')
  })

  test('keeps a header that is already set', async () => {
    const res = await get('/file.txt?preset')
    expect(res.headers.get('cache-control')).toBe('max-age=60')
  })

  test('guesses neither a type nor an encoding', async () => {
    expect((await get('/unknown')).headers.has('content-type')).toBe(false)

    const res = await get('/archive.tar.gz')
    expect(res.headers.get('content-type')).toBe('application/gzip')
    expect(res.headers.has('content-encoding')).toBe(false)
  })

  test('sends no body for HEAD', async () => {
    const res = await fetch(origin + '/file.txt', { method: 'HEAD' })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-length')).toBe('10')
    expect(await res.text()).toBe('')
  })

  test('answers 304 to a matching If-None-Match', async () => {
    const etag = (await get('/file.txt')).headers.get('etag')!
    for (const value of [etag, etag.slice(2), `"other", ${etag}`, '*']) {
      const res = await get('/file.txt', { 'If-None-Match': value })
      expect(res.status, value).toBe(304)
      expect(res.headers.get('etag')).toBe(etag)
      expect(res.headers.get('x-configured')).toBe('yes')
    }
    expect(
      (await get('/file.txt', { 'If-None-Match': '"other"' })).status,
    ).toBe(200)
  })

  for (const [range, body, contentRange] of [
    ['bytes=0-0', '0', 'bytes 0-0/10'],
    ['bytes=2-5', '2345', 'bytes 2-5/10'],
    ['bytes=7-', '789', 'bytes 7-9/10'],
    ['bytes=-3', '789', 'bytes 7-9/10'],
    ['bytes=-99', '0123456789', 'bytes 0-9/10'],
    ['bytes=8-99999999999999999999', '89', 'bytes 8-9/10'],
  ]) {
    test(`sends the range ${range}`, async () => {
      const res = await get('/file.txt', { Range: range })
      expect(res.status).toBe(206)
      expect(res.headers.get('content-range')).toBe(contentRange)
      expect(res.headers.get('content-length')).toBe(String(body.length))
      expect(await res.text()).toBe(body)
    })
  }

  for (const range of ['bytes=10-', 'bytes=5-2', 'bytes=-0']) {
    test(`answers 416 to the range ${range}`, async () => {
      const res = await get('/file.txt', { Range: range })
      expect(res.status).toBe(416)
      expect(res.headers.get('content-range')).toBe('bytes */10')
      expect(await res.text()).toBe('')
    })
  }

  for (const range of ['bytes=0-1,3-4', 'items=0-1', 'bytes=a-b', 'bytes=-']) {
    test(`ignores the range ${range}`, async () => {
      const res = await get('/file.txt', { Range: range })
      expect(res.status).toBe(200)
      expect(await res.text()).toBe('0123456789')
    })
  }

  test('sends a range only if If-Range matches', async () => {
    const first = await get('/file.txt')
    const range = { Range: 'bytes=2-5' }

    const current = await get('/file.txt', {
      ...range,
      'If-Range': first.headers.get('last-modified')!,
    })
    expect(current.status).toBe(206)

    for (const value of [
      first.headers.get('etag')!,
      'Thu, 01 Jan 1970 00:00:00 GMT',
    ]) {
      const res = await get('/file.txt', { ...range, 'If-Range': value })
      expect(res.status, value).toBe(200)
      expect(await res.text()).toBe('0123456789')
    }
  })

  test('streams a file larger than a chunk', async () => {
    const full = await get('/large.bin')
    expect(full.headers.get('content-length')).toBe(String(large.length))
    expect(Buffer.from(await full.arrayBuffer()).equals(large)).toBe(true)

    const part = await get('/large.bin', { Range: 'bytes=70000-70009' })
    expect(part.status).toBe(206)
    expect(
      Buffer.from(await part.arrayBuffer()).equals(
        large.subarray(70000, 70010),
      ),
    ).toBe(true)
  })

  for (const pathname of ['/gone.txt', '/gone.bin']) {
    test(`passes on the error when ${pathname} cannot be read`, async () => {
      const res = await get(pathname)
      expect(res.status).toBe(500)
      expect(res.headers.has('etag')).toBe(false)
      expect(await res.text()).toBe('ENOENT')
    })
  }
  for (const pathname of ['/file.txt', '/large.bin']) {
    test(`throws for a configured header that is not valid on ${pathname}`, async () => {
      const res = await get(pathname + '?invalid')
      expect(res.status).toBe(500)
      expect(await res.text()).toBe('ERR_INVALID_CHAR')
    })
  }

  test('cuts the response short when a read fails after the first', async () => {
    const read = fs.read
    let reads = 0
    const spy = vi.spyOn(fs, 'read').mockImplementation(((...args: any[]) => {
      if (++reads === 2) {
        args.at(-1)(Object.assign(new Error('EIO'), { code: 'EIO' }))
      } else {
        ;(read as any)(...args)
      }
    }) as typeof fs.read)
    const errorsBefore = errors
    try {
      const res = await get('/large.bin')
      expect(res.status).toBe(200)
      await expect(res.arrayBuffer()).rejects.toThrow('terminated')
      expect(errors).toBe(errorsBefore)
    } finally {
      spy.mockRestore()
    }
  })

  for (const pathname of ['/file.txt', '/large.bin']) {
    test(`leaves a response that was answered during the read of ${pathname}`, async () => {
      const file = createFileFinder(dir)(pathname)!
      const next = vi.fn()
      const res = await respond((req, res) => {
        sendFile(req, res, next, file, undefined)
        res.statusCode = 503
        res.end('timeout')
      })
      expect(res.status).toBe(503)
      expect(await res.text()).toBe('timeout')
      expect(next).not.toHaveBeenCalled()
    })
  }

  test('sends the bytes that were read when a file shrinks', async () => {
    const file = createFileFinder(dir)('/shrinks.txt')!
    fs.writeFileSync(file.path, 'abc')
    const res = await respond((req, res) =>
      sendFile(req, res, vi.fn(), file, undefined),
    )
    expect(res.headers.get('content-length')).toBe('3')
    expect(await res.text()).toBe('abc')
  })

  test('cuts the response short when a large file shrinks', async () => {
    const file = createFileFinder(dir)('/shrinks.bin')!
    fs.truncateSync(file.path, 70 * 1024)
    const res = await respond((req, res) =>
      sendFile(req, res, vi.fn(), file, undefined),
    )
    await expect(res.arrayBuffer()).rejects.toThrow('terminated')
  })

  for (const when of ['before', 'during', 'during compressed']) {
    test(`closes the file when the client leaves ${when} the response`, async () => {
      const file = createFileFinder(dir)('/huge.txt')!
      const compress = compression()
      const open = vi.spyOn(fs, 'createReadStream')
      const abort = new AbortController()
      try {
        const response = respond(
          async (req, res) => {
            if (when === 'before') {
              const closed = new Promise((resolve) =>
                res.once('close', resolve),
              )
              abort.abort()
              await closed
            }
            const send = () => sendFile(req, res, vi.fn(), file, undefined)
            if (when === 'during compressed') compress(req, res, send)
            else send()
          },
          { signal: abort.signal, headers: { 'Accept-Encoding': 'gzip' } },
        )
        if (when === 'before') {
          await expect(response).rejects.toThrow('aborted')
        } else {
          expect((await response).headers.get('content-encoding')).toBe(
            when === 'during' ? null : 'gzip',
          )
          abort.abort()
        }
        await vi.waitFor(() =>
          expect(open.mock.results[0]?.value.closed).toBe(true),
        )
      } finally {
        open.mockRestore()
      }
    })
  }

  test('closes the file when an HTTP/2 client left before the response', async () => {
    const file = createFileFinder(dir)('/huge.txt')!
    const open = vi.spyOn(fs, 'createReadStream')
    const server = http2.createServer((req, res) => {
      res.once('close', () =>
        // Vite's own server passes these to the same middlewares
        sendFile(req as any, res as any, vi.fn(), file, undefined),
      )
      request.close(http2.constants.NGHTTP2_CANCEL)
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const client = http2.connect(`http://127.0.0.1:${port}`)
    const request = client.request({ ':path': '/' })
    try {
      await vi.waitFor(() =>
        expect(open.mock.results[0]?.value.closed).toBe(true),
      )
    } finally {
      open.mockRestore()
      client.destroy()
      server.close()
    }
  })
})

describe('sendBytes', () => {
  test('sends the bytes with their type, length and entity tag', async () => {
    const res = await get('/memory/bytes')
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('0123456789')
    expect(Object.fromEntries(res.headers)).toMatchObject({
      'accept-ranges': 'bytes',
      'cache-control': 'no-cache',
      'content-length': '10',
      'content-type': 'text/plain',
      etag: 'W/"memory"',
      'x-configured': 'yes',
    })
    expect(res.headers.has('last-modified')).toBe(false)
  })

  test('sends a range', async () => {
    const res = await get('/memory/bytes', { range: 'bytes=-3' })
    expect(res.status).toBe(206)
    expect(res.headers.get('content-range')).toBe('bytes 7-9/10')
    expect(await res.text()).toBe('789')
  })

  test('counts a string in bytes', async () => {
    const res = await get('/memory/string', { range: 'bytes=0-2' })
    expect(res.headers.get('content-range')).toBe('bytes 0-2/6')
    expect(await res.text()).toBe('hé')
  })

  test('sends the length for HEAD', async () => {
    const res = await fetch(origin + '/memory/bytes', { method: 'HEAD' })
    expect(res.headers.get('content-length')).toBe('10')
    expect(await res.text()).toBe('')
  })

  test('answers 304 to a matching If-None-Match', async () => {
    const res = await get('/memory/bytes', { 'if-none-match': '"memory"' })
    expect(res.status).toBe(304)
  })

  test('sends content that has no entity tag', async () => {
    const res = await get('/memory/bytes?untagged', { 'if-none-match': '*' })
    expect(res.status).toBe(200)
    expect(res.headers.has('etag')).toBe(false)
  })
})
