import { expect, onTestFinished, test } from 'vitest'
import {
  editFile,
  findAssetFile,
  isBuild,
  isBundled,
  page,
  readFile,
  serverLogs,
  untilBrowserLogAfter,
  viteTestUrl,
} from '~utils'

test('imports the same file as JavaScript and as text', async () => {
  await expect.poll(() => page.textContent('.module')).toBe('hello')
  await expect
    .poll(async () => (await page.textContent('.text'))?.trim())
    .toBe("export default 'hello'")
})

test('imports a file as JSON', async () => {
  expect(await page.textContent('.json')).toBe('["π"]')
})

test('imports a file as bytes', async () => {
  expect(await page.textContent('.bytes')).toBe('91,34,207,128,34,93,10')
  expect(await page.getAttribute('.bytes', 'data-type')).toBe('Uint8Array')
})

test('imports a stylesheet as text', async () => {
  expect(await page.textContent('.css')).toBe('.test {\n  color: red;\n}')
})

test('loads app-local modules by their effective type', async () => {
  const output = page.locator('.local')
  await expect.poll(() => output.textContent()).toBeTruthy()
  const { jsonExports, ...values } = JSON.parse((await output.textContent())!)
  expect(values).toStrictEqual({
    module: 'local module',
    text: "export default 'local module'\n",
    json: { message: 'π' },
    plainJsonMessage: 'configured',
    configuredJson: ['default'],
    jsonText: '{ "message": "configured" }\n',
    css: "@import './missing.css';\n.local-text {\n  color: rebeccapurple;\n}\n",
    bytes: [0, 97, 115, 109, 1, 0, 0, 0, 255, 128, 10],
    bytesType: 'Uint8Array',
    effectiveText: '{"message":"π"}\n',
    customType: 'local module',
  })
  // TODO: Check non-.json exports in bundled environments once https://github.com/rolldown/rolldown/issues/12330 is fixed.
  if (!isBundled) expect(jsonExports).toStrictEqual(['default'])
})

test('preserves JSON values on the default export', async () => {
  const output = page.locator('.json-values')
  await expect.poll(() => output.textContent()).toBeTruthy()
  expect(JSON.parse((await output.textContent())!)).toStrictEqual({
    hasObjectPrototype: true,
    protoProperty: { value: 1 },
    hasNegativeZero: true,
    defaultProperty: 2,
    surrogateProperty: 'value',
    exports: ['default'],
  })
})

test('loads static import attributes in dynamic imports in the browser and SSR', async () => {
  serverLogs.length = 0

  await page.locator('#load-dynamic-import-attributes').click()
  const output = page.locator('#dynamic-import-attributes')
  await expect.poll(() => output.textContent()).toBeTruthy()
  expect(JSON.parse((await output.textContent())!)).toStrictEqual({
    sameModule: true,
    distinctVariant: true,
    plain: 'initial',
    trailingSameModule: true,
    runtimeSameModule: true,
    ignored: 42,
    evaluations: 1,
    data: { message: 'π' },
    external: 'native',
  })
  if (!isBundled) {
    expect(serverLogs).toContainEqual(
      expect.stringContaining(
        'Vite cannot statically analyze these dynamic import options.',
      ),
    )
  }
})

test.runIf(!isBundled)(
  'reloads a stylesheet imported as text after an edit',
  async () => {
    await untilBrowserLogAfter(
      () => page.goto(viteTestUrl),
      '[vite] connected.',
    )
    const cssText = async () => {
      const output = await page.textContent('.local')
      return output && JSON.parse(output).css
    }
    const original = readFile('local-style.css')
    await expect.poll(cssText).toBe(original)

    const updated = original.replace('rebeccapurple', 'blue')
    editFile('local-style.css', () => updated)
    onTestFinished(() => editFile('local-style.css', () => original))
    await expect.poll(cssText).toBe(updated)
  },
)

const lang = 'a&b?#=% 日本語'
const attributeQuery = 'attributes'

test.runIf(!isBundled)(
  'serves static attribute variants and updates them after a file edit',
  async () => {
    await untilBrowserLogAfter(
      () => page.goto(viteTestUrl + '/attribute-variants.html'),
      '[vite] connected.',
    )

    await expect.poll(() => page.textContent('.plain')).toBe('initial')
    for (const name of ['attributed', 'reexported', 'namespace']) {
      expect(await page.textContent(`.${name}`)).toBe(`initial first ${lang}`)
    }
    expect(await page.textContent('.virtual')).toBe(`virtual ${lang}`)
    expect(await page.textContent('.external')).toBe('native')
    expect(await page.textContent('.bare')).toBe('source bare')
    expect(await page.textContent('.alias')).toBe('source alias')
    expect(await page.textContent('.forwarded')).toBe('source forwarded')

    editFile('variant.js', (code) => code.replace('initial', 'updated value'))

    await expect.poll(() => page.textContent('.plain')).toBe('updated value')
    for (const name of ['attributed', 'reexported', 'namespace']) {
      await expect
        .poll(() => page.textContent(`.${name}`))
        .toBe(`updated value first ${lang}`)
    }
  },
)

test.runIf(!isBundled)(
  'inherits the importer version only for matching self-import attributes',
  async () => {
    await page.goto(viteTestUrl + '/self-import.html')
    await page.locator('#load-self-import').click()

    const output = page.locator('#self-import-urls')
    await expect.poll(() => output.textContent()).toBeTruthy()
    const urls: string[] = JSON.parse((await output.textContent())!)
    const variants = urls.map((url) => {
      const { pathname, searchParams } = new URL(url)
      return {
        pathname,
        variant: searchParams.has('variant'),
        attributes: JSON.parse(
          Buffer.from(
            searchParams.get(attributeQuery)!,
            'base64url',
          ).toString(),
        ),
        version: searchParams.get('v'),
      }
    })

    expect(variants).toStrictEqual([
      {
        pathname: '/self-import.js',
        variant: true,
        attributes: { kind: 'first', lang: 'en' },
        version: 'entry',
      },
      {
        pathname: '/self-import.js',
        variant: true,
        attributes: { kind: 'second', lang: 'en' },
        version: null,
      },
    ])
  },
)

test.runIf(isBuild)('emits an asset entry with import attributes', () => {
  expect(findAssetFile(/^asset-entry-.*\.svg$/)).toBeDefined()
})
