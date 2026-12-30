import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { URL, fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { TraceMap, originalPositionFor } from '@jridgewell/trace-mapping'
import { mapFileCommentRegex } from 'convert-source-map'
import { describe, expect, test, vi } from 'vitest'
import {
  bundledDevUnsupported,
  extractSourcemap,
  findAssetFile,
  formatSourcemapForSnapshot,
  isBuild,
  isBundledDev,
  listAssets,
  page,
  readFile,
  serverLogs,
} from '~utils'
import { commentSourceMap } from '../foo-with-sourcemap-plugin'

const escapeRegexRE = /[-/\\^$*+?.()|[\]{}]/g
function escapeRegex(str: string): string {
  return str.replace(escapeRegexRE, '\\$&')
}

const projectFileServingUnsupported = bundledDevUnsupported(
  'bundled dev serves only the bundle output and the public directory, never a single project file',
)
const clientOptimizerUnsupported = bundledDevUnsupported(
  'bundled dev has no dep optimizer for the client environment, so there is no client `.vite/deps` metadata',
)

async function getDepJs(entry: string, depIdFragment: string) {
  const res = await page.request.get(new URL(entry, page.url()).href)
  const js = await res.text()
  const depUrlMatch = js.match(
    new RegExp(`from\\s+"([^"]*${depIdFragment}[^"]*)"`),
  )
  expect(depUrlMatch).not.toBeNull()

  const depUrl = depUrlMatch![1]
  expect(depUrl).toContain('/deps/')

  const depRes = await page.request.get(new URL(depUrl, page.url()).href)
  return depRes.text()
}

function expectConsoleLogArgumentMapsToOriginalX(
  depJs: string,
  generatedName: string,
) {
  const map = extractSourcemap(depJs)
  const depLines = depJs.split('\n')
  const consoleLogCallRE = new RegExp(
    `console[\\w$]*\\.\\s*log[\\w$]*\\(${escapeRegex(generatedName)}\\)`,
  )
  const generatedLine =
    depLines.findIndex((line) => consoleLogCallRE.test(line)) + 1
  expect(generatedLine).toBeGreaterThan(0)

  const generatedColumn = depLines[generatedLine - 1].indexOf(generatedName)
  expect(generatedColumn).toBeGreaterThanOrEqual(0)

  const position = originalPositionFor(new TraceMap(map), {
    line: generatedLine,
    column: generatedColumn,
  })

  expect(depJs).toMatch(
    /^\/\/# sourceMappingURL=data:application\/json;base64,/m,
  )
  expect(position).toMatchObject({
    line: 6,
    column: 16,
    name: 'x',
  })
}

async function getServedEntryChunk() {
  const srcMatches = await vi.waitFor(async () => {
    const html = await (await page.request.get(page.url())).text()
    const matches = [...html.matchAll(/<script[^>]* src="([^"]+)"/g)]
      // the server also injects its client runtime as a script tag (vitejs/vite#23161)
      .filter(([, src]) => !src.endsWith('/bundledDevClient.mjs'))
    expect(matches.length).toBeGreaterThan(0)
    return matches
  }, 10_000)
  // every bundled-dev check reads the map of this one chunk. Fail here and now
  // if the dev bundle ever starts splitting the entry into more chunks.
  expect(srcMatches).toHaveLength(1)
  const entryUrl = new URL(srcMatches[0][1], page.url())
  const js = await (await page.request.get(entryUrl.href)).text()
  const mapUrlMatch = js.match(/^\/\/# sourceMappingURL=(\S+)$/m)
  expect(mapUrlMatch).not.toBeNull()
  const mapRes = await page.request.get(new URL(mapUrlMatch![1], entryUrl).href)
  expect(mapRes.status()).toBe(200)
  return { js, map: await mapRes.json() }
}

function expectMapHasSource(map: any, fileName: string, content: string) {
  const index = map.sources.findIndex(
    (source: string) => source === fileName || source.endsWith(`/${fileName}`),
  )
  expect(
    index,
    `map.sources should contain ${fileName}`,
  ).toBeGreaterThanOrEqual(0)
  expect(map.sourcesContent[index]).toBe(content)
}

// check the mapping of a variable
function expectVarInitMapsBackToExportConst(
  js: string,
  map: any,
  name: string,
  fileName: string,
) {
  const lines = js.split('\n')
  const varRE = new RegExp(
    `^var ${escapeRegex(name)}\\S* = "${escapeRegex(name)}"`,
  )
  const lineIndex = lines.findIndex((line) => varRE.test(line))
  expect(lineIndex).toBeGreaterThanOrEqual(0)
  const position = originalPositionFor(new TraceMap(map), {
    line: lineIndex + 1,
    column: 'var '.length,
  })
  expect(position.source).toMatch(new RegExp(`(^|/)${escapeRegex(fileName)}$`))
  expect(position.line).toBe(1)
  expect(position.column).toBe(13)
}

if (!isBuild) {
  test('js', async () => {
    if (isBundledDev) {
      const { js, map } = await getServedEntryChunk()
      expectMapHasSource(map, 'foo.js', readFile('foo.js'))
      expectVarInitMapsBackToExportConst(js, map, 'foo', 'foo.js')
      return
    }
    const res = await page.request.get(new URL('./foo.js', page.url()).href)
    const js = await res.text()
    const map = extractSourcemap(js)
    expect(formatSourcemapForSnapshot(map, js)).toMatchInlineSnapshot(`
      SourceMap {
        content: {
          "mappings": "AAAA,MAAM,CAAC,KAAK,CAAC,GAAG,CAAC,CAAC,CAAC,CAAC,GAAG;",
          "sources": [
            "foo.js",
          ],
          "sourcesContent": [
            "export const foo = 'foo'
      ",
          ],
          "version": 3,
        },
        visualization: "https://evanw.github.io/source-map-visualization/#Mzk1ACMhL3Vzci9iaW4vZW52IG5vZGUKY29uc3QgZT0odCxuPWUscj1uLmZ8fD1bYGFzc2V0cy9keW5hbWljLWZvby1DeTZseXNsZi5qc2AsYGFzc2V0cy9keW5hbWljLWZvby1Ec3FLUnJFeS5jc3NgXSk9PnQubWFwKGU9PnJbZV0pO2ltcG9ydHt0fWZyb20iLi9hZnRlci1wcmVsb2FkLWR5bmFtaWMtUlpoMktpZ0IuanMiO3QoKCk9PmltcG9ydChgLi9keW5hbWljLWZvby1DeTZseXNsZi5qc2ApLGUoWzAsMV0pKSxjb25zb2xlLmxvZyhgYWZ0ZXIgcHJlbG9hZCBkeW5hbWljIGhhc2hiYW5nYCk7Ci8vIyBkZWJ1Z0lkPTBhMTZiOTVhLWM3NjAtNDcwNS1hMDljLThjZjE5ZTQxZjhhNQovLyMgc291cmNlTWFwcGluZ1VSTD1hZnRlci1wcmVsb2FkLWR5bmFtaWMtaGFzaGJhbmctS0ZybGF4MkQuanMubWFwNDA4AHsiZGVidWdJZCI6IjAwMDAwMDAwLTAwMDAtMDAwMC0wMDAwLTAwMDAwMDAwMDAwMCIsIm1hcHBpbmdzIjoiO0EsZ0tBRUFBLE1BQUEsT0FBTyw2QkFBQUMsRUFBQSxDQUFBLEVBQUEsQ0FBQSxDQUFBLENBQUEsRUFFUCxRQUFRLElBQUksZ0NBQWdDIiwibmFtZXMiOlsiX192aXRlUHJlbG9hZCIsIl9fdml0ZV9fbWFwRGVwcyJdLCJzb3VyY2VzIjpbIi4uLy4uL2FmdGVyLXByZWxvYWQtZHluYW1pYy5qcyJdLCJzb3VyY2VzQ29udGVudCI6WyIvLyBoYXNoYmFuZyBpcyBpbmplY3RlZCB2aWEgcm9sbGRvd25PcHRpb25zLm91dHB1dC5iYW5uZXJcblxuaW1wb3J0KCcuL2R5bmFtaWMvZHluYW1pYy1mb28nKVxuXG5jb25zb2xlLmxvZygnYWZ0ZXIgcHJlbG9hZCBkeW5hbWljIGhhc2hiYW5nJylcbiJdLCJ2ZXJzaW9uIjozfQ=="
      }
    `)
  })

  test(
    'js with inline sourcemap injected by a plugin',
    projectFileServingUnsupported,
    async () => {
      const res = await page.request.get(
        new URL('./foo-with-sourcemap.js', page.url()).href,
      )
      const js = await res.text()

      expect(js).toContain(commentSourceMap)
      const sourcemapComments = js.match(mapFileCommentRegex).length
      expect(sourcemapComments).toBe(1)

      const map = extractSourcemap(js)
      expect(formatSourcemapForSnapshot(map, js)).toMatchInlineSnapshot(`
        SourceMap {
          content: {
            "mappings": "AAAA,MAAM,CAAC,KAAK,CAAC,GAAG,CAAC,CAAC,CAAC,CAAC,GAAG",
            "sources": [
              "",
            ],
            "version": 3,
          },
          visualization: "https://evanw.github.io/source-map-visualization/#NzMAZXhwb3J0IGNvbnN0IGZvbyA9ICdmb28nCi8vIGRlZmF1bHQgYm91bmRhcnkgc291cmNlbWFwIHdpdGggbWFnaWMtc3RyaW5nCjk2AHsibWFwcGluZ3MiOiJBQUFBLE1BQU0sQ0FBQyxLQUFLLENBQUMsR0FBRyxDQUFDLENBQUMsQ0FBQyxDQUFDLEdBQUciLCJzb3VyY2VzIjpbIiJdLCJ2ZXJzaW9uIjozfQ=="
        }
      `)
    },
  )

  test('ts', async () => {
    if (isBundledDev) {
      const { js, map } = await getServedEntryChunk()
      expectMapHasSource(map, 'bar.ts', readFile('bar.ts'))
      expectVarInitMapsBackToExportConst(js, map, 'bar', 'bar.ts')
      return
    }
    const res = await page.request.get(new URL('./bar.ts', page.url()).href)
    const js = await res.text()
    const map = extractSourcemap(js)
    expect(formatSourcemapForSnapshot(map, js)).toMatchInlineSnapshot(`
      SourceMap {
        content: {
          "mappings": "AAAA,OAAO,MAAM,MAAM",
          "sources": [
            "bar.ts",
          ],
          "sourcesContent": [
            "export const bar = 'bar'
      ",
          ],
          "version": 3,
        },
        visualization: "https://evanw.github.io/source-map-visualization/#MjYAZXhwb3J0IGNvbnN0IGJhciA9ICJiYXIiOwoxMTUAeyJtYXBwaW5ncyI6IkFBQUEsT0FBTyxNQUFNLE1BQU0iLCJzb3VyY2VzIjpbImJhci50cyJdLCJzb3VyY2VzQ29udGVudCI6WyJleHBvcnQgY29uc3QgYmFyID0gJ2JhcidcbiJdLCJ2ZXJzaW9uIjozfQ=="
      }
    `)
  })

  test('multiline import', projectFileServingUnsupported, async () => {
    const res = await page.request.get(
      new URL('./with-multiline-import.ts', page.url()).href,
    )
    const js = await res.text()
    const map = extractSourcemap(js)
    expect(formatSourcemapForSnapshot(map, js)).toMatchInlineSnapshot(`
      SourceMap {
        content: {
          "mappings": ";AACA,SACE,WACK;AAEP,QAAQ,IAAI,yBAAyB,GAAG",
          "sources": [
            "with-multiline-import.ts",
          ],
          "sourcesContent": [
            "// prettier-ignore
      import {
        foo
      } from '@vitejs/test-importee-pkg'

      console.log('with-multiline-import', foo)
      ",
          ],
          "version": 3,
        },
        visualization: "https://evanw.github.io/source-map-visualization/#MjQ3AGNvbnN0IGZvbyA9IF9fdml0ZV9fY2pzSW1wb3J0MF9fdml0ZWpzX3Rlc3RJbXBvcnRlZVBrZ1siZm9vIl07Ly8gcHJldHRpZXItaWdub3JlCmltcG9ydCBfX3ZpdGVfX2Nqc0ltcG9ydDBfX3ZpdGVqc190ZXN0SW1wb3J0ZWVQa2cgZnJvbSAiL25vZGVfbW9kdWxlcy8udml0ZS9kZXBzL0B2aXRlanNfdGVzdC1pbXBvcnRlZS1wa2cuanM/dj0wMDAwMDAwMCI7CmNvbnNvbGUubG9nKCJ3aXRoLW11bHRpbGluZS1pbXBvcnQiLCBmb28pOwoyNDgAeyJtYXBwaW5ncyI6IjtBQUNBLFNBQ0UsV0FDSztBQUVQLFFBQVEsSUFBSSx5QkFBeUIsR0FBRyIsInNvdXJjZXMiOlsid2l0aC1tdWx0aWxpbmUtaW1wb3J0LnRzIl0sInNvdXJjZXNDb250ZW50IjpbIi8vIHByZXR0aWVyLWlnbm9yZVxuaW1wb3J0IHtcbiAgZm9vXG59IGZyb20gJ0B2aXRlanMvdGVzdC1pbXBvcnRlZS1wa2cnXG5cbmNvbnNvbGUubG9nKCd3aXRoLW11bHRpbGluZS1pbXBvcnQnLCBmb28pXG4iXSwidmVyc2lvbiI6M30="
      }
    `)
  })

  test('should not output missing source file warning', () => {
    serverLogs.forEach((log) => {
      expect(log).not.toMatch(/Sourcemap for .+ points to missing source files/)
    })
  })

  test('should not leak file contents via sourcemap path traversal in node_modules', async () => {
    if (isBundledDev) {
      // bundled-dev does not parse input sourcemaps,
      // it copies them as the input source as a whole into `sourcesContent`,
      // whereas unbundled-dev extracts the input sourcemaps
      const { map } = await getServedEntryChunk()
      expect(map.sources).toContainEqual(
        expect.stringContaining('test-dep-malicious-sourcemap'),
      )
      expect(map.sources).toContainEqual(
        expect.stringContaining('test-dep-optimized-malicious'),
      )
      expect(map.sourcesContent).toBeDefined()
      expect(map.sourcesContent).not.toContainEqual(
        expect.stringContaining('defineConfig'),
      )
      return
    }
    const res = await page.request.get(
      new URL('./malicious-import.js', page.url()).href,
    )
    const js = await res.text()
    // Find the rewritten import URL for the malicious dep
    const depUrlMatch = js.match(/from\s+"([^"]*malicious-sourcemap[^"]*)"/)
    expect(depUrlMatch).not.toBeNull()
    const depUrl = depUrlMatch![1]
    const depRes = await page.request.get(new URL(depUrl, page.url()).href)
    const depJs = await depRes.text()
    const map = extractSourcemap(depJs)
    expect(map.sourcesContent).toBeDefined()
    expect(map.sourcesContent).not.toContainEqual(
      expect.stringContaining('defineConfig'),
    )
  })

  test(
    'should not leak file contents via sourcemap path traversal in optimized deps',
    clientOptimizerUnsupported,
    async () => {
      const res = await page.request.get(
        new URL('./optimized-malicious-import.js', page.url()).href,
      )
      const js = await res.text()
      // Find the rewritten import URL for the optimized malicious dep
      const depUrlMatch = js.match(/from\s+"([^"]*optimized-malicious[^"]*)"/)
      expect(depUrlMatch).not.toBeNull()
      const depUrl = depUrlMatch![1]
      // Ensure the dep was actually optimized (served from .vite/deps)
      expect(depUrl).toContain('.vite/deps')
      const depRes = await page.request.get(new URL(depUrl, page.url()).href)
      const depJs = await depRes.text()
      expect(depJs).toMatch(
        /^\/\/# sourceMappingURL=data:application\/json;base64,/m,
      )
      const map = extractSourcemap(depJs)
      expect(map.sourcesContent).toBeDefined()
      expect(map.sourcesContent).not.toContainEqual(
        expect.stringContaining('defineConfig'),
      )
    },
  )

  test(
    'babel-transformed downleveled optimized dep maps to the correct original name',
    clientOptimizerUnsupported,
    async () => {
      const depJs = await getDepJs(
        './optimized-class-field-import-babel.js',
        'test-dep-class-field-sourcemap-babel',
      )

      expect(depJs).toContain('x = () => 1')
      expect(depJs).toContain('constructor(_x)')
      expect(depJs).toContain('console.log(_x)')
      expectConsoleLogArgumentMapsToOriginalX(depJs, '_x')
    },
  )

  test(
    'oxc-transformed downleveled optimized dep maps to the correct original name',
    clientOptimizerUnsupported,
    async () => {
      const depJs = await getDepJs(
        './optimized-class-field-import-oxc.js',
        'test-dep-class-field-sourcemap-oxc',
      )

      expect(depJs).toContain('x$$$ = () => 1')
      expect(depJs).toContain('constructor$$$(_x$$$)')
      expect(depJs).toContain('console$$$.log$$$(_x$$$)')
      expectConsoleLogArgumentMapsToOriginalX(depJs, '_x$$$')
    },
  )
}

describe.runIf(isBuild)('build tests', () => {
  test('should not output sourcemap warning (#4939)', () => {
    serverLogs.forEach((log) => {
      expect(log).not.toMatch('Sourcemap is likely to be incorrect')
    })
  })

  test('sourcemap is correct when preload information is injected', async () => {
    const js = findAssetFile(/after-preload-dynamic-[-\w]{8}\.js$/)
    const map = findAssetFile(/after-preload-dynamic-[-\w]{8}\.js\.map/)
    expect(formatSourcemapForSnapshot(JSON.parse(map), js))
      .toMatchInlineSnapshot(`
        SourceMap {
          content: {
            "debugId": "00000000-0000-0000-0000-000000000000",
            "mappings": ";A,gKAEAA,MAAA,OAAO,6BAAAC,EAAA,CAAA,EAAA,CAAA,CAAA,CAAA,EAEP,QAAQ,IAAI,gCAAgC",
            "names": [
              "__vitePreload",
              "__vite__mapDeps",
            ],
            "sources": [
              "../../after-preload-dynamic.js",
            ],
            "sourcesContent": [
              "import('./dynamic/dynamic-foo')

        console.log('after preload dynamic')
        ",
            ],
            "version": 3,
          },
          visualization: "https://evanw.github.io/source-map-visualization/#MTk3OQBjb25zdCBlPSh0LG49ZSxyPW4uZnx8PVtgYXNzZXRzL2R5bmFtaWMtZm9vLUN5Nmx5c2xmLmpzYCxgYXNzZXRzL2R5bmFtaWMtZm9vLURzcUtSckV5LmNzc2BdKT0+dC5tYXAoZT0+cltlXSk7dmFyIHQ9YG1vZHVsZXByZWxvYWRgLG49e30scj17fSxpPWZ1bmN0aW9uKGUsdCxuKXtpZih0IGluIGUpcmV0dXJuIGVbdF07bGV0IHI9bigpO2lmKCFyKXtlW3RdPXZvaWQgMDtyZXR1cm59bGV0IGk9ci50aGVuKCgpPT57ZVt0XT12b2lkIDB9LG49Pnt0aHJvdyBkZWxldGUgZVt0XSxufSk7cmV0dXJuIGVbdF09aSxpfSxhPWZ1bmN0aW9uKGUsYSxvKXtsZXQgcz1Qcm9taXNlLnJlc29sdmUoKTtpZihhJiZhLmxlbmd0aD4wKXtsZXQgZSxjPWRvY3VtZW50LnF1ZXJ5U2VsZWN0b3IoYG1ldGFbcHJvcGVydHk9Y3NwLW5vbmNlXWApLGw9Yz8ubm9uY2V8fGM/LmdldEF0dHJpYnV0ZShgbm9uY2VgKTtzPWZ1bmN0aW9uKGUpe3JldHVybiBQcm9taXNlLmFsbChlLm1hcChlPT5Qcm9taXNlLnJlc29sdmUoZSkudGhlbihlPT4oe3N0YXR1czpgZnVsZmlsbGVkYCx2YWx1ZTplfSksZT0+KHtzdGF0dXM6YHJlamVjdGVkYCxyZWFzb246ZX0pKSkpfShhLm1hcChhPT57dmFyIHM7YT1mdW5jdGlvbihlKXtyZXR1cm5gL2ArZX0oYSxvKTtsZXQgYz0ocz1hLGltcG9ydC5tZXRhLnJlc29sdmU/bmV3IFVSTChpbXBvcnQubWV0YS5yZXNvbHZlKHMpKTpuZXcgVVJMKHMsaW1wb3J0Lm1ldGEudXJsKSksdT1jLnBhdGhuYW1lLmVuZHNXaXRoKGAuY3NzYCk7cmV0dXJuIGkobixjLmhyZWYsKCk9PntpZihlPT09dm9pZCAwKXtlPXthbGw6bmV3IFNldCxzdHlsZXM6bmV3IFNldH07bGV0IHQ9ZG9jdW1lbnQuZ2V0RWxlbWVudHNCeVRhZ05hbWUoYGxpbmtgKTtmb3IobGV0IG49dC5sZW5ndGgtMTtuPj0wO24tLSl7bGV0IHI9dFtuXTtlLmFsbC5hZGQoci5ocmVmKSxyLnJlbD09PWBzdHlsZXNoZWV0YCYmZS5zdHlsZXMuYWRkKHIuaHJlZil9fWxldCBuPXU/ZS5zdHlsZXM6ZS5hbGwsaT11P3JbYy5ocmVmXTp2b2lkIDA7aWYoIWkmJm4uaGFzKGMuaHJlZikpcmV0dXJuO2xldCBhPWRvY3VtZW50LmNyZWF0ZUVsZW1lbnQoYGxpbmtgKTtpZihhLnJlbD11P2BzdHlsZXNoZWV0YDp0LHV8fChhLmFzPWBzY3JpcHRgKSxhLmNyb3NzT3JpZ2luPWBgLGEuaHJlZj1jLmhyZWYsbCYmYS5zZXRBdHRyaWJ1dGUoYG5vbmNlYCxsKSxpJiZkZWxldGUgcltjLmhyZWZdLGk/LmlzQ29ubmVjdGVkP2kucmVwbGFjZVdpdGgoYSk6ZG9jdW1lbnQuaGVhZC5hcHBlbmRDaGlsZChhKSx1KXJldHVybiBuZXcgUHJvbWlzZSgoZSx0KT0+e2xldCBuPWk9PnthLnJlbW92ZUV2ZW50TGlzdGVuZXIoYGxvYWRgLG4pLGEucmVtb3ZlRXZlbnRMaXN0ZW5lcihgZXJyb3JgLG4pLGkudHlwZT09PWBlcnJvcmA/KHJbYy5ocmVmXT1hLHQoRXJyb3IoYFVuYWJsZSB0byBwcmVsb2FkIENTUyBmb3IgJHtjfWApKSk6ZShpKX07YS5hZGRFdmVudExpc3RlbmVyKGBsb2FkYCxuKSxhLmFkZEV2ZW50TGlzdGVuZXIoYGVycm9yYCxuKX0pfSl9KS5maWx0ZXIoZT0+ZSE9PXZvaWQgMCkpfWZ1bmN0aW9uIGMoZSl7bGV0IHQ9bmV3IEV2ZW50KGB2aXRlOnByZWxvYWRFcnJvcmAse2NhbmNlbGFibGU6ITB9KTtpZih0LnBheWxvYWQ9ZSx3aW5kb3cuZGlzcGF0Y2hFdmVudCh0KSwhdC5kZWZhdWx0UHJldmVudGVkKXRocm93IGV9cmV0dXJuIHMudGhlbih0PT57Zm9yKGxldCBlIG9mIHR8fFtdKWUuc3RhdHVzPT09YHJlamVjdGVkYCYmYyhlLnJlYXNvbik7cmV0dXJuIGUoKS5jYXRjaChjKX0pfTthKCgpPT5pbXBvcnQoYC4vZHluYW1pYy1mb28tQ3k2bHlzbGYuanNgKSxlKFswLDFdKSksY29uc29sZS5sb2coYGFmdGVyIHByZWxvYWQgZHluYW1pY2ApO2V4cG9ydHthIGFzIHR9OwovLyMgZGVidWdJZD0zNzE1NzAwZC1jMTQyLTRiMTEtYTVkNC1mZDRhZTM0MDVhOGEKLy8jIHNvdXJjZU1hcHBpbmdVUkw9YWZ0ZXItcHJlbG9hZC1keW5hbWljLTNGWEFOd1VJLmpzLm1hcDM0MAB7ImRlYnVnSWQiOiIwMDAwMDAwMC0wMDAwLTAwMDAtMDAwMC0wMDAwMDAwMDAwMDAiLCJtYXBwaW5ncyI6IkEsdXVEQUFBQSxNQUFBLE9BQU8sNkJBQUFDLEVBQUEsQ0FBQSxFQUFBLENBQUEsQ0FBQSxDQUFBLEVBRVAsUUFBUSxJQUFJLHVCQUF1QixFIiwibmFtZXMiOlsiX192aXRlUHJlbG9hZCIsIl9fdml0ZV9fbWFwRGVwcyJdLCJzb3VyY2VzIjpbIi4uLy4uL2FmdGVyLXByZWxvYWQtZHluYW1pYy5qcyJdLCJzb3VyY2VzQ29udGVudCI6WyJpbXBvcnQoJy4vZHluYW1pYy9keW5hbWljLWZvbycpXG5cbmNvbnNvbGUubG9nKCdhZnRlciBwcmVsb2FkIGR5bmFtaWMnKVxuIl0sInZlcnNpb24iOjN9"
        }
      `)
    // verify sourcemap comment is preserved at the last line
    expect(js).toMatch(
      /\n\/\/# sourceMappingURL=after-preload-dynamic-[-\w]{8}\.js\.map\n?$/,
    )
  })

  test('sourcemap file field is consistent (#20853)', async () => {
    const assets = listAssets()
    const mapAssets = assets.filter((asset) => asset.endsWith('.js.map'))

    for (const mapAsset of mapAssets) {
      const mapContent = readFile(`dist/assets/${mapAsset}`)
      const mapObj = JSON.parse(mapContent)

      if (mapObj.file) {
        expect(
          mapObj.file,
          `Sourcemap file field for ${mapAsset} should be just the filename`,
        ).toMatch(/^[^/]+\.js$/)
      }
    }
  })

  test('__vite__mapDeps injected after banner', async () => {
    const js = findAssetFile(/after-preload-dynamic-hashbang-[-\w]{8}\.js$/)
    expect(js.split('\n').slice(0, 2)).toStrictEqual([
      '#!/usr/bin/env node',
      expect.stringMatching(/^const [a-zA-Z]=\([a-zA-Z]/),
    ])
  })

  test('no unused __vite__mapDeps', async () => {
    const js = findAssetFile(/after-preload-dynamic-no-dep-[-\w]{8}\.js$/)
    expect(js).not.toMatch(/__vite__mapDeps/)
  })

  test('sourcemap is correct when using object as "define" value', async () => {
    const js = findAssetFile(/with-define-object.*\.js$/)
    const map = findAssetFile(/with-define-object.*\.js\.map/)
    expect(formatSourcemapForSnapshot(JSON.parse(map), js))
      .toMatchInlineSnapshot(`
        SourceMap {
          content: {
            "debugId": "00000000-0000-0000-0000-000000000000",
            "mappings": "AAQE,QAAQ,MAAM,qBAAA,CAAAA,MAAA,MAAA,CAAwC",
            "names": [
              ""hello"",
            ],
            "sources": [
              "../../with-define-object.ts",
            ],
            "sourcesContent": [
              "// test complicated stack since broken sourcemap
        // might still look correct with a simple case
        function main() {
          mainInner()
        }

        function mainInner() {
          // @ts-expect-error "define"
          console.trace('with-define-object', __testDefineObject)
        }

        main()
        ",
            ],
            "version": 3,
          },
          visualization: "https://evanw.github.io/source-map-visualization/#MTU2AGNvbnNvbGUudHJhY2UoYHdpdGgtZGVmaW5lLW9iamVjdGAse2hlbGxvOmB0ZXN0YH0pOwovLyMgZGVidWdJZD1kMjA0YThkYS0wMWZiLTQ1NjYtYjkxMy1lM2YxMzY5NDQ1ZDUKLy8jIHNvdXJjZU1hcHBpbmdVUkw9d2l0aC1kZWZpbmUtb2JqZWN0LURTQktqYUFmLmpzLm1hcDQ3MQB7ImRlYnVnSWQiOiIwMDAwMDAwMC0wMDAwLTAwMDAtMDAwMC0wMDAwMDAwMDAwMDAiLCJtYXBwaW5ncyI6IkFBUUUsUUFBUSxNQUFNLHFCQUFBLENBQUFBLE1BQUEsTUFBQSxDQUF3QyIsIm5hbWVzIjpbIlwiaGVsbG9cIiJdLCJzb3VyY2VzIjpbIi4uLy4uL3dpdGgtZGVmaW5lLW9iamVjdC50cyJdLCJzb3VyY2VzQ29udGVudCI6WyIvLyB0ZXN0IGNvbXBsaWNhdGVkIHN0YWNrIHNpbmNlIGJyb2tlbiBzb3VyY2VtYXBcbi8vIG1pZ2h0IHN0aWxsIGxvb2sgY29ycmVjdCB3aXRoIGEgc2ltcGxlIGNhc2VcbmZ1bmN0aW9uIG1haW4oKSB7XG4gIG1haW5Jbm5lcigpXG59XG5cbmZ1bmN0aW9uIG1haW5Jbm5lcigpIHtcbiAgLy8gQHRzLWV4cGVjdC1lcnJvciBcImRlZmluZVwiXG4gIGNvbnNvbGUudHJhY2UoJ3dpdGgtZGVmaW5lLW9iamVjdCcsIF9fdGVzdERlZmluZU9iamVjdClcbn1cblxubWFpbigpXG4iXSwidmVyc2lvbiI6M30="
        }
      `)
  })

  test('correct sourcemap during ssr dev when using object as "define" value', async () => {
    const execFileAsync = promisify(execFile)
    await execFileAsync('node', ['test-ssr-dev.js'], {
      cwd: fileURLToPath(new URL('..', import.meta.url)),
    })
  })

  test('source and sourcemap contain matching debug IDs', () => {
    function getDebugIdFromString(input: string): string | undefined {
      const match = input.match(/\/\/# debugId=([a-fA-F0-9-]+)/)
      return match ? match[1] : undefined
    }

    const assets = listAssets().map((asset) => `dist/assets/${asset}`)
    const jsAssets = assets.filter((asset) => asset.endsWith('.js'))

    for (const jsAsset of jsAssets) {
      const jsContent = readFile(jsAsset)
      const hasSourcemap = existsSync(`${jsAsset}.map`)
      if (!hasSourcemap) continue

      const sourceDebugId = getDebugIdFromString(jsContent)
      expect(
        sourceDebugId,
        `Asset '${jsAsset}' did not contain a debug ID`,
      ).toBeDefined()

      const mapFile = jsAsset + '.map'
      const mapContent = readFile(mapFile)

      const mapObj = JSON.parse(mapContent)
      const mapDebugId = mapObj.debugId

      expect(
        sourceDebugId,
        'Debug ID in source didnt match debug ID in sourcemap',
      ).toBe(mapDebugId)
    }
  })
})
