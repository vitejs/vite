import type { IncomingMessage, ServerResponse } from 'node:http'
import type { SourceMap } from 'rolldown'
import { describe, expect, test } from 'vitest'
import { INLINE_SOURCEMAP_LIMIT, send } from '../server/send'

function mockReqRes(url: string): {
  req: IncomingMessage
  res: ServerResponse
  body: () => string
  headers: Record<string, unknown>
} {
  const req = {
    url,
    method: 'GET',
    headers: {},
  } as unknown as IncomingMessage
  let body = ''
  const headers: Record<string, unknown> = {}
  const res = {
    writableEnded: false,
    statusCode: 0,
    setHeader(name: string, value: unknown) {
      headers[name] = value
    },
    end(chunk?: unknown) {
      if (chunk !== undefined) body += chunk.toString()
    },
  } as unknown as ServerResponse
  return { req, res, body: () => body, headers }
}

function makeMap(sourcesContentSize: number): SourceMap {
  return {
    version: 3,
    sources: ['big.js'],
    sourcesContent: ['x'.repeat(sourcesContentSize)],
    names: [],
    mappings: 'AAAA',
  } as SourceMap
}

describe('send() sourcemap inlining', () => {
  test('inlines a small sourcemap as a base64 data URL', () => {
    const { req, res, body } = mockReqRes('/small.js')
    send(req, res, 'export default 1', 'js', { map: makeMap(100) })
    expect(body()).toContain('data:application/json;base64,')
    expect(body()).not.toContain('.map')
  })

  test('serves a large sourcemap as a separate request (fix #23407)', () => {
    const { req, res, body } = mockReqRes('/big.js')
    send(req, res, 'export default 1', 'js', {
      map: makeMap(INLINE_SOURCEMAP_LIMIT),
    })
    expect(body()).toContain('//# sourceMappingURL=/big.js.map')
    expect(body()).not.toContain('data:application/json;base64,')
  })

  test('large sourcemap URL keeps the query, minus the timestamp', () => {
    const { req, res, body } = mockReqRes('/big.js?import&t=1234567890123')
    send(req, res, 'export default 1', 'js', {
      map: makeMap(INLINE_SOURCEMAP_LIMIT),
    })
    expect(body()).toContain('//# sourceMappingURL=/big.js.map?import')
  })

  test('large CSS sourcemap uses the CSS comment form', () => {
    const { req, res, body } = mockReqRes('/big.css')
    send(req, res, '.a { color: red }', 'css', {
      map: makeMap(INLINE_SOURCEMAP_LIMIT),
    })
    expect(body()).toContain('/*# sourceMappingURL=/big.css.map */')
    expect(body()).not.toContain('data:application/json;base64,')
  })

  test('inlines a small fallback sourcemap when the module has no map', () => {
    const { req, res, body } = mockReqRes('/small.js')
    send(req, res, 'export default 1', 'js', { map: null })
    expect(body()).toContain('data:application/json;base64,')
  })

  test('serves a large fallback sourcemap as a separate request', () => {
    const { req, res, body } = mockReqRes('/huge.js')
    const code = `export default '${'x'.repeat(INLINE_SOURCEMAP_LIMIT)}'`
    send(req, res, code, 'js', { map: null })
    expect(body()).toContain('//# sourceMappingURL=/huge.js.map')
    expect(body()).not.toContain('data:application/json;base64,')
  })

  test('does not attach any sourcemap for the empty-mappings sentinel', () => {
    const { req, res, body } = mockReqRes('/asset.js')
    send(req, res, 'export default 1', 'js', { map: { mappings: '' } })
    expect(body()).not.toContain('sourceMappingURL')
  })

  test('does not inject a fallback map when the code already has one', () => {
    const { req, res, body } = mockReqRes('/small.js')
    const code =
      'export default 1\n//# sourceMappingURL=data:application/json;base64,AAAA'
    send(req, res, code, 'js', { map: null })
    expect(body()).toBe(code)
  })
})
