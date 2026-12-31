import type http from 'node:http'
import { describe, expect, test, vi } from 'vitest'
import { baseMiddleware } from '../base'

function invokeBaseMiddleware(
  rawBase: string,
  url: string,
  accept = 'text/plain',
) {
  const middleware = baseMiddleware(rawBase, false)
  const req = {
    url,
    headers: { accept },
  } as http.IncomingMessage
  let statusCode: number | undefined
  let headers: Record<string, string> | undefined
  let body = ''
  const res = {
    writeHead(code: number, hdrs?: Record<string, string>) {
      statusCode = code
      headers = hdrs
      return res
    },
    end(chunk?: string) {
      if (chunk) body += chunk
      return res
    },
  } as unknown as http.ServerResponse
  const next = vi.fn()
  middleware(req, res, next)
  return { statusCode, headers, body, next }
}

describe('baseMiddleware', () => {
  test('suggests base with trailing slash when visiting base without trailing slash', () => {
    const res = invokeBaseMiddleware('/app/', '/app')
    expect(res.next).not.toHaveBeenCalled()
    expect(res.statusCode).toBe(404)
    expect(res.headers).toStrictEqual({ 'Content-Type': 'text/plain' })
    expect(res.body).toBe(
      'The server is configured with a public base URL of /app/ - did you mean to visit /app/ instead?',
    )
  })

  test('preserves query string without duplicating base segment', () => {
    const textRes = invokeBaseMiddleware('/app/', '/app?foo=1&bar=2')
    expect(textRes.next).not.toHaveBeenCalled()
    expect(textRes.statusCode).toBe(404)
    expect(textRes.headers).toStrictEqual({ 'Content-Type': 'text/plain' })
    expect(textRes.body).toBe(
      'The server is configured with a public base URL of /app/ - did you mean to visit /app/?foo=1&bar=2 instead?',
    )

    const htmlRes = invokeBaseMiddleware(
      '/app/',
      '/app?foo=1&bar=2',
      'text/html',
    )
    expect(htmlRes.next).not.toHaveBeenCalled()
    expect(htmlRes.statusCode).toBe(404)
    expect(htmlRes.headers).toStrictEqual({ 'Content-Type': 'text/html' })
    expect(htmlRes.body).toContain(
      '<a href="/app/?foo=1&amp;bar=2">/app/?foo=1&amp;bar=2</a>',
    )

    const nestedRes = invokeBaseMiddleware('/foo/bar/', '/foo/bar?foo=1')
    expect(nestedRes.next).not.toHaveBeenCalled()
    expect(nestedRes.statusCode).toBe(404)
    expect(nestedRes.body).toBe(
      'The server is configured with a public base URL of /foo/bar/ - did you mean to visit /foo/bar/?foo=1 instead?',
    )
  })

  test('preserves query and hash without duplicating base segment', () => {
    const res = invokeBaseMiddleware('/app/', '/app?foo=1#section')
    expect(res.next).not.toHaveBeenCalled()
    expect(res.statusCode).toBe(404)
    expect(res.body).toBe(
      'The server is configured with a public base URL of /app/ - did you mean to visit /app/?foo=1#section instead?',
    )
  })

  test('prepends base for unrelated paths with query strings', () => {
    const res = invokeBaseMiddleware('/app/', '/other?foo=1')
    expect(res.next).not.toHaveBeenCalled()
    expect(res.statusCode).toBe(404)
    expect(res.body).toBe(
      'The server is configured with a public base URL of /app/ - did you mean to visit /app/other?foo=1 instead?',
    )

    const prefixRes = invokeBaseMiddleware('/app/', '/app2?foo=1')
    expect(prefixRes.next).not.toHaveBeenCalled()
    expect(prefixRes.statusCode).toBe(404)
    expect(prefixRes.body).toBe(
      'The server is configured with a public base URL of /app/ - did you mean to visit /app/app2?foo=1 instead?',
    )
  })
})
