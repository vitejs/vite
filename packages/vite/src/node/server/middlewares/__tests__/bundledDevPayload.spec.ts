import http from 'node:http'
import type { AddressInfo } from 'node:net'
import connect from 'connect'
import type { DevEngine } from 'rolldown/experimental'
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest'
import type { Connect } from '#dep-types/connect'
import type { ViteDevServer } from '../..'
import { BUNDLED_DEV_HMR_HAVE_CONTENT_TYPE } from '../../../../shared/constants'
import { BundledDev } from '../../bundledDev'
import type { DevEnvironment } from '../../environment'
import type { TransformResult } from '../../transformRequest'
import {
  HaveQueryStore,
  PayloadMapStore,
  PayloadTransformStore,
  bundledDevHaveMiddleware,
  bundledDevPatchMiddleware,
  bundledDevPayloadMapMiddleware,
} from '../bundledDevPayload'

const query = 's=7&g=2&u=bAQ&e=dBeMHqEY&f=bDg&n=3'
const lazyQuery = 's=7&g=2&l=bAg&e=bAQ&n=4'

describe('HaveQueryStore', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  test('a token stands for its query once', () => {
    const store = new HaveQueryStore()
    const token = store.add(query)!
    expect(token).toMatch(/^[\w-]{24}$/)
    expect(store.add(query)).not.toBe(token)
    expect(store.take(token)).toBe(query)
    expect(store.take(token)).toBeUndefined()
    expect(store.take('unknown')).toBeUndefined()
  })

  test('a token expires after the TTL', () => {
    vi.useFakeTimers()
    const store = new HaveQueryStore(64, Infinity, 60_000)
    const kept = store.add('kept')!
    const expired = store.add('expired')!
    vi.advanceTimersByTime(59_999)
    expect(store.take(kept)).toBe('kept')
    vi.advanceTimersByTime(1)
    expect(store.take(expired)).toBeUndefined()
  })

  test('a full store keeps its live tokens and refuses new ones', () => {
    vi.useFakeTimers()
    const store = new HaveQueryStore(3, Infinity, 1000)
    store.add('a')
    vi.advanceTimersByTime(1000)
    const b = store.add('b')!
    // `a` expired and is gone
    expect(store.size).toBe(1)
    const c = store.add('c')!
    const d = store.add('d')!
    expect(store.add('e')).toBeUndefined()
    expect([store.take(b), store.take(c), store.take(d)]).toStrictEqual([
      'b',
      'c',
      'd',
    ])
    expect(store.add('e')).toMatch(/^[\w-]{24}$/)
  })

  test('a store refuses a query over its total length', () => {
    const store = new HaveQueryStore(64, 5)
    const abc = store.add('abc')!
    expect(store.add('def')).toBeUndefined()
    expect(store.take(abc)).toBe('abc')
    expect(store.add('defgh')).toMatch(/^[\w-]{24}$/)
  })

  test('resolve maps a token query to the stored query', () => {
    const store = new HaveQueryStore()
    expect(store.resolve(query)).toBe(query)
    const token = store.add(query)
    expect(store.resolve(`t=${token}&n=3`)).toBe(query)
    expect(store.resolve(`t=${token}&n=3`)).toBeUndefined()
    expect(store.resolve(`id=%2Fa.js&t=${store.add(query)}&n=4`)).toBe(query)
  })
})

describe('PayloadMapStore', () => {
  test('drops the least recently used maps past its count', () => {
    const store = new PayloadMapStore('p', 2, Infinity)
    const a = store.add('a')
    const b = store.add('b')
    expect(store.get(a)).toBe('a')
    const c = store.add('c')
    expect(store.size).toBe(2)
    expect(store.get(b)).toBeUndefined()
    expect(store.get(a)).toBe('a')
    expect(store.get(c)).toBe('c')
  })

  test('drops old maps past its total length, but keeps the newest', () => {
    const store = new PayloadMapStore('p', Infinity, 4)
    const a = store.add('aa')
    const b = store.add('bb')
    const c = store.add('cc')
    expect(store.get(a)).toBeUndefined()
    expect([store.get(b), store.get(c)]).toStrictEqual(['bb', 'cc'])
    const large = store.add('x'.repeat(10))
    expect(store.size).toBe(1)
    expect(store.get(large)).toBe('x'.repeat(10))
  })

  test('gives a map that is already stored its id again', () => {
    const store = new PayloadMapStore('l', 2, Infinity)
    const a = store.add('a')
    expect(a).toBe('l0')
    const b = store.add('b')
    // the same map from another tab, so `a` is now used last
    expect(store.add('a')).toBe(a)
    expect(store.size).toBe(2)
    store.add('c')
    expect(store.get(b)).toBeUndefined()
    expect(store.get(a)).toBe('a')
    // a dropped map gets a new id
    expect(store.add('b')).toBe('l3')
  })

  test('finds a map by the query of its request until the map is dropped', () => {
    const store = new PayloadMapStore('p', 1, Infinity)
    store.add('a', 's=1&u=bAg&n=1')
    expect(store.getByQuery('s=1&u=bAg&n=1')).toBe('a')
    expect(store.getByQuery('s=1&u=bAg&n=2')).toBeUndefined()
    store.add('b', 's=1&u=bAg&n=2')
    expect(store.getByQuery('s=1&u=bAg&n=1')).toBeUndefined()
    expect(store.getByQuery('s=1&u=bAg&n=2')).toBe('b')
  })

  test('keeps a bounded number of queries', () => {
    const store = new PayloadMapStore('p', 1, Infinity)
    for (let n = 1; n <= 5; n++) store.add('a', `n=${n}`)
    // 4 queries for each stored map
    expect(store.getByQuery('n=1')).toBeUndefined()
    for (let n = 2; n <= 5; n++) expect(store.getByQuery(`n=${n}`)).toBe('a')
  })
})

describe('PayloadTransformStore', () => {
  const transformer = () =>
    vi.fn(async (): Promise<TransformResult> => ({ code: '', map: null }))

  test('transforms the same content once, also while the transform runs', async () => {
    const store = new PayloadTransformStore()
    const transform = transformer()
    const first = store.getOrAdd({ code: 'a', map: 'm' }, transform)
    expect(store.getOrAdd({ code: 'a', map: 'm' }, transform)).toBe(first)
    await first
    expect(store.getOrAdd({ code: 'a', map: 'm' }, transform)).toBe(first)
    expect(transform).toHaveBeenCalledOnce()
  })

  test('the same code with another map is another payload', () => {
    const store = new PayloadTransformStore()
    const transform = transformer()
    store.getOrAdd({ code: 'a', map: 'm' }, transform)
    store.getOrAdd({ code: 'a', map: 'n' }, transform)
    store.getOrAdd({ code: 'a', map: undefined }, transform)
    store.getOrAdd({ code: 'am', map: undefined }, transform)
    expect(transform).toHaveBeenCalledTimes(4)
    expect(store.size).toBe(4)
  })

  for (const [limit, store] of [
    ['count', new PayloadTransformStore(2, Infinity)],
    ['total length', new PayloadTransformStore(Infinity, 4)],
  ] as const) {
    test(`drops the least recently used transforms past its ${limit}`, () => {
      const isStored = (code: string) => {
        const transform = transformer()
        store.getOrAdd({ code, map: undefined }, transform)
        return transform.mock.calls.length === 0
      }
      isStored('aa')
      isStored('bb')
      expect(isStored('aa')).toBe(true)
      isStored('cc')
      expect(store.size).toBe(2)
      expect(isStored('aa')).toBe(true)
      expect(isStored('cc')).toBe(true)
      expect(isStored('bb')).toBe(false)
    })
  }

  test('does not keep a payload over its total length, and drops nothing for it', () => {
    const store = new PayloadTransformStore(Infinity, 4)
    const kept = transformer()
    store.getOrAdd({ code: 'aa', map: undefined }, kept)
    const large = transformer()
    store.getOrAdd({ code: 'xxx', map: 'mm' }, large)
    store.getOrAdd({ code: 'xxx', map: 'mm' }, large)
    expect(large).toHaveBeenCalledTimes(2)
    store.getOrAdd({ code: 'aa', map: undefined }, kept)
    expect(kept).toHaveBeenCalledOnce()
    expect(store.size).toBe(1)
  })

  test('does not keep a transform that failed', async () => {
    const store = new PayloadTransformStore(Infinity, 4)
    const payload = { code: 'aaaa', map: undefined }
    const error = new Error('failed')
    await expect(
      store.getOrAdd(payload, () => Promise.reject(error)),
    ).rejects.toBe(error)
    expect(store.size).toBe(0)

    // its length no longer counts, so both of these fit
    const transform = transformer()
    store.getOrAdd({ code: 'bb', map: undefined }, transform)
    store.getOrAdd({ code: 'cc', map: undefined }, transform)
    expect(store.size).toBe(2)
  })

  test('a transform that fails after `clear()` leaves the new entries alone', async () => {
    const store = new PayloadTransformStore()
    const payload = { code: 'a', map: undefined }
    const old = store.getOrAdd(payload, () => Promise.reject(new Error('old')))
    store.clear()
    const transform = transformer()
    store.getOrAdd(payload, transform)
    await expect(old).rejects.toThrow('old')
    store.getOrAdd(payload, transform)
    expect(transform).toHaveBeenCalledOnce()
    expect(store.size).toBe(1)
  })
})

describe('bundled dev payload routes', () => {
  async function setup(parent?: Connect.NextHandleFunction) {
    const bundledDev = new BundledDev({} as DevEnvironment)
    const devEngine = {
      renderPatch: vi.fn<DevEngine['renderPatch']>(async (q) => ({
        type: 'Patch',
        code: `patch(${JSON.stringify(q)})`,
        sourcemap: q.includes('map=1') ? '{"version":3}' : undefined,
      })),
    } satisfies Pick<DevEngine, 'renderPatch'>
    bundledDev['_devEngine'] = devEngine as unknown as DevEngine
    const server = {
      environments: { client: { bundledDev } },
      config: {
        base: '/',
        server: { headers: {} },
      },
    } as unknown as ViteDevServer
    const app = connect()
    if (parent) app.use(parent)
    app.use(bundledDevHaveMiddleware(server))
    app.use(bundledDevPatchMiddleware(server))
    app.use(bundledDevPayloadMapMiddleware(server))
    app.use(((err, _req, res, _next) => {
      res.statusCode = 599
      res.end(`error middleware: ${err}`)
    }) as Connect.ErrorHandleFunction)
    app.use((_req, res) => {
      res.statusCode = 404
      res.end('next')
    })
    const httpServer = http.createServer(app)
    onTestFinished(async () => {
      httpServer?.closeAllConnections()
      await new Promise((resolve) => httpServer?.close(resolve))
    })
    await new Promise<void>((resolve) =>
      httpServer!.listen(0, '127.0.0.1', resolve),
    )
    const { port } = httpServer.address() as AddressInfo
    const url = (path: string) => `http://127.0.0.1:${port}${path}`
    const post = (body: string, type = BUNDLED_DEV_HMR_HAVE_CONTENT_TYPE) =>
      fetch(url('/__rolldown_hmr_have'), {
        method: 'POST',
        headers: { 'content-type': type },
        body,
      })
    return { bundledDev, url, post }
  }

  test('the POST route rejects a type that needs no CORS preflight', async () => {
    const { bundledDev, post } = await setup()
    const res = await post(query, 'text/plain')
    expect(res.status).toBe(415)
    expect(bundledDev.haveQueries.size).toBe(0)
  })

  test('the POST route compares the media type only', async () => {
    const { bundledDev, post } = await setup()
    const res = await post(
      query,
      `${BUNDLED_DEV_HMR_HAVE_CONTENT_TYPE.toUpperCase()}; charset=utf-8`,
    )
    expect(res.status).toBe(200)
    expect(bundledDev.haveQueries.take(await res.text())).toBe(query)
  })

  test('the POST route answers 503 when the store is full', async () => {
    const { bundledDev, post } = await setup()
    bundledDev.haveQueries = new HaveQueryStore(1)
    expect((await post(query)).status).toBe(200)
    expect((await post(query)).status).toBe(503)
  })

  const parentBodyParser: Connect.NextHandleFunction = (req, _res, next) => {
    let body = ''
    req.setEncoding('utf8')
    req.on('data', (chunk: string) => (body += chunk))
    req.on('end', () => {
      Object.assign(req, { body })
      next()
    })
  }

  /** A body of 1.5 MiB with no content-length. */
  function postChunked(url: (path: string) => string) {
    const chunk = new Uint8Array(512 * 1024).fill(101)
    let sent = 0
    return fetch(url('/__rolldown_hmr_have'), {
      method: 'POST',
      headers: { 'content-type': BUNDLED_DEV_HMR_HAVE_CONTENT_TYPE },
      body: new ReadableStream({
        pull(controller) {
          if (sent++ < 3) controller.enqueue(chunk)
          else controller.close()
        },
      }),
      duplex: 'half',
    } as RequestInit)
  }

  test('the POST route uses a body that the parent app read already', async () => {
    const { bundledDev, post } = await setup(parentBodyParser)
    const res = await post(query)
    expect(res.status).toBe(200)
    expect(bundledDev.haveQueries.take(await res.text())).toBe(query)
  })

  test('the POST route rejects a body over 1 MiB', async () => {
    const { bundledDev, url, post } = await setup()
    const res = await post('e'.repeat(1024 * 1024 + 1))
    expect(res.status).toBe(413)
    expect((await postChunked(url)).status).toBe(413)
    expect(bundledDev.haveQueries.size).toBe(0)
  })

  test('the POST route rejects a body over 1 MiB that the parent app read already', async () => {
    const { bundledDev, url } = await setup(parentBodyParser)
    expect((await postChunked(url)).status).toBe(413)
    expect(bundledDev.haveQueries.size).toBe(0)
  })

  test('a payload map can be found by the query of its request', async () => {
    const { bundledDev, url, post } = await setup()
    await fetch(url(`/__rolldown_hmr_patch.js?${query}&map=1`))
    await fetch(url(`/__rolldown_hmr_patch.js?${lazyQuery}&map=1`))
    const token = await (await post(`${lazyQuery}&map=1`)).text()
    await fetch(url(`/__rolldown_hmr_patch.js?t=${token}&n=5`))

    expect(bundledDev.patchMaps.getByQuery(`${query}&map=1`)).toBe(
      '{"version":3}',
    )
    expect(bundledDev.getPayloadMap(`${query}&map=1`)).toBe('{"version":3}')
    expect(
      bundledDev.patchMaps.getByQuery(`${lazyQuery}&map=1`),
    ).toBeUndefined()
    expect(bundledDev.lazyMaps.getByQuery(`${lazyQuery}&map=1`)).toBe(
      '{"version":3}',
    )
    expect(bundledDev.getPayloadMap(`${lazyQuery}&map=1`)).toBe('{"version":3}')
    // a token query is the query the stack trace shows
    expect(bundledDev.getPayloadMap(`t=${token}&n=5`)).toBe('{"version":3}')
    expect(bundledDev.getPayloadMap('s=7&n=99')).toBeUndefined()

    // the stack trace parser serializes the query again
    const patchUrl = url(`/__rolldown_hmr_patch.js?${query}&map=1&x=a%20b`)
    await fetch(patchUrl)
    const parsed = new URL(patchUrl)
    parsed.searchParams.delete('import')
    expect(parsed.search).toContain('x=a+b')
    expect(bundledDev.getPayloadMap(parsed.search.slice(1))).toBe(
      '{"version":3}',
    )
  })
})
