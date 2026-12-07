import path from 'node:path'
import { describe, expect, test } from 'vitest'
import {
  browserLogs,
  bundledDevTodo,
  editFile,
  findAssetFile,
  getBg,
  getColor,
  isBuild,
  isBundled,
  isBundledDev,
  isServe,
  listAssets,
  notifyRebuildComplete,
  page,
  readFile,
  readManifest,
  serverLogs,
  viteTestUrl,
  waitForRebuild,
  watcher,
} from '~utils'

const assetMatch = isBundled
  ? /\/foo\/bar\/assets\/asset-[-\w]{8}\.png/
  : '/foo/bar/nested/asset.png'

const encodedAssetMatch = isBundled
  ? /\/foo\/bar\/assets\/asset_small_-[-\w]{8}\.png/
  : '/foo/bar/nested/asset[small].png'

const iconMatch = `/foo/bar/icon.png`

const fetchPath = (p: string) => {
  return fetch(path.posix.join(viteTestUrl, p), {
    headers: { Accept: 'text/html,*/*' },
  })
}

test(
  'should have no 404s',
  bundledDevTodo(
    '`?url` CSS skips the CSS pipeline and is inlined as raw bytes, so its relative `url()` gives a 404',
    { vite: [22863] },
  ),
  () => {
    browserLogs.forEach((msg) => {
      expect(msg).not.toMatch('404')
    })
  },
)

test.runIf(isBuild)(
  'should not warn about VITE_ASSET tokens in image-set',
  async () => {
    expect(serverLogs).toStrictEqual(
      expect.not.arrayContaining([
        expect.stringMatching(/VITE_ASSET__.*?didn't resolve at build time/),
      ]),
    )
  },
)

test('should get a 404 when using incorrect case', async () => {
  expect((await fetchPath('icon.png')).headers.get('Content-Type')).toBe(
    'image/png',
  )
  // fallback to index.html
  const iconPngResult = await fetchPath('ICON.png')
  expect(iconPngResult.headers.get('Content-Type')).toBe('text/html')
  expect(iconPngResult.status).toBe(200)

  expect((await fetchPath('bar')).headers.get('Content-Type')).toBe('')
  // fallback to index.html
  const barResult = await fetchPath('BAR')
  expect(barResult.headers.get('Content-Type')).toContain('text/html')
  expect(barResult.status).toBe(200)
})

test('should fallback to index.html when accessing non-existent html file', async () => {
  expect((await fetchPath('doesnt-exist.html')).status).toBe(200)
})

describe.runIf(isServe)('outside base', () => {
  test('should get a 404 with html', async () => {
    const res = await fetch(new URL('/baz', viteTestUrl), {
      headers: { Accept: 'text/html,*/*' },
    })
    expect(res.status).toBe(404)
    expect(res.headers.get('Content-Type')).toBe('text/html')
  })

  test('should get a 404 with text', async () => {
    const res = await fetch(new URL('/baz', viteTestUrl))
    expect(res.status).toBe(404)
    expect(res.headers.get('Content-Type')).toBe('text/plain')
  })
})

describe('injected scripts', () => {
  test('@vite/client', async () => {
    const hasClient = await page.$(
      'script[type="module"][src="/foo/bar/@vite/client"]',
    )
    if (isBundled) {
      expect(hasClient).toBeFalsy()
    } else {
      expect(hasClient).toBeTruthy()
    }
  })

  test('html-proxy', async () => {
    const hasHtmlProxy = await page.$(
      'script[type="module"][src^="/foo/bar/index.html?html-proxy"]',
    )
    if (isBundled) {
      expect(hasHtmlProxy).toBeFalsy()
    } else {
      expect(hasHtmlProxy).toBeTruthy()
    }
  })
})

describe('raw references from /public', () => {
  test('load raw js from /public', async () => {
    expect(await page.textContent('.raw-js')).toMatch('[success]')
  })

  test('load raw css from /public', async () => {
    expect(await getColor('.raw-css')).toBe('red')
  })
})

test('import-expression from simple script', async () => {
  expect(await page.textContent('.import-expression')).toMatch(
    '[success][success]',
  )
})

describe('asset imports from js', () => {
  test('relative', async () => {
    expect(await page.textContent('.asset-import-relative')).toMatch(assetMatch)
  })

  test('absolute', async () => {
    expect(await page.textContent('.asset-import-absolute')).toMatch(assetMatch)
  })

  test('from /public', async () => {
    expect(await page.textContent('.public-import')).toMatch(iconMatch)
  })

  test('typeof asset import', async () => {
    expect(await page.textContent('.asset-import-typeof')).toBe('string')
  })

  test('from /public (json)', async () => {
    expect(await page.textContent('.public-json-import')).toMatch(
      '/foo/bar/foo.json',
    )
    expect(await page.textContent('.public-json-import-content'))
      .toMatchInlineSnapshot(`
        "{
          "foo": "bar"
        }
        "
      `)
  })

  test('from /public (js)', async () => {
    expect(await page.textContent('.public-js-import')).toMatch(
      '/foo/bar/raw.js',
    )
    expect(await page.textContent('.public-js-import-content'))
      .toMatchInlineSnapshot(`
        "document.querySelector('.raw-js').textContent =
          '[success] Raw js from /public loaded'
        "
      `)
    expect(await page.textContent('.public-js-import-content-type')).toMatch(
      'text/javascript',
    )
  })

  test('from /public (ts)', async () => {
    expect(await page.textContent('.public-ts-import')).toMatch(
      '/foo/bar/raw.ts',
    )
    expect(await page.textContent('.public-ts-import-content'))
      .toMatchInlineSnapshot(`
      "export default function other() {
        return 1 + 2
      }
      "
    `)
    // NOTE: users should configure the mime type for .ts files for preview server
    if (isServe) {
      expect(await page.textContent('.public-ts-import-content-type')).toMatch(
        'text/javascript',
      )
    }
  })

  test('from /public (mts)', async () => {
    expect(await page.textContent('.public-mts-import')).toMatch(
      '/foo/bar/raw.mts',
    )
    expect(await page.textContent('.public-mts-import-content'))
      .toMatchInlineSnapshot(`
      "export default function foobar() {
        return 1 + 2
      }
      "
    `)
    // NOTE: users should configure the mime type for .ts files for preview server
    if (isServe) {
      expect(await page.textContent('.public-mts-import-content-type')).toMatch(
        'text/javascript',
      )
    }
  })
})

describe.runIf(isBuild)('file URL emitted by an external plugin', () => {
  test('replaces the preliminary hash', async () => {
    expect(await page.textContent('.emitted-worker-url')).toMatch(
      /^\/foo\/bar\/assets\/emitted-worker-[-\w]{8}\.js$/,
    )
  })

  test('loads the emitted chunk', async () => {
    await expect
      .poll(() => page.textContent('.emitted-worker-result'))
      .toBe('worker loaded')
  })
})

describe('css url() references', () => {
  test('fonts', async () => {
    expect(
      await page.evaluate(() => {
        return (document as any).fonts.check('700 32px Inter')
      }),
    ).toBe(true)
  })

  test('relative', async () => {
    expect(await getBg('.css-url-relative')).toMatch(assetMatch)
  })

  test('encoded', async () => {
    expect(await getBg('.css-url-encoded')).toMatch(encodedAssetMatch)
  })

  test('image-set relative', async () => {
    const imageSet = await getBg('.css-image-set-relative')
    imageSet.split(', ').forEach((s) => {
      expect(s).toMatch(assetMatch)
    })
  })

  test('image-set without the url() call', async () => {
    const imageSet = await getBg('.css-image-set-without-url-call')
    imageSet.split(', ').forEach((s) => {
      expect(s).toMatch(assetMatch)
    })
  })

  test('image-set with var', async () => {
    const imageSet = await getBg('.css-image-set-with-var')
    imageSet.split(', ').forEach((s) => {
      expect(s).toMatch(assetMatch)
    })
  })

  test('image-set with mix', async () => {
    const imageSet = await getBg('.css-image-set-mix-url-var')
    imageSet.split(', ').forEach((s) => {
      expect(s).toMatch(assetMatch)
    })
  })

  test('image-set with base64', async () => {
    const imageSet = await getBg('.css-image-set-base64')
    expect(imageSet).toContain('image-set(url("data:image/png;base64,')
  })

  test('image-set with gradient', async () => {
    const imageSet = await getBg('.css-image-set-gradient')
    expect(imageSet).toContain('image-set(url("data:image/png;base64,')
  })

  test('image-set with multiple descriptor', async () => {
    const imageSet = await getBg('.css-image-set-multiple-descriptor')
    imageSet.split(', ').forEach((s) => {
      expect(s).toMatch(assetMatch)
    })
  })

  test('image-set with multiple descriptor as inline style', async () => {
    const imageSet = await getBg(
      '.css-image-set-multiple-descriptor-inline-style',
    )
    imageSet.split(', ').forEach((s) => {
      expect(s).toMatch(assetMatch)
    })
  })

  test('image-set and url exist at the same time.', async () => {
    const imageSet = await getBg('.image-set-and-url-exsiting-at-same-time')
    expect(imageSet).toMatch(assetMatch)
  })

  test('relative in @import', async () => {
    expect(await getBg('.css-url-relative-at-imported')).toMatch(assetMatch)
  })

  test('absolute', async () => {
    expect(await getBg('.css-url-absolute')).toMatch(assetMatch)
  })

  test('from /public', async () => {
    expect(await getBg('.css-url-public')).toMatch(iconMatch)
  })

  test('base64 inline', async () => {
    const match = isBundled
      ? `data:image/png;base64`
      : `/foo/bar/nested/icon.png`
    expect(await getBg('.css-url-base64-inline')).toMatch(match)
    expect(await getBg('.css-url-quotes-base64-inline')).toMatch(match)
  })

  test('no base64 inline for modulepreload links', async () => {
    const el = await page.$(`link[rel="modulepreload"]`)
    const href = await el.getAttribute('href')
    expect(href).toMatch(
      isBundled
        ? /\/foo\/bar\/assets\/preload-module-[-\w]{8}\.js/
        : 'preload-module.js',
    )
  })

  test('no base64 inline for preload and prefetch links', async () => {
    const preloadAssetMatch = isBundled
      ? /\/foo\/bar\/assets\/preload-asset-[-\w]{8}\.png/
      : '/foo/bar/nested/preload-asset.png'

    const preloadEl = await page.$('link.preload-href')
    expect(await preloadEl.getAttribute('href')).toMatch(preloadAssetMatch)

    const prefetchEl = await page.$('link.prefetch-href')
    expect(await prefetchEl.getAttribute('href')).toMatch(preloadAssetMatch)

    // `imagesrcset` goes through the srcset branch, which has to honour the
    // same no-inline decision as `href`
    const imageSrcSetEl = await page.$('link.preload-imagesrcset')
    const imageSrcSet = await imageSrcSetEl.getAttribute('imagesrcset')
    imageSrcSet.split(', ').forEach((s) => {
      expect(s).toMatch(preloadAssetMatch)
    })
  })

  test('no base64 inline for icon and manifest links', async () => {
    const iconEl = await page.$(`link.ico`)
    const href = await iconEl.getAttribute('href')
    expect(href).toMatch(
      isBundled ? /\/foo\/bar\/assets\/favicon-[-\w]{8}\.ico/ : 'favicon.ico',
    )

    const manifestEl = await page.$(`link[rel="manifest"]`)
    const manifestHref = await manifestEl.getAttribute('href')
    expect(manifestHref).toMatch(
      isBundled
        ? /\/foo\/bar\/assets\/manifest-[-\w]{8}\.json/
        : 'manifest.json',
    )
  })

  test('multiple urls on the same line', async () => {
    const bg = await getBg('.css-url-same-line')
    expect(bg).toMatch(assetMatch)
    expect(bg).toMatch(iconMatch)
  })

  test('aliased', async () => {
    const bg = await getBg('.css-url-aliased')
    expect(bg).toMatch(assetMatch)
  })

  test('preinlined SVG', async () => {
    expect(await getBg('.css-url-preinlined-svg')).toMatch(
      /data:image\/svg\+xml,.+/,
    )
  })

  test.runIf(isBuild)('generated paths in CSS', () => {
    const css = findAssetFile(/index-[-\w]{8}\.css$/, 'foo')

    // preserve postfix query/hash
    expect(css).toMatch(`woff2?#iefix`)

    // generate non-relative base for public path in CSS
    expect(css).not.toMatch(`../icon.png`)
  })

  test('url() with svg', async () => {
    const bg = await getBg('.css-url-svg')
    expect(bg).toMatch(/data:image\/svg\+xml,.+/)
    expect(bg).toContain('blue')
    expect(bg).not.toContain('red')

    if (isServe) {
      editFile('nested/fragment-bg-hmr.svg', (code) =>
        code.replace('fill="blue"', 'fill="red"'),
      )
      await expect.poll(() => getBg('.css-url-svg')).toMatch('red')
    }
  })

  test('image-set() with svg', async () => {
    expect(await getBg('.css-image-set-svg')).toMatch(/data:image\/svg\+xml,.+/)
  })

  test(
    'url() with svg in .css?url',
    bundledDevTodo(
      '`?url` CSS skips the CSS pipeline and is inlined as raw bytes, so the svg in its `url()` is not inlined',
      { vite: [22863] },
    ),
    async () => {
      const bg = await getBg('.css-url-svg-in-url')
      expect(bg).toMatch(/data:image\/svg\+xml,.+/)
      expect(bg).toContain('blue')
      expect(bg).not.toContain('red')

      if (isServe) {
        editFile('nested/fragment-bg-hmr2.svg', (code) =>
          code.replace('fill="blue"', 'fill="red"'),
        )
        await expect.poll(() => getBg('.css-url-svg')).toMatch('red')
      }
    },
  )

  test.runIf(isServe)('non inlined url() HMR', async () => {
    const bg = await getBg('.css-url-non-inline-hmr')
    editFile('nested/donuts-large.svg', (code) =>
      code.replace('fill="blue"', 'fill="red"'),
    )
    await expect.poll(() => getBg('.css-url-non-inline-hmr')).not.toBe(bg)
  })
})

describe('image', () => {
  test('src', async () => {
    const img = await page.$('.img-src')
    const src = await img.getAttribute('src')
    expect(src).toMatch(
      isBundled
        ? /\/foo\/bar\/assets\/html-only-asset-[-\w]{8}\.jpg/
        : /\/foo\/bar\/nested\/html-only-asset.jpg/,
    )
  })

  test('src inline', async () => {
    const img = await page.$('.img-src-inline')
    const src = await img.getAttribute('src')
    expect(src).toMatch(
      isBundled
        ? /^data:image\/svg\+xml,%3csvg/
        : /\/foo\/bar\/nested\/inlined.svg/,
    )
  })

  test('srcset', async () => {
    const img = await page.$('.img-src-set')
    const srcset = await img.getAttribute('srcset')
    srcset.split(', ').forEach((s) => {
      expect(s).toMatch(
        isBundled
          ? /\/foo\/bar\/assets\/asset-[-\w]{8}\.png \dx/
          : /\/foo\/bar\/nested\/asset.png \dx/,
      )
    })
  })

  test('srcset (public)', async () => {
    const img = await page.$('.img-src-set-public')
    const srcset = await img.getAttribute('srcset')
    srcset.split(', ').forEach((s) => {
      expect(s).toMatch(/\/foo\/bar\/icon\.png \dx/)
    })
  })

  test('srcset (mixed)', async () => {
    const img = await page.$('.img-src-set-mixed')
    const srcset = await img.getAttribute('srcset')
    const srcs = srcset.split(', ')
    expect(srcs[1]).toMatch(
      isBundled
        ? /\/foo\/bar\/assets\/asset-[-\w]{8}\.png \dx/
        : /\/foo\/bar\/nested\/asset.png \dx/,
    )
  })
})

describe('meta', () => {
  test('og image', async () => {
    const meta = await page.$('.meta-og-image')
    const content = await meta.getAttribute('content')
    expect(content).toMatch(
      isBundled
        ? /\/foo\/bar\/assets\/asset-\w{8}\.png/
        : /\/foo\/bar\/nested\/asset.png/,
    )
  })
})

describe('svg fragments', () => {
  // 404 is checked already, so here we just ensure the urls end with #fragment
  test(
    'img url',
    bundledDevTodo(
      'bundled dev drops the postfix (`?query` / `#fragment`) from emitted asset URLs',
    ),
    async () => {
      const img = await page.$('.svg-frag-img')
      expect(await img.getAttribute('src')).toMatch(/svg#icon-clock-view$/)
    },
  )

  test(
    'via css url()',
    bundledDevTodo(
      'bundled dev drops the postfix (`?query` / `#fragment`) from emitted asset URLs',
    ),
    async () => {
      expect(await getBg('.icon')).toMatch(/svg#icon-clock-view"\)$/)
    },
  )

  test('from js import', async () => {
    const img = await page.$('.svg-frag-import')
    expect(await img.getAttribute('src')).toMatch(
      // Assert trimmed (data URI starts with < and ends with >)
      /^data:image\/svg\+xml,%3c.*%3e#icon-heart-view$/,
    )
  })

  test(
    'url with an alias',
    bundledDevTodo(
      'bundled dev drops the postfix (`?query` / `#fragment`) from emitted asset URLs',
    ),
    async () => {
      expect(await getBg('.icon-clock-alias')).toMatch(
        /\.svg#icon-clock-view"\)$/,
      )
    },
  )
})

test('Unknown extension assets import', async () => {
  expect(await page.textContent('.unknown-ext')).toMatch(
    isBundled ? 'data:application/octet-stream;' : '/nested/foo.unknown',
  )
})

test('Unknown extension assets import with ?inline', async () => {
  expect(await page.textContent('.unknown-ext-inline')).toMatch(
    'data:application/octet-stream;',
  )
})

test('Asset matched by a relative path in assetsInclude import', async () => {
  expect(await page.textContent('.relative-path-assets-include')).toMatch(
    isBundled
      ? 'data:application/octet-stream;'
      : '/nested/relative-path.custom',
  )
})

test('Asset matched by a relative path in assetsInclude import with ?inline', async () => {
  expect(
    await page.textContent('.relative-path-assets-include-inline'),
  ).toMatch('data:application/octet-stream;')
})

test('?raw import', async () => {
  expect(await page.textContent('.raw')).toMatch('SVG')
  expect(await page.textContent('.raw-html')).toBe('<div>partial</div>\n')

  if (isBuild) return
  editFile('nested/partial.html', (code) =>
    code.replace('<div>partial</div>', '<div>partial updated</div>'),
  )
  await expect
    .poll(() => page.textContent('.raw-html'))
    .toBe('<div>partial updated</div>\n')

  // bundled dev logs `playground-temp/assets/nested/...` where dev logs the URL
  // path `/nested/...`. This is a gap on the vite side, not in rolldown
  // (vitejs/vite#23028). Two causes:
  // - the server never passes `cwd` to rolldown (bundledDev.ts), so module ids
  //   start from process.cwd() and show where the project sits on disk
  // - bundledDevHmrClient.ts logs those ids as they are, without turning them
  //   into URL paths first
  // Fix both, then remove this guard so the check runs in bundled dev too.
  if (!isBundled) {
    expect(browserLogs).toStrictEqual(
      expect.arrayContaining([
        expect.stringContaining('hot updated: /nested/partial.html?raw via'),
      ]),
    )
  }
})

test('?no-inline svg import', async () => {
  expect(await page.textContent('.no-inline-svg')).toMatch(
    isBundled
      ? /\/foo\/bar\/assets\/fragment-[-\w]{8}\.svg/
      : '/foo/bar/nested/fragment.svg?no-inline',
  )
})

test(
  '?no-inline svg import -- multiple postfix',
  bundledDevTodo(
    'bundled dev drops the postfix (`?query` / `#fragment`) from emitted asset URLs',
  ),
  async () => {
    expect(await page.textContent('.no-inline-svg-mp')).toMatch(
      isBundled
        ? /\/foo\/bar\/assets\/fragment-[-\w]{8}\.svg\?foo=bar/
        : '/foo/bar/nested/fragment.svg?no-inline&foo=bar',
    )
  },
)

test('?inline png import', async () => {
  expect(await page.textContent('.inline-png')).toMatch(
    /^data:image\/png;base64,/,
  )
})

test('?inline public png import', async () => {
  expect(await page.textContent('.inline-public-png')).toMatch(
    /^data:image\/png;base64,/,
  )
})

test('?inline public json import', async () => {
  expect(await page.textContent('.inline-public-json')).toMatch(
    /^data:application\/json;base64,/,
  )
})

test('?url import', async () => {
  const src = readFile('foo.js')
  expect(await page.textContent('.url')).toMatch(
    isBundled
      ? `data:text/javascript;base64,${Buffer.from(src).toString('base64')}`
      : `/foo/bar/foo.js`,
  )
})

test(
  '?url import on css',
  bundledDevTodo(
    '`?url` CSS skips the CSS pipeline and is inlined as raw bytes, instead of being emitted as a CSS file',
    { vite: [22863] },
  ),
  async () => {
    const txt = await page.textContent('.url-css')
    expect(txt).toMatch(
      isBundled
        ? /\/foo\/bar\/assets\/icons-[-\w]{8}\.css/
        : '/foo/bar/css/icons.css',
    )
  },
)

test('?url import updates when the file changes', async () => {
  const getUrl = () => page.textContent('.query-hmr-url')
  const before = await getUrl()
  expect(before).toMatch(
    isBundled
      ? /\/foo\/bar\/assets\/query-hmr-url-[-\w]{8}\.png/
      : '/foo/bar/nested/query-hmr-url.png',
  )
  if (isBuild) return

  // image decoders ignore bytes after the end of a PNG
  editFile('nested/query-hmr-url.png', null, (content) =>
    Buffer.concat([content, Buffer.from('updated')]),
  )
  const newSize = readFile('nested/query-hmr-url.png', null).byteLength
  if (isBundledDev) {
    // the file name holds a hash of the content
    await expect.poll(getUrl).not.toBe(before)
  }
  await expect
    .poll(async () => {
      const res = await fetch(new URL(await getUrl(), viteTestUrl))
      return (await res.arrayBuffer()).byteLength
    })
    .toBe(newSize)
})

describe('unicode url', () => {
  test('from js import', async () => {
    const src = readFile('テスト-測試-white space.js')
    expect(await page.textContent('.unicode-url')).toMatch(
      isBundled
        ? `data:text/javascript;base64,${Buffer.from(src).toString('base64')}`
        : encodeURI(`/foo/bar/テスト-測試-white space.js`),
    )
  })
})

describe.runIf(isBuild)('encodeURI', () => {
  test('img src with encodeURI', async () => {
    const img = await page.$('.encodeURI')
    expect(await img.getAttribute('src')).toMatch(/^data:image\/png;base64,/)
  })

  test('img srcset with encodeURI', async () => {
    const img = await page.$('.encodeURI')
    const srcset = await img.getAttribute('srcset')
    srcset.split(', ').forEach((candidate) => {
      expect(candidate).toMatch(/^data:image\/png;base64,\S+ \dx$/)
    })
  })
})

test('new URL(..., import.meta.url)', async () => {
  const imgMatch = isBundled
    ? /\/foo\/bar\/assets\/img-[-\w]{8}\.png/
    : '/foo/bar/import-meta-url/img.png'

  expect(await page.textContent('.import-meta-url')).toMatch(imgMatch)
  if (isServe) {
    const loadPromise = page.waitForEvent('load')
    const newContent = readFile('import-meta-url/img-update.png', null)
    let oldContent: Buffer
    editFile('import-meta-url/img.png', null, (_oldContent) => {
      oldContent = _oldContent
      return newContent
    })
    await loadPromise // expect reload
    await expect
      .poll(() => page.textContent('.import-meta-url'))
      .toMatch(imgMatch)

    const loadPromise2 = page.waitForEvent('load')
    editFile('import-meta-url/img.png', null, (_) => oldContent)
    await loadPromise2 // expect reload
    await expect
      .poll(() => page.textContent('.import-meta-url'))
      .toMatch(imgMatch)
  }
})

test('new URL("@/...", import.meta.url)', async () => {
  expect(await page.textContent('.import-meta-url-dep')).toMatch(assetMatch)
})

test('new URL("/...", import.meta.url)', async () => {
  expect(await page.textContent('.import-meta-url-base-path')).toMatch(
    iconMatch,
  )
})

test('new URL("data:...", import.meta.url)', async () => {
  const img = await page.$('.import-meta-url-data-uri-img')
  expect(await img.getAttribute('src')).toMatch(/^data:image\/png;base64,/)
  expect(await page.textContent('.import-meta-url-data-uri')).toMatch(
    /^data:image\/png;base64,/,
  )
})

test('new URL(..., import.meta.url) without extension', async () => {
  expect(await page.textContent('.import-meta-url-without-extension')).toMatch(
    isBundled ? 'data:text/javascript' : 'nested/test.js',
  )
  expect(
    await page.textContent('.import-meta-url-content-without-extension'),
  ).toContain('export default class')
})

test('new URL(`${dynamic}`, import.meta.url)', async () => {
  expect(await page.textContent('.dynamic-import-meta-url-1')).toMatch(
    isBundled ? 'data:image/png;base64' : '/foo/bar/nested/icon.png',
  )
  expect(await page.textContent('.dynamic-import-meta-url-2')).toMatch(
    assetMatch,
  )
  expect(await page.textContent('.dynamic-import-meta-url-js')).toMatch(
    isBundled ? 'data:text/javascript;base64' : '/foo/bar/nested/test.js',
  )
})

test(
  'new URL(`./${dynamic}?abc`, import.meta.url)',
  bundledDevTodo(
    'bundled dev drops the postfix (`?query` / `#fragment`) from emitted asset URLs',
  ),
  async () => {
    expect(await page.textContent('.dynamic-import-meta-url-1-query')).toMatch(
      isBundled ? 'data:image/png;base64' : '/foo/bar/nested/icon.png?abc',
    )
    expect(await page.textContent('.dynamic-import-meta-url-2-query')).toMatch(
      isBundled
        ? /\/foo\/bar\/assets\/asset-[-\w]{8}\.png\?abc/
        : '/foo/bar/nested/asset.png?abc',
    )
  },
)

test(
  'new URL(`./${1 === 0 ? static : dynamic}?abc`, import.meta.url)',
  bundledDevTodo(
    'bundled dev drops the postfix (`?query` / `#fragment`) from emitted asset URLs',
  ),
  async () => {
    expect(
      await page.textContent('.dynamic-import-meta-url-1-ternary'),
    ).toMatch(
      isBundled ? 'data:image/png;base64' : '/foo/bar/nested/icon.png?abc',
    )
    expect(
      await page.textContent('.dynamic-import-meta-url-2-ternary'),
    ).toMatch(
      isBundled
        ? /\/foo\/bar\/assets\/asset-[-\w]{8}\.png\?abc/
        : '/foo/bar/nested/asset.png?abc',
    )
  },
)

test("new URL(/* @vite-ignore */ 'non-existent', import.meta.url)", async () => {
  // the inlined script tag is extracted in a separate file
  const importMetaUrl = new URL(
    isBundled ? '/foo/bar/assets/index.js' : '/foo/bar/index.html',
    page.url(),
  )
  expect(await page.textContent('.non-existent-import-meta-url')).toMatch(
    new URL('non-existent', importMetaUrl).pathname,
  )
  expect(serverLogs).not.toContainEqual(
    expect.stringContaining("doesn't exist at build time"),
  )
})

test('new URL(..., import.meta.url) (multiline)', async () => {
  const assetMatch = isBundled
    ? /\/foo\/bar\/assets\/asset-[-\w]{8}\.png/
    : '/foo/bar/nested/asset.png'

  expect(await page.textContent('.import-meta-url-multiline')).toMatch(
    assetMatch,
  )
})

test.runIf(isBuild)('manifest', async () => {
  const manifest = readManifest('foo')
  const entry = manifest['index.html']

  for (const file of listAssets('foo')) {
    if (file.endsWith('.css')) {
      // ignore icons-*.css and css-url-url-*.css as it's imported with ?url
      if (file.includes('icons-') || file.includes('css-url-url-')) continue
      expect(entry.css).toContain(`assets/${file}`)
    } else if (!file.endsWith('.js')) {
      expect(entry.assets).toContain(`assets/${file}`)
    }
  }
})

describe.runIf(isBuild)('css and assets in css in build watch', () => {
  test('css will not be lost and css does not contain undefined', async () => {
    editFile('index.html', (code) => code.replace('Assets', 'assets2'))
    await notifyRebuildComplete(watcher)
    const cssFile = findAssetFile(/index-[-\w]+\.css$/, 'foo')
    expect(cssFile).not.toBe('')
    expect(cssFile).not.toMatch(/undefined/)
  })

  test('old file is removed when the content changes', async () => {
    await expect.poll(() => page.textContent('.update-content')).toBe('hello')

    const oldMainJsFiles = listAssets('foo').filter((f) =>
      /index-[-\w]+\.js$/.test(f),
    )
    expect(oldMainJsFiles.length).toBe(1)
    const oldMainJsFile = oldMainJsFiles[0]

    editFile('asset/update.js', (code) => code.replace('hello', 'world2'))
    await notifyRebuildComplete(watcher)
    await page.reload()
    await expect.poll(() => page.textContent('.update-content')).toBe('world2')

    const newMainJsFiles = listAssets('foo').filter((f) =>
      /index-[-\w]+\.js$/.test(f),
    )
    expect(newMainJsFiles).not.toContain(oldMainJsFile)
    expect(newMainJsFiles.length).toBe(1)
  })

  test('import module.css', async () => {
    expect(await getColor('#foo')).toBe('red')
    editFile('css/foo.module.css', (code) => code.replace('red', 'blue'))
    await waitForRebuild('css/foo.module.css')
    await page.reload()
    expect(await getColor('#foo')).toBe('blue')
  })

  test('import with raw query', async () => {
    expect(await page.textContent('.raw-query')).toBe('foo')
    editFile('static/foo.txt', (code) => code.replace('foo', 'zoo2'))
    await waitForRebuild('static/foo.txt')
    await page.reload()
    expect(await page.textContent('.raw-query')).toBe('zoo2')
  })

  test('import with url query', async () => {
    const before = await page.textContent('.query-hmr-url')
    editFile('nested/query-hmr-url.png', null, (content) =>
      Buffer.concat([content, Buffer.from('rebuilt')]),
    )
    await waitForRebuild('nested/query-hmr-url.png')
    await page.reload()
    expect(await page.textContent('.query-hmr-url')).not.toBe(before)
  })
})

test('inline style test', async () => {
  expect(await getBg('.inline-style')).toMatch(assetMatch)
  expect(await getBg('.style-url-assets')).toMatch(assetMatch)
})

if (!isBuild) {
  test(
    '@import in html style tag hmr',
    bundledDevTodo(
      'editing a CSS file `@import`ed from an inline `<style>` does not reload the open page; the reload only reaches the next page that connects',
    ),
    async () => {
      await expect.poll(() => getColor('.import-css')).toBe('rgb(0, 136, 255)')
      const loadPromise = page.waitForEvent('load')
      editFile('./css/import.css', (code) =>
        code.replace('#0088ff', '#00ff88 '),
      )
      await loadPromise
      await expect.poll(() => getColor('.import-css')).toBe('rgb(0, 255, 136)')
    },
  )
}

test('html import word boundary', async () => {
  expect(await page.textContent('.obj-import-express')).toMatch(
    'ignore object import prop',
  )
  expect(await page.textContent('.string-import-express')).toMatch('no load')
})

test('relative path in html asset', async () => {
  expect(await page.textContent('.relative-js')).toMatch('hello')
  expect(await getColor('.relative-css')).toMatch('red')
})

test('url() contains file in publicDir, in <style> tag', async () => {
  expect(await getBg('.style-public-assets')).toContain(iconMatch)
})

test('url() contains file in publicDir, as inline style', async () => {
  expect(await getBg('.inline-style-public')).toContain(iconMatch)
})

test('should not rewrite non-relative urls in html', async () => {
  const link = page.locator('.data-href')
  expect(await link.getAttribute('href')).toBe('data:,')
})

test.runIf(isBuild)('assets inside <noscript> is rewrote', async () => {
  const indexHtml = readFile('./dist/foo/index.html')
  expect(indexHtml).toMatch(
    /<img class="noscript" src="\/foo\/bar\/assets\/asset-[-\w]+\.png" \/>/,
  )
})

test.runIf(isBuild)('assets inside <template> is rewrote', async () => {
  const indexHtml = readFile('./dist/foo/index.html')
  expect(indexHtml).toMatch(
    /<img class="template" src="\/foo\/bar\/assets\/asset-[-\w]+\.png" \/>/,
  )
})
