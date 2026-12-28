import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'
import {
  editFile,
  findAssetFile,
  getBg,
  getBgColor,
  getColor,
  isBuild,
  isBundled,
  isBundledDev,
  isServe,
  page,
  removeFile,
  serverLogs,
  viteTestUrl,
} from '~utils'
import { sassModuleTests, sassOtherTests, sassTest } from './sass-tests'

export function tests() {
  // note: tests should retrieve the element at the beginning of test and reuse it
  // in later assertions to ensure CSS HMR doesn't reload the page
  test('imported css', async () => {
    await expect
      .poll(() => page.textContent('.imported-css-glob'))
      .toContain('.dir-import')
    await expect
      .poll(() => page.textContent('.imported-css-globEager'))
      .toContain('.dir-import')
  })

  test('linked css', async () => {
    const linked = await page.$('.linked')
    const atImport = await page.$('.linked-at-import')

    expect(await getColor(linked)).toBe('blue')
    expect(await getColor(atImport)).toBe('red')
  })

  test.runIf(isServe)('linked css HMR', async () => {
    const linked = await page.$('.linked')
    const atImport = await page.$('.linked-at-import')

    editFile('linked.css', (code) => code.replace('color: blue', 'color: red'))
    await expect.poll(() => getColor(linked)).toBe('red')

    editFile('linked-at-import.css', (code) =>
      code.replace('color: red', 'color: blue'),
    )
    await expect.poll(() => getColor(atImport)).toBe('blue')
  })

  test('css import from js', async () => {
    const imported = await page.$('.imported')
    const atImport = await page.$('.imported-at-import')

    expect(await getColor(imported)).toBe('green')
    expect(await getColor(atImport)).toBe('purple')
  })

  test.runIf(isServe)('css import from js HMR', async () => {
    const imported = await page.$('.imported')
    const atImport = await page.$('.imported-at-import')

    editFile('imported.css', (code) =>
      code.replace('color: green', 'color: red'),
    )
    await expect.poll(() => getColor(imported)).toBe('red')

    editFile('imported-at-import.css', (code) =>
      code.replace('color: purple', 'color: blue'),
    )
    await expect.poll(() => getColor(atImport)).toBe('blue')
  })

  test('css import asset with space', async () => {
    const importedWithSpace = await page.$('.import-with-space')

    expect(await getBg(importedWithSpace)).toMatch(/.*\/ok.*\.png/)
  })

  test('postcss config', async () => {
    const imported = await page.$('.postcss .nesting')
    expect(await getColor(imported)).toBe('pink')
  })

  test.runIf(isServe)('postcss config HMR', async () => {
    const imported = await page.$('.postcss .nesting')

    editFile('imported.css', (code) =>
      code.replace('color: pink', 'color: red'),
    )
    await expect.poll(() => getColor(imported)).toBe('red')
  })

  test('postcss plugin that injects url()', async () => {
    const imported = await page.$('.inject-url')
    // alias should be resolved
    expect(await getBg(imported)).toMatch(
      /localhost(?::\d+)?\/(?:assets\/)?ok.*\.png/,
    )
  })

  sassTest()

  test('less', async () => {
    const imported = await page.$('.less')
    const atImport = await page.$('.less-at-import')
    const atImportAlias = await page.$('.less-at-import-alias')
    const atImportUrlOmmer = await page.$('.less-at-import-url-ommer')
    const urlStartsWithVariable = await page.$('.less-url-starts-with-variable')
    const urlStartsWithInterpolation = await page.$(
      '.less-url-starts-with-interpolation',
    )

    expect(await getColor(imported)).toBe('blue')
    expect(await getColor(atImport)).toBe('darkslateblue')
    expect(await getBg(atImport)).toMatch(
      isBundled ? /base64/ : '/nested/icon.png',
    )
    expect(await getColor(atImportAlias)).toBe('darkslateblue')
    expect(await getBg(atImportAlias)).toMatch(
      isBundled ? /base64/ : '/nested/icon.png',
    )
    expect(await getColor(atImportUrlOmmer)).toBe('darkorange')
    expect(await getBg(urlStartsWithVariable)).toMatch(
      isBundled ? /ok-[-\w]+\.png/ : `${viteTestUrl}/ok.png`,
    )
    expect(await getBg(urlStartsWithInterpolation)).toMatch(
      isBundled ? /ok-[-\w]+\.png/ : `${viteTestUrl}/ok.png`,
    )

    if (isBuild) return

    editFile('less.less', (code) => code.replace('@color: blue', '@color: red'))
    await expect.poll(() => getColor(imported)).toBe('red')

    editFile('nested/nested.less', (code) =>
      code.replace('color: darkslateblue', 'color: blue'),
    )
    await expect.poll(() => getColor(atImport)).toBe('blue')
  })

  test('less-plugin', async () => {
    const body = await page.$('.less-js-plugin')
    expect(await getBg(body)).toBe(
      'url("data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAAXNSR0IArs4c6QAAAA1JREFUGFdjYGD4/x8AAwIB/8myre4AAAAASUVORK5CYII=")',
    )
  })

  test('stylus', async () => {
    const imported = await page.$('.stylus')
    const additionalData = await page.$('.stylus-additional-data')
    const relativeImport = await page.$('.stylus-import')
    const relativeImportAlias = await page.$('.stylus-import-alias')
    const optionsRelativeImport = await page.$(
      '.stylus-options-relative-import',
    )
    const optionsAbsoluteImport = await page.$(
      '.stylus-options-absolute-import',
    )
    const optionsDefineVar = await page.$('.stylus-options-define-var')
    const optionsDefineFunc = await page.$('.stylus-options-define-func')

    expect(await getColor(imported)).toBe('blue')
    expect(await getColor(additionalData)).toBe('orange')
    expect(await getColor(relativeImport)).toBe('darkslateblue')
    expect(await getColor(relativeImportAlias)).toBe('darkslateblue')
    expect(await getBg(relativeImportAlias)).toMatch(
      isBundled ? /base64/ : '/nested/icon.png',
    )
    expect(await getColor(optionsRelativeImport)).toBe('green')
    expect(await getColor(optionsAbsoluteImport)).toBe('red')
    expect(await getColor(optionsDefineVar)).toBe('rgb(51, 197, 255)')
    expect(await getColor(optionsDefineFunc)).toBe('rgb(255, 0, 98)')

    if (isBuild) return

    editFile('stylus.styl', (code) =>
      code.replace('$color ?= blue', '$color ?= red'),
    )
    await expect.poll(() => getColor(imported)).toBe('red')

    editFile('nested/nested.styl', (code) =>
      code.replace('color darkslateblue', 'color blue'),
    )
    await expect.poll(() => getColor(relativeImport)).toBe('blue')
  })

  test('css modules', async () => {
    const imported = await page.$('.modules')
    expect(await getColor(imported)).toBe('turquoise')

    // check if the generated CSS module class name is indeed using the
    // format specified in vite.config.js
    expect(await imported.getAttribute('class')).toMatch(
      /.mod-module__apply-color___[\w-]{5}/,
    )

    if (isBuild) return

    editFile('mod.module.css', (code) =>
      code.replace('color: turquoise', 'color: red'),
    )
    await expect.poll(() => getColor(imported)).toBe('red')
  })

  test('css modules with JS keyword class name', async () => {
    expect(await getColor('.modules-keyword')).toBe('tomato')
  })

  test('css modules composes/from path resolving', async () => {
    const imported = await page.$('.path-resolved-modules-css')
    expect(await getColor(imported)).toBe('turquoise')

    // check if the generated CSS module class name is indeed using the
    // format specified in vite.config.js
    expect(await imported.getAttribute('class')).toMatch(
      /.composed-module__apply-color___[\w-]{5}/,
    )

    expect(await imported.getAttribute('class')).toMatch(
      /.composes-path-resolving-module__path-resolving-css___[\w-]{5}/,
    )
  })

  test.runIf(isServe)(
    'css modules HMR for a composed dependency (#16074)',
    async () => {
      const imported = await page.$('.path-resolved-modules-css')
      expect(await getColor(imported)).toBe('turquoise')

      editFile('composed.module.css', (code) =>
        code.replace('color: turquoise', 'color: red'),
      )
      await expect.poll(() => getColor(imported)).toBe('red')
    },
  )

  test.runIf(isServe)('css modules HMR for a new composed file', async () => {
    const imported = await page.$('.path-resolved-modules-css')
    const color = await getColor(imported)
    const composes = "  composes: added from './composed-added.module.css';\n"

    editFile('composed.module.css', (code) =>
      code.replace('.apply-color {\n', (rule) => rule + composes),
    )
    await expect
      .poll(() => imported.getAttribute('class'))
      .toContain('composed-added-module__added')
    // the composed file must not override the file that uses it
    expect(await getColor(imported)).toBe(color)

    editFile('composed.module.css', (code) => code.replace(composes, ''))
    await expect
      .poll(() => imported.getAttribute('class'))
      .not.toContain('composed-added-module__added')
    // bundled dev does not remove the styles of files that are not imported anymore
    if (isBundledDev) return
    await expect
      .poll(() =>
        page.locator('style[data-vite-dev-id*=composed-added]').count(),
      )
      .toBe(0)
  })

  sassModuleTests()

  test('less modules composes/from path resolving', async () => {
    const imported = await page.$('.path-resolved-modules-less')
    expect(await getColor(imported)).toBe('blue')

    // check if the generated CSS module class name is indeed using the
    // format specified in vite.config.js
    expect(await imported.getAttribute('class')).toMatch(
      /.composed-module__apply-color___[\w-]{5}/,
    )

    expect(await imported.getAttribute('class')).toMatch(
      /.composes-path-resolving-module__path-resolving-less___[\w-]{5}/,
    )

    // @todo HMR is not working on this situation.
    // editFile('composed.module.scss', (code) =>
    //   code.replace('color: orangered', 'color: red')
    // )
    // await expect.poll(() => getColor(imported)).toBe('red')
  })

  test('inline css modules', async () => {
    const css = await page.textContent('.modules-inline')
    expect(css).toMatch(/\.inline-module__apply-color-inline___[\w-]{5}/)
  })

  test.runIf(isBuild)('@charset hoist', async () => {
    serverLogs.forEach((log) => {
      // no warning from esbuild css minifier
      expect(log).not.toMatch('"@charset" must be the first rule in the file')
    })
  })

  test('layers', async () => {
    expect(await getColor('.layers-blue')).toMatch('blue')
    expect(await getColor('.layers-green')).toMatch('green')
  })

  test('@import external css', async () => {
    const icon = page.locator('.icon--mdi-light--help-circle')
    expect(
      await icon.evaluate((span) => getComputedStyle(span).maskImage),
    ).toContain('data:image/svg+xml,')
  })

  test('@import dependency w/ style entry', async () => {
    expect(await getColor('.css-dep')).toBe('purple')
  })

  test('@import dependency w/ style export mapping', async () => {
    expect(await getColor('.css-dep-exports')).toBe('purple')
  })

  test('@import dependency that @import another dependency', async () => {
    expect(await getColor('.css-proxy-dep')).toBe('purple')
  })

  test('@import scss dependency that has @import with a css extension pointing to another dependency', async () => {
    expect(await getColor('.scss-proxy-dep')).toBe('purple')
  })

  sassOtherTests()

  test('async chunk', async () => {
    const el = await page.$('.async')
    expect(await getColor(el)).toBe('teal')

    if (isBuild) {
      // assert that the css is extracted into its own file instead of in the
      // main css file
      expect(findAssetFile(/index-[-\w]{8}\.css$/)).not.toMatch('teal')
      expect(findAssetFile(/async-[-\w]{8}\.css$/)).toMatch(
        '.async{color:teal}',
      )
    } else {
      // test hmr
      editFile('async.css', (code) =>
        code.replace('color: teal', 'color: blue '),
      )
      await expect.poll(() => getColor(el)).toBe('blue')
    }
  })

  test('treeshaken async chunk', async () => {
    if (isBuild) {
      // should be absent in prod
      expect(
        await page.evaluate(() => {
          return document.querySelector('.async-treeshaken')
        }),
      ).toBeNull()
      // assert that the css is not present anywhere
      expect(findAssetFile(/\.css$/)).not.toMatch('plum')
      expect(findAssetFile(/index-[-\w]+\.js$/)).not.toMatch(
        '.async{color:plum}',
      )
      expect(findAssetFile(/async-[-\w]+\.js$/)).not.toMatch(
        '.async{color:plum}',
      )
      // should have no chunk!
      expect(findAssetFile(/async-treeshaken/)).toBeUndefined()
    } else {
      // should be present in dev
      const el = await page.$('.async-treeshaken')
      editFile('async-treeshaken.css', (code) =>
        code.replace('color: plum', 'color: blue '),
      )
      await expect.poll(() => getColor(el)).toBe('blue')
    }
  })

  test('PostCSS dir-dependency', async () => {
    const el1 = await page.$('.dir-dep')
    const el2 = await page.$('.dir-dep-2')
    const el3 = await page.$('.dir-dep-3')

    expect(await getColor(el1)).toBe('grey')
    expect(await getColor(el2)).toBe('grey')
    expect(await getColor(el3)).toBe('grey')

    // NOTE: lightningcss does not support registering dependencies in plugins
    if (!isBuild) {
      editFile('glob-dep/foo.css', (code) =>
        code.replace('color: grey', 'color: blue '),
      )
      await expect.poll(() => getColor(el1)).toBe('blue')
      expect(await getColor(el2)).toBe('grey')

      editFile('glob-dep/bar.css', (code) =>
        code.replace('color: grey', 'color: red'),
      )
      await expect.poll(() => getColor(el2)).toBe('red')
      expect(await getColor(el1)).toBe('blue')

      editFile('glob-dep/nested (dir)/baz.css', (code) =>
        code.replace('color: grey', 'color: green'),
      )
      await expect.poll(() => getColor(el3)).toBe('green')
      expect(await getColor(el1)).toBe('blue')
      expect(await getColor(el2)).toBe('red')

      // test add/remove
      removeFile('glob-dep/bar.css')
      await expect.poll(() => getColor(el2)).toBe('black')
    }
  })

  test('import dependency includes css import', async () => {
    expect(await getColor('.css-js-dep')).toBe('green')
    expect(await getColor('.css-js-dep-module')).toBe('green')
  })

  test('URL separation', async () => {
    const urlSeparated = await page.$('.url-separated')
    const baseUrl = 'url(images/dog.webp)'
    const cases = Array.from({ length: 5 })
      .fill('')
      .flatMap((_, i) =>
        [',', ' ,', ', ', ' , '].map(
          (sep) =>
            `background-image:${Array.from({ length: i + 1 })
              .fill(baseUrl)
              .join(sep)};`,
        ),
      )

    // Insert the base case
    cases.unshift('background-image:url(images/cat.webp),url(images/dog.webp)')

    for (const [c, i] of cases.map((c, i) => [c, i]) as [string, number][]) {
      // Replace the previous case
      if (i > 0)
        editFile('imported.css', (code) => code.replace(cases[i - 1], c) + '\n')

      await expect
        .poll(() => getBg(urlSeparated))
        .toMatch(/^url\(.+\)(?:\s*,\s*url\(.+\))*$/)
    }
  })

  test('inlined', async () => {
    // should not insert css
    expect(await getColor('.inlined')).toBe('black')
  })

  test('inlined-code', async () => {
    const code = await page.textContent('.inlined-code')
    // should resolve assets
    expect(code).toContain('background:')
    expect(code).not.toContain('__VITE_ASSET__')

    if (isBuild) {
      expect(code.trim()).not.toContain('\n') // check minified
    }
  })

  test('minify css', async () => {
    if (!isBuild) {
      return
    }

    // should keep the rgba() syntax
    const cssFile = findAssetFile(/index-[-\w]+\.css$/)
    expect(cssFile).toMatch('rgba(')
    expect(cssFile).not.toMatch('#ffff00b3')
  })

  test('?url', async () => {
    expect(await getColor('.url-imported-css')).toBe('yellow')
  })

  test('?url applies imported rules', async () => {
    expect(await getColor('.url-import-dependency')).toBe('green')
  })

  test('?url rewrites asset URLs', async () => {
    expect(await getBg('.url-imported-css')).toMatch(
      isBundled ? /\/assets\/ok-[\w-]+\.png/ : `${viteTestUrl}/ok.png`,
    )
  })

  test('?raw', async () => {
    const rawImportCss = await page.$('.raw-imported-css')

    expect(await rawImportCss.textContent()).toBe(
      readFileSync(require.resolve('../raw-imported.css'), 'utf-8'),
    )
  })

  test.runIf(isServe)('?raw HMR', async () => {
    editFile('raw-imported.css', (code) =>
      code.replace('color: yellow', 'color: blue'),
    )
    await expect
      .poll(() => page.textContent('.raw-imported-css'))
      .toMatch('color: blue')
  })

  test('import css in less', async () => {
    expect(await getColor('.css-in-less')).toBe('yellow')
    expect(await getColor('.css-in-less-2')).toBe('blue')
  })

  test("relative path rewritten in Less's data-uri", async () => {
    // relative path passed to Less's data-uri is rewritten to absolute,
    // the Less inlines it
    expect(await getBg('.form-box-data-uri')).toMatch(
      /^url\("data:image\/svg\+xml,%3Csvg/,
    )
  })

  test('PostCSS source.input.from includes query', async () => {
    const code = await page.textContent('.postcss-source-input')
    // should resolve assets
    expect(code).toContain('/postcss-source-input.css?inline&query=foo')
  })

  test('aliased css has content', async () => {
    expect(await getColor('.aliased')).toBe('blue')
    // skipped: currently not supported see #8936
    // expect(await page.textContent('.aliased-content')).toMatch('.aliased')
    expect(await getColor('.aliased-module')).toBe('blue')
  })

  test('resolve imports field in CSS', async () => {
    expect(await getColor('.imports-field')).toBe('red')
  })

  test('resolve imports field in CSS URLs', async () => {
    for (const selector of [
      '.imports-field-url',
      '.imports-field-pattern-url',
    ]) {
      expect(await getBg(selector)).toMatch(
        isBundled ? /\/assets\/ok-[\w-]+\.png/ : '/ok.png?no-inline',
      )
    }
    expect(
      await page.$eval(
        '.imports-field-fragment',
        (el) => getComputedStyle(el).filter,
      ),
    ).toContain('#filter')
  })

  test.runIf(isBuild)(
    'warning can be suppressed by esbuild.logOverride',
    () => {
      serverLogs.forEach((log) => {
        // no warning from esbuild css minifier
        expect(log).not.toMatch('unsupported-css-property')
      })
    },
  )

  test('sugarss', async () => {
    const imported = await page.$('.sugarss')
    const atImport = await page.$('.sugarss-at-import')
    const atImportAlias = await page.$('.sugarss-at-import-alias')

    expect(await getColor(imported)).toBe('blue')
    expect(await getColor(atImport)).toBe('darkslateblue')
    expect(await getBg(atImport)).toMatch(
      isBundled ? /base64/ : '/nested/icon.png',
    )
    expect(await getColor(atImportAlias)).toBe('darkslateblue')
    expect(await getBg(atImportAlias)).toMatch(
      isBundled ? /base64/ : '/nested/icon.png',
    )

    if (isBuild) return

    editFile('sugarss.sss', (code) =>
      code.replace('color: blue', 'color: coral'),
    )
    await expect.poll(() => getColor(imported)).toBe('coral')

    editFile('nested/nested.sss', (code) =>
      code.replace('color: darkslateblue', 'color: blue'),
    )
    await expect.poll(() => getColor(atImport)).toBe('blue')
  })

  // NOTE: the match inline snapshot should generate by build mode
  test('async css order', async () => {
    await expect.poll(() => getColor('.async-green')).toBe('green')
    await expect.poll(() => getColor('.async-blue')).toBe('blue')
  })

  test('async css order with css modules', async () => {
    await expect.poll(() => getColor('.modules-pink')).toBe('pink')
  })

  test('@import scss', async () => {
    expect(await getColor('.at-import-scss')).toBe('red')
  })

  test('preprocessor imported from css resolves relative imports', async () => {
    const color = await page.evaluate(() =>
      getComputedStyle(document.documentElement)
        .getPropertyValue('--preprocessor-import-color')
        .trim(),
    )
    expect(color).toBe('cornflowerblue')
  })

  test.runIf(isBuild)('manual chunk path', async () => {
    // assert that the manual-chunk css is output in the directory specified in manualChunk (#12072)
    expect(
      findAssetFile(
        /manual-chunk-[-\w]{8}\.css$/,
        undefined,
        'assets/dir/dir2',
      ),
    ).toBeDefined()
  })

  test.runIf(isBuild)('CSS modules should be treeshaken if not used', () => {
    const css = findAssetFile(/\.css$/, undefined, undefined, true)
    expect(css).not.toContain('treeshake-module-b')
  })

  test.runIf(isBuild)('Scoped CSS via cssScopeTo should be treeshaken', () => {
    const css = findAssetFile(/\.css$/, undefined, undefined, true)
    expect(css).not.toMatch(/\btreeshake-scoped-b\b/)
    expect(css).not.toMatch(/\btreeshake-scoped-c\b/)
  })

  test('Scoped CSS should have a correct order', async () => {
    await page.goto(viteTestUrl + '/treeshake-scoped/')
    await expect.poll(() => getColor('.treeshake-scoped-order')).toBe('red')
    await expect.poll(() => getBgColor('.treeshake-scoped-order')).toBe('blue')
  })

  test.runIf(isBuild)(
    'empty CSS files should generate .css assets, not .js assets',
    () => {
      // Check that empty CSS entry point generates a .css file, not a .js file
      expect(findAssetFile(/empty-[-\w]{8}\.css$/)).toBeDefined()
      expect(findAssetFile(/empty-[-\w]{8}\.js$/)).toBeUndefined()
    },
  )
}
