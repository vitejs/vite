import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { TraceMap, originalPositionFor } from '@jridgewell/trace-mapping'
import MagicString from 'magic-string'
import type { InternalModuleFormat } from 'rolldown'
import { describe, expect, onTestFinished, test } from 'vitest'
import { PartialEnvironment } from '../../baseEnvironment'
import { resolveConfig } from '../../config'
import type { InlineConfig } from '../../config'
import {
  convertTargets,
  createCSSResolvers,
  cssPlugin,
  cssPostPlugin,
  cssUrlRE,
  getEmptyChunkReplacer,
  hoistAtRules,
  injectInlinedCSS,
  isArbitraryModuleNamespaceIdentifierNameSupported,
  preprocessCSS,
  resolveLibCssFilename,
} from '../../plugins/css'
import { normalizePath } from '../../utils'

const dirname = import.meta.dirname

describe('search css url function', () => {
  test('some spaces before it', () => {
    expect(
      cssUrlRE.test("list-style-image: url('../images/bullet.jpg');"),
    ).toBe(true)
  })

  test('no space after colon', () => {
    expect(cssUrlRE.test("list-style-image:url('../images/bullet.jpg');")).toBe(
      true,
    )
  })

  test('at the beginning of line', () => {
    expect(cssUrlRE.test("url('../images/bullet.jpg');")).toBe(true)
  })

  test('as suffix of a function name', () => {
    expect(
      cssUrlRE.test(`@function svg-url($string) {
      @return "";
    }`),
    ).toBe(false)
  })

  test('after parenthesis', () => {
    expect(
      cssUrlRE.test(
        'mask-image: image(url(mask.png), skyblue, linear-gradient(rgba(0, 0, 0, 1.0), transparent));',
      ),
    ).toBe(true)
  })

  test('after comma', () => {
    expect(
      cssUrlRE.test(
        'mask-image: image(skyblue,url(mask.png), linear-gradient(rgba(0, 0, 0, 1.0), transparent));',
      ),
    ).toBe(true)
  })

  test('should capture the full url with escaped parentheses', () => {
    const css = 'background-image: url(public/awkward-name\\)2.png);'
    const match = cssUrlRE.exec(css)
    expect(match?.[1].trim()).toBe('public/awkward-name\\)2.png')
  })
})

describe('css modules', () => {
  test('includes arbitrary named exports for supported targets', async () => {
    const code = await transformCssModuleToJs({
      configFile: false,
      build: {
        target: 'es2022',
      },
    })

    // `switch` is a valid IdentifierName, so it uses the unquoted ES2015 form;
    // only `foo-bar` needs the quoted arbitrary-namespace form.
    expect(code).toContain('_arbitrary0 as switch')
    expect(code).toContain('_arbitrary1 as "foo-bar"')
  })

  test('includes keyword named exports for unsupported arbitrary name targets', async () => {
    const code = await transformCssModuleToJs({
      configFile: false,
      build: {
        target: 'es2021',
      },
    })

    expect(code).toContain('_arbitrary0 as switch')
    expect(code).toContain('"switch": "_switch_')
    expect(code).not.toContain(' as "foo-bar"')
    expect(code).toContain('"foo-bar": "_foo-bar_')
  })

  test('css module compose/from path resolutions', async () => {
    const { transform } = await createCssPluginTransform({
      configFile: false,
      resolve: {
        alias: [
          {
            find: '@',
            replacement: path.join(
              import.meta.dirname,
              './fixtures/css-module-compose',
            ),
          },
        ],
      },
    })

    const result = await transform(
      `\
.foo {
position: fixed;
composes: bar from '@/css/bar.module.css';
}`,
      '/css/foo.module.css',
    )

    expect(result.code).toMatchInlineSnapshot(
      `
      "._bar_1b4ow_1 {
        display: block;
        background: #f0f;
      }
      ._foo_86148_1 {
      position: fixed;
      }"
    `,
    )
  })

  test('custom generateScopedName', async () => {
    const { transform } = await createCssPluginTransform({
      configFile: false,
      css: {
        modules: {
          generateScopedName: 'custom__[hash:base64:5]',
        },
      },
    })
    const css = `\
.foo {
  color: red;
}`
    const result1 = await transform(css, '/foo.module.css') // server
    const result2 = await transform(css, '/foo.module.css?direct') // client
    expect(result1.code).toBe(result2.code)
  })

  test('custom generateScopedName with lightningcss', async () => {
    const { transform } = await createCssPluginTransform({
      configFile: false,
      css: {
        modules: {
          generateScopedName: 'custom__[hash:base64:5]',
        },
        transformer: 'lightningcss',
      },
    })
    const css = `\
.foo {
  color: red;
}`
    const result1 = await transform(css, '/foo.module.css') // server
    const result2 = await transform(css, '/foo.module.css?direct') // client
    expect(result1.code).toBe(result2.code)
  })
})

describe('url()', () => {
  for (const transformer of ['postcss', 'lightningcss'] as const) {
    describe(transformer, () => {
      const root = path.join(dirname, 'fixtures/css-url-imports')

      for (const [value, expected] of [
        [`url('#logo')`, '/logo.svg'],
        ['url(#assets/logo.svg)', '/logo.svg'],
        [`url('#logo?no-inline#icon')`, '/logo.svg?no-inline#icon'],
        ['image-set("#logo" 1x)', '/logo.svg'],
      ]) {
        test(`resolves package imports in ${value}`, async () => {
          const { transform } = await createCssPluginTransform({
            configFile: false,
            root,
            build: { assetsInlineLimit: 0 },
            css: { transformer },
          })
          const result = await transform(
            `.logo { background-image: ${value} }`,
            path.join(root, 'style.css'),
          )

          expect(result.code.replace(/['"]/g, '')).toContain(`(${expected}`)
        })
      }

      test('preserves local fragments', async () => {
        const { transform } = await createCssPluginTransform({
          configFile: false,
          root,
          build: { assetsInlineLimit: 0 },
          css: { transformer },
        })
        const result = await transform(
          `.filter { filter: url('#filter') }
         .mask { mask: url('#missing/path') }
         .external-fragment { mask: url('./logo.svg#icon') }`,
          path.join(root, 'style.css'),
        )

        const css = result.code.replace(/['"]/g, '')
        expect(css).toContain('url(#filter)')
        expect(css).toContain('url(#missing/path)')
        expect(result.code).toContain('/logo.svg#icon')
      })

      test('resolves imports in nested Sass files using their package scope', async () => {
        const { transform } = await createCssPluginTransform({
          configFile: false,
          root,
          build: { assetsInlineLimit: 0 },
          css: { transformer, preprocessorMaxWorkers: 0 },
        })
        const result = await transform(
          `@use './nested/style';`,
          path.join(root, 'style.scss'),
        )

        expect(result.code).toContain('/nested/nested-logo.svg')
        expect(result.code).toContain('#filter')
      })

      test('preserves nested fragments that match an entry package import', async () => {
        const { transform } = await createCssPluginTransform({
          configFile: false,
          root,
          build: { assetsInlineLimit: 0 },
          css: { transformer, preprocessorMaxWorkers: 0 },
        })
        const result = await transform(
          `@use './nested/collision';
           .entry { background: url('#collision') }`,
          path.join(root, 'style.scss'),
        )

        const css = result.code.replace(/['"]/g, '')
        expect(css).toMatch(/filter: url\(#collision\s*\)/)
        expect(css).toContain('/logo.svg')
        expect(result.code).toMatch(/url\('#quote"filter'\s*\)/)
        expect(result.code).toMatch(/url\(#escaped\\\)filter\s*\)/)
        expect(result.code).toMatch(/url\('#filter'\s*\)/)
      })

      for (const nested of [false, true]) {
        test(`propagates resolver errors in ${nested ? 'nested Sass' : 'CSS'} URLs`, async () => {
          const { transform } = await createCssPluginTransform({
            configFile: false,
            root,
            css: { transformer, preprocessorMaxWorkers: 0 },
            resolve: {
              alias: [
                {
                  find: '#logo',
                  replacement: '/broken.svg',
                  customResolver() {
                    throw new Error('CSS asset resolver failed')
                  },
                },
              ],
            },
          })

          await expect(
            transform(
              nested
                ? `@use './nested/style';`
                : `.logo { background: url('#logo') }`,
              path.join(root, nested ? 'style.scss' : 'style.css'),
            ),
          ).rejects.toThrow('CSS asset resolver failed')
        })
      }
    })
  }

  test('preserves sourcemap positions after restoring nested fragments', async () => {
    const root = path.join(dirname, 'fixtures/css-url-imports')
    const { transform } = await createCssPluginTransform({
      configFile: false,
      root,
      css: {
        devSourcemap: true,
        preprocessorMaxWorkers: 0,
        preprocessorOptions: { scss: { style: 'compressed' } },
      },
    })
    const result = await transform(
      `@use './nested/collision';`,
      path.join(root, 'style.scss'),
    )

    const colorIndex = result.code.indexOf('color:red')
    expect(colorIndex).toBeGreaterThan(-1)
    const beforeColor = result.code.slice(0, colorIndex).split('\n')
    const original = originalPositionFor(new TraceMap(result.map), {
      line: beforeColor.length,
      column: beforeColor.at(-1)!.length,
    })
    expect(original.source).toMatch(/nested\/_collision\.scss$/)
    expect(original.line).toBe(3)
    expect(original.column).toBe(2)
  })

  test('keeps a % that is not an escape sequence', async () => {
    const { transform } = await createCssPluginTransform({ configFile: false })
    const result = await transform(
      `.foo { background: url(./100%.png) }`,
      '/foo.css',
    )
    expect(result.code).toContain('100%.png')
  })

  test('rebases Sass interpolated url() without resolving against matching Sass partials or packages', async () => {
    const tmpDir = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'vite-scss-rebase-url-')),
    )
    onTestFinished(() => fs.rm(tmpDir, { recursive: true, force: true }))

    await fs.mkdir(path.join(tmpDir, 'sub/foobar'), { recursive: true })
    await fs.mkdir(path.join(tmpDir, 'sub/images'), { recursive: true })
    await fs.mkdir(path.join(tmpDir, 'sub/my-pkg'), { recursive: true })
    await fs.mkdir(path.join(tmpDir, 'node_modules/my-pkg'), {
      recursive: true,
    })
    await fs.mkdir(path.join(tmpDir, 'aliased'), { recursive: true })

    await fs.writeFile(path.join(tmpDir, 'sub/foobar/react.png'), 'png')
    await fs.writeFile(path.join(tmpDir, 'sub/images/react.png'), 'png')
    await fs.writeFile(path.join(tmpDir, 'sub/icon-dark.png'), 'png')
    await fs.writeFile(path.join(tmpDir, 'sub/my-pkg/react.png'), 'png')
    await fs.writeFile(path.join(tmpDir, 'sub/my-pkg-dark.png'), 'png')
    await fs.writeFile(
      path.join(tmpDir, 'node_modules/my-pkg/package.json'),
      JSON.stringify({ name: 'my-pkg', main: 'index.js' }),
    )
    await fs.writeFile(
      path.join(tmpDir, 'node_modules/my-pkg/index.js'),
      'export default 1\n',
    )
    await fs.writeFile(path.join(tmpDir, 'aliased/sprite.svg'), '<svg/>')
    await fs.writeFile(path.join(tmpDir, 'aliased/react.png'), 'png')
    // Directory index partial inside the aliased directory
    await fs.writeFile(path.join(tmpDir, 'aliased/_index.scss'), '')

    // Partial whose basename matches the target directory (`foobar/`)
    await fs.writeFile(
      path.join(tmpDir, 'sub/_foobar.scss'),
      `@use './mixins' as *;\n@include body-background('react');\n`,
    )
    // Directory index partial inside `images/`
    await fs.writeFile(path.join(tmpDir, 'sub/images/_index.scss'), '')
    // Partial matching prefix before interpolation (`icon#{$suffix}.png`) and fragment (`icon#hash`)
    await fs.writeFile(path.join(tmpDir, 'sub/_icon.scss'), '')
    await fs.writeFile(
      path.join(tmpDir, 'sub/_mixins.scss'),
      `@mixin body-background($img-name: 'react') {
  .a { background-image: url("foobar/#{$img-name}.png"); }
  .b { background-image: url("images/#{$img-name}.png"); }
  .b-unquoted { background-image: url(images/#{$img-name}.png); }
  $suffix: '-dark';
  .c { background-image: url("icon#{$suffix}.png"); }
  .pkg { background-image: url("my-pkg/#{$img-name}.png"); }
  .pkg-prefix { background-image: url("my-pkg#{$suffix}.png"); }
  .aliased-interp { background-image: url("@aliased/#{$img-name}.png"); }
  $id: 'star';
  $ver: '2';
  .d { background-image: url("@aliased/sprite.svg##{$id}"); }
  .e { background-image: url("@aliased/sprite.svg#icon-#{$id}"); }
  .f { background-image: url("@aliased/sprite.svg?v=#{$ver}"); }
  .g { background-image: url("icon#hash"); }
}
`,
    )

    const { transform } = await createCssPluginTransform({
      configFile: false,
      root: tmpDir,
      build: { assetsInlineLimit: 0 },
      resolve: {
        alias: {
          '@aliased': path.join(tmpDir, 'aliased'),
        },
      },
      css: { preprocessorMaxWorkers: 0 },
    })

    const result = await transform(
      `@use './sub/foobar';`,
      path.join(tmpDir, 'style.scss'),
    )

    expect(result.code).toContain(
      '.a {\n  background-image: url("/sub/foobar/react.png");',
    )
    expect(result.code).toContain(
      '.b {\n  background-image: url("/sub/images/react.png");',
    )
    expect(result.code).toContain(
      '.b-unquoted {\n  background-image: url("/sub/images/react.png");',
    )
    expect(result.code).toContain(
      '.c {\n  background-image: url("/sub/icon-dark.png");',
    )
    expect(result.code).toContain(
      '.pkg {\n  background-image: url("/sub/my-pkg/react.png");',
    )
    expect(result.code).toContain(
      '.pkg-prefix {\n  background-image: url("/sub/my-pkg-dark.png");',
    )
    expect(result.code).toContain(
      '.aliased-interp {\n  background-image: url("/aliased/react.png");',
    )
    expect(result.code).toContain(
      '.d {\n  background-image: url("/aliased/sprite.svg#star");',
    )
    expect(result.code).toContain(
      '.e {\n  background-image: url("/aliased/sprite.svg#icon-star");',
    )
    expect(result.code).toContain(
      '.f {\n  background-image: url("/aliased/sprite.svg?v=2");',
    )
    expect(result.code).toContain(
      '.g {\n  background-image: url("sub/icon#hash");',
    )
  })
})

describe('hoist @ rules', () => {
  test('hoist @import', async () => {
    const css = `.foo{color:red;}@import "bla";`
    const result = await hoistAtRules(css)
    expect(result).toBe(`@import "bla";.foo{color:red;}`)
  })

  test('hoist @import url with semicolon', async () => {
    const css = `.foo{color:red;}@import url("bla;bla");`
    const result = await hoistAtRules(css)
    expect(result).toBe(`@import url("bla;bla");.foo{color:red;}`)
  })

  test('hoist @import url data with semicolon', async () => {
    const css = `.foo{color:red;}@import url(data:image/png;base64,iRxVB0);`
    const result = await hoistAtRules(css)
    expect(result).toBe(
      `@import url(data:image/png;base64,iRxVB0);.foo{color:red;}`,
    )
  })

  test('hoist @import with semicolon in quotes', async () => {
    const css = `.foo{color:red;}@import "bla;bar";`
    const result = await hoistAtRules(css)
    expect(result).toBe(`@import "bla;bar";.foo{color:red;}`)
  })

  test('hoist @charset', async () => {
    const css = `.foo{color:red;}@charset "utf-8";`
    const result = await hoistAtRules(css)
    expect(result).toBe(`@charset "utf-8";.foo{color:red;}`)
  })

  test('hoist one @charset only', async () => {
    const css = `.foo{color:red;}@charset "utf-8";@charset "utf-8";`
    const result = await hoistAtRules(css)
    expect(result).toBe(`@charset "utf-8";.foo{color:red;}`)
  })

  test('hoist @import and @charset', async () => {
    const css = `.foo{color:red;}@import "bla";@charset "utf-8";.bar{color:green;}@import "baz";`
    const result = await hoistAtRules(css)
    expect(result).toBe(
      `@charset "utf-8";@import "bla";@import "baz";.foo{color:red;}.bar{color:green;}`,
    )
  })

  test('dont hoist @import in comments', async () => {
    const css = `.foo{color:red;}/* @import "bla"; */@import "bar";`
    const result = await hoistAtRules(css)
    expect(result).toBe(`@import "bar";.foo{color:red;}/* @import "bla"; */`)
  })

  test('dont hoist @charset in comments', async () => {
    const css = `.foo{color:red;}/* @charset "utf-8"; */@charset "utf-8";`
    const result = await hoistAtRules(css)
    expect(result).toBe(
      `@charset "utf-8";.foo{color:red;}/* @charset "utf-8"; */`,
    )
  })

  test('dont hoist @import and @charset in comments', async () => {
    const css = `
.foo{color:red;}
/*
  @import "bla";
*/
@charset "utf-8";
/*
  @charset "utf-8";
  @import "bar";
*/
@import "baz";`
    const result = await hoistAtRules(css)
    expect(result).toMatchInlineSnapshot(`
      "@charset "utf-8";@import "baz";
      .foo{color:red;}
      /*
        @import "bla";
      */

      /*
        @charset "utf-8";
        @import "bar";
      */
      "
    `)
  })
})

async function createCssPluginTransform(inlineConfig: InlineConfig = {}) {
  const config = await resolveConfig(inlineConfig, 'serve')
  const environment = new PartialEnvironment('client', config)

  const { transform, buildStart, buildEnd } = cssPlugin(config)

  // @ts-expect-error buildStart is function
  await buildStart.call({})
  onTestFinished(async () => {
    // @ts-expect-error buildEnd is function
    await buildEnd.call({})
  })

  return {
    async transform(code: string, id: string) {
      // @ts-expect-error transform.handler is function
      return await transform.handler.call(
        {
          addWatchFile() {
            return
          },
          environment,
        },
        code,
        id,
        { attributes: {} },
      )
    },
  }
}

async function transformCssModuleToJs(inlineConfig: InlineConfig = {}) {
  const config = await resolveConfig(inlineConfig, 'build')
  const environment = new PartialEnvironment('client', config)
  const css = `.switch {
  color: red;
}
.foo-bar {
  color: blue;
}`
  const id = '/foo.module.css'

  const { transform, buildStart } = cssPlugin(config)

  // @ts-expect-error buildStart is function
  await buildStart.call({})

  // @ts-expect-error transform.handler is function
  const cssResult = await transform.handler.call(
    {
      addWatchFile() {
        return
      },
      environment,
    },
    css,
    id,
    { attributes: {} },
  )

  const postPlugin = cssPostPlugin(config)

  // @ts-expect-error transform.handler is function
  const jsResult = await postPlugin.transform.handler.call(
    {
      environment,
    },
    cssResult.code,
    id,
    { attributes: {} },
  )

  return jsResult.code
}

describe('convertTargets', () => {
  test('detects arbitrary module namespace identifier name target support', () => {
    expect(isArbitraryModuleNamespaceIdentifierNameSupported('es2022')).toBe(
      true,
    )
    expect(
      isArbitraryModuleNamespaceIdentifierNameSupported(
        'baseline-widely-available',
      ),
    ).toBe(true)
    expect(isArbitraryModuleNamespaceIdentifierNameSupported('es2021')).toBe(
      false,
    )
    expect(isArbitraryModuleNamespaceIdentifierNameSupported('node16')).toBe(
      true,
    )
    expect(
      isArbitraryModuleNamespaceIdentifierNameSupported([
        'chrome88',
        'safari14.1',
      ]),
    ).toBe(true)
    expect(
      isArbitraryModuleNamespaceIdentifierNameSupported([
        'chrome88',
        'safari14.0',
      ]),
    ).toBe(false)
    expect(isArbitraryModuleNamespaceIdentifierNameSupported('chrome87')).toBe(
      false,
    )
  })

  test('basic cases', () => {
    expect(convertTargets('es2018')).toStrictEqual({
      chrome: 4128768,
      edge: 5177344,
      firefox: 3801088,
      safari: 786432,
      ios_saf: 786432,
      opera: 3276800,
    })
    expect(convertTargets(['safari13.1', 'ios13', 'node14'])).toStrictEqual({
      ios_saf: 851968,
      safari: 852224,
    })
  })

  test('supports es6 as an alias of es2015', () => {
    expect(convertTargets('es6')).toStrictEqual(convertTargets('es2015'))
  })

  test('returns undefined when there is no constraint', () => {
    expect(convertTargets('esnext')).toBeUndefined()
    expect(convertTargets(['esnext'])).toBeUndefined()
    expect(convertTargets(false)).toBeUndefined()
    expect(convertTargets(['esnext', 'chrome148'])).toStrictEqual({
      chrome: 0x94_00_00,
    })
  })
})

describe('getEmptyChunkReplacer', () => {
  test('replaces import call', () => {
    const code = `\
import "some-module";
import "pure_css_chunk.js";
import "other-module";`

    const replacer = getEmptyChunkReplacer(['pure_css_chunk.js'], 'es')
    const replaced = replacer(code, 'index.js')
    expect(replaced).toHaveLength(code.length)
    expect(replaced).toMatchInlineSnapshot(`
      "import "some-module";
      /* empty css             */
      import "other-module";"
    `)
  })

  test('replaces import call without new lines', () => {
    const code = `import "some-module";import "pure_css_chunk.js";import "other-module";`

    const replacer = getEmptyChunkReplacer(['pure_css_chunk.js'], 'es')
    const replaced = replacer(code, 'index.js')
    expect(replaced).toHaveLength(code.length)
    expect(replaced).toMatchInlineSnapshot(
      `"import "some-module";/* empty css             */import "other-module";"`,
    )
  })

  test('replaces require call', () => {
    const code = `\
require("some-module");
require("pure_css_chunk.js");
require("other-module");`

    const replacer = getEmptyChunkReplacer(['pure_css_chunk.js'], 'cjs')
    const replaced = replacer(code, 'index.js')
    expect(replaced).toHaveLength(code.length)
    expect(replaced).toMatchInlineSnapshot(`
      "require("some-module");
      ;/* empty css              */
      require("other-module");"
    `)
  })

  test('replaces require call in minified code without new lines', () => {
    const code = `require("some-module");require("pure_css_chunk.js");require("other-module");`

    const replacer = getEmptyChunkReplacer(['pure_css_chunk.js'], 'cjs')
    const replaced = replacer(code, 'index.js')
    expect(replaced).toHaveLength(code.length)
    expect(replaced).toMatchInlineSnapshot(
      `"require("some-module");;/* empty css              */require("other-module");"`,
    )
  })

  test('replaces require call in minified code that uses comma operator', () => {
    const code =
      'require("some-module"),require("pure_css_chunk.js"),require("other-module");'

    const replacer = getEmptyChunkReplacer(['pure_css_chunk.js'], 'cjs')
    const newCode = replacer(code, 'index.js')
    expect(newCode).toHaveLength(code.length)
    expect(newCode).toMatchInlineSnapshot(
      `"require("some-module"),/* empty css               */require("other-module");"`,
    )
    // So there should be no pure css chunk anymore
    expect(newCode).not.toContain('pure_css_chunk.js')
  })

  test('replaces require call in minified code that uses comma operator 2', () => {
    const code = 'require("pure_css_chunk.js"),console.log();'
    const replacer = getEmptyChunkReplacer(['pure_css_chunk.js'], 'cjs')
    const newCode = replacer(code, 'index.js')
    expect(newCode).toHaveLength(code.length)
    expect(newCode).toMatchInlineSnapshot(
      `"/* empty css               */console.log();"`,
    )
    expect(newCode).not.toContain('pure_css_chunk.js')
  })

  test('replaces require call in minified code that uses comma operator followed by assignment', () => {
    const code =
      'require("some-module"),require("pure_css_chunk.js");const v=require("other-module");'

    const replacer = getEmptyChunkReplacer(['pure_css_chunk.js'], 'cjs')
    const newCode = replacer(code, 'index.js')
    expect(newCode).toHaveLength(code.length)
    expect(newCode).toMatchInlineSnapshot(
      `"require("some-module");/* empty css               */const v=require("other-module");"`,
    )
    expect(newCode).not.toContain('pure_css_chunk.js')
  })

  test('keeps imports of other chunks whose path ends with the pure css chunk file name', () => {
    const code = `import "./dep.js";import "./styles/dep.js";import "./notdep.js";`

    const replacer = getEmptyChunkReplacer(['styles/dep.js'], 'es')
    const replaced = replacer(code, 'index.js')
    expect(replaced).toHaveLength(code.length)
    expect(replaced).toBe(
      `import "./dep.js";/* empty css           */import "./notdep.js";`,
    )
  })

  test('keeps requires of other chunks whose path ends with the pure css chunk file name', () => {
    const code = `const require_dep = require("./dep.js");require("./styles/dep.js");`

    const replacer = getEmptyChunkReplacer(['styles/dep.js'], 'cjs')
    const replaced = replacer(code, 'index.js')
    expect(replaced).toHaveLength(code.length)
    expect(replaced).toBe(
      `const require_dep = require("./dep.js");;/* empty css            */`,
    )
  })

  test('resolves imports against the directory of the importing chunk', () => {
    const code = `import "../styles/dep.js";import "./styles/dep.js";`

    const replacer = getEmptyChunkReplacer(['styles/dep.js'], 'es')
    const replaced = replacer(code, 'nested/index.js')
    expect(replaced).toHaveLength(code.length)
    expect(replaced).toBe(`/* empty css            */import "./styles/dep.js";`)
  })
})

describe('preprocessCSS', () => {
  test('works', async () => {
    const resolvedConfig = await resolveConfig({ configFile: false }, 'serve')
    const result = await preprocessCSS(
      `\
.foo {
  color:red;
  background: url(./foo.png);
}`,
      'foo.css',
      resolvedConfig,
    )
    expect(result.code).toMatchInlineSnapshot(`
      ".foo {
        color:red;
        background: url(./foo.png);
      }"
    `)
  })

  test('works with lightningcss', async () => {
    const resolvedConfig = await resolveConfig(
      {
        configFile: false,
        css: { transformer: 'lightningcss' },
      },
      'serve',
    )
    const result = await preprocessCSS(
      `\
.foo {
  color: red;
  background: url(./foo.png);
}`,
      'foo.css',
      resolvedConfig,
    )
    expect(result.code).toMatchInlineSnapshot(`
      ".foo {
        color: red;
        background: url("./foo.png");
      }
      "
    `)
  })

  test('lightningcss preserves $ in external @import url', async () => {
    const resolvedConfig = await resolveConfig(
      {
        configFile: false,
        css: { transformer: 'lightningcss' },
      },
      'serve',
    )
    const result = await preprocessCSS(
      `@import 'http://example.com/a.css?x=$&y';`,
      'foo.css',
      resolvedConfig,
    )
    expect(result.code).toContain('http://example.com/a.css?x=$&y')
  })
})

// Sass does not consult the `main` field; see
// https://sass-lang.com/documentation/js-api/classes/nodepackageimporter/
describe('sass package resolution', () => {
  const fixtureRoot = path.resolve(dirname, 'fixtures/sass-package-resolution')
  const importer = path.resolve(fixtureRoot, 'entry.scss')

  async function getSassResolver() {
    const config = await resolveConfig(
      { configFile: false, root: fixtureRoot },
      'serve',
    )
    const environment = new PartialEnvironment('client', config)
    const resolvers = createCSSResolvers(config)
    return (id: string) => resolvers.sass(environment, id, importer)
  }

  test('resolves to index.scss at package root, ignoring main field', async () => {
    const resolve = await getSassResolver()
    const resolved = await resolve('sass-pkg-with-index')
    expect(resolved).toBe(
      normalizePath(
        path.resolve(
          fixtureRoot,
          'node_modules/sass-pkg-with-index/index.scss',
        ),
      ),
    )
  })
})

describe('resolveLibCssFilename', () => {
  test('use name from package.json', () => {
    const filename = resolveLibCssFilename(
      {
        entry: 'mylib.js',
      },
      path.resolve(dirname, '../packages/name'),
    )
    expect(filename).toBe('mylib.css')
  })

  test('set cssFileName', () => {
    const filename = resolveLibCssFilename(
      {
        entry: 'mylib.js',
        cssFileName: 'style',
      },
      path.resolve(dirname, '../packages/noname'),
    )
    expect(filename).toBe('style.css')
  })

  test('use fileName if set', () => {
    const filename = resolveLibCssFilename(
      {
        entry: 'mylib.js',
        fileName: 'custom-name',
      },
      path.resolve(dirname, '../packages/name'),
    )
    expect(filename).toBe('custom-name.css')
  })

  test('use fileName if set and has array entry', () => {
    const filename = resolveLibCssFilename(
      {
        entry: ['mylib.js', 'mylib2.js'],
        fileName: 'custom-name',
      },
      path.resolve(dirname, '../packages/name'),
    )
    expect(filename).toBe('custom-name.css')
  })
})

describe('injectInlinedCSS', () => {
  function getInlinedCSSInjectedCode(
    code: string,
    format: InternalModuleFormat,
  ) {
    const s = new MagicString(code)
    injectInlinedCSS(
      s,
      {
        error(e) {
          throw e
        },
      },
      code,
      format,
      'injectCSS();',
    )
    return s.toString()
  }

  test('should inject CSS for iife without exports from esm', async () => {
    const result = getInlinedCSSInjectedCode(
      `(function() {

"use strict";

//#region src/index.js
(async () => {
	await new Promise((resolve) => setTimeout(resolve, 1e3));
	console.log("foo");
})();

//#endregion
})();`,
      'iife',
    )
    expect(result).toMatchInlineSnapshot(`
      "(function() {

      "use strict";injectCSS();

      //#region src/index.js
      (async () => {
      	await new Promise((resolve) => setTimeout(resolve, 1e3));
      	console.log("foo");
      })();

      //#endregion
      })();"
    `)
  })

  test('should inject helper for iife without exports from cjs', async () => {
    const result = getInlinedCSSInjectedCode(
      `(function() {


//#region src/index.js
(async () => {
	await new Promise((resolve) => setTimeout(resolve, 1e3));
	console.log("foo");
})();

//#endregion
})();`,
      'iife',
    )
    expect(result).toMatchInlineSnapshot(`
      "(function() {injectCSS();


      //#region src/index.js
      (async () => {
      	await new Promise((resolve) => setTimeout(resolve, 1e3));
      	console.log("foo");
      })();

      //#endregion
      })();"
    `)
  })

  test('should inject helper for iife with exports', async () => {
    const result = getInlinedCSSInjectedCode(
      `var lib = (function(exports) {


//#region entry.js
(async () => {
	await new Promise((resolve) => setTimeout(resolve, 1e3));
	console.log("foo");
})();
const foo = "foo";

//#endregion
exports.foo = foo;
return exports;
})({});`,
      'iife',
    )
    expect(result).toMatchInlineSnapshot(`
      "var lib = (function(exports) {injectCSS();


      //#region entry.js
      (async () => {
      	await new Promise((resolve) => setTimeout(resolve, 1e3));
      	console.log("foo");
      })();
      const foo = "foo";

      //#endregion
      exports.foo = foo;
      return exports;
      })({});"
    `)
  })

  test('should inject helper for iife with nested name', async () => {
    const result = getInlinedCSSInjectedCode(
      `this.nested = this.nested || {};
this.nested.lib = (function(exports) {

Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });

//#region a.ts
	const foo = "foo";

//#endregion
exports.foo = foo;
return exports;
})({});`,
      'iife',
    )
    expect(result).toMatchInlineSnapshot(`
      "this.nested = this.nested || {};
      this.nested.lib = (function(exports) {injectCSS();

      Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });

      //#region a.ts
      	const foo = "foo";

      //#endregion
      exports.foo = foo;
      return exports;
      })({});"
    `)
  })

  test('should inject helper for umd without exports', async () => {
    const result = getInlinedCSSInjectedCode(
      `(function(factory) {

  typeof define === 'function' && define.amd ? define([], factory) :
  factory();
})(function() {

//#region entry.js
(async () => {
	await new Promise((resolve) => setTimeout(resolve, 1e3));
	console.log("foo");
})();

//#endregion
});`,
      'umd',
    )
    expect(result).toMatchInlineSnapshot(`
      "(function(factory) {

        typeof define === 'function' && define.amd ? define([], factory) :
        factory();
      })(function() {injectCSS();

      //#region entry.js
      (async () => {
      	await new Promise((resolve) => setTimeout(resolve, 1e3));
      	console.log("foo");
      })();

      //#endregion
      });"
    `)
  })

  test('should inject helper for umd with exports', async () => {
    const result = getInlinedCSSInjectedCode(
      `(function(global, factory) {
  typeof exports === 'object' && typeof module !== 'undefined' ?  factory(exports) :
  typeof define === 'function' && define.amd ? define(['exports'], factory) :
  (global = typeof globalThis !== 'undefined' ? globalThis : global || self, factory((global.lib = {})));
})(this, function(exports) {

//#region entry.js
(async () => {
	await new Promise((resolve) => setTimeout(resolve, 1e3));
	console.log("foo");
})();
const foo = "foo";

//#endregion
exports.foo = foo;
});`,
      'umd',
    )
    expect(result).toMatchInlineSnapshot(`
      "(function(global, factory) {
        typeof exports === 'object' && typeof module !== 'undefined' ?  factory(exports) :
        typeof define === 'function' && define.amd ? define(['exports'], factory) :
        (global = typeof globalThis !== 'undefined' ? globalThis : global || self, factory((global.lib = {})));
      })(this, function(exports) {injectCSS();

      //#region entry.js
      (async () => {
      	await new Promise((resolve) => setTimeout(resolve, 1e3));
      	console.log("foo");
      })();
      const foo = "foo";

      //#endregion
      exports.foo = foo;
      });"
    `)
  })

  test('should inject helper for umd with only default export', async () => {
    const result = getInlinedCSSInjectedCode(
      `(function(global, factory) {
  typeof exports === 'object' && typeof module !== 'undefined' ? module.exports =  factory() :
  typeof define === 'function' && define.amd ? define([], factory) :
  (global = typeof globalThis !== 'undefined' ? globalThis : global || self, (global.lib = factory()));
})(this, function() {

//#region entry.js
(async () => {
	await new Promise((resolve) => setTimeout(resolve, 1e3));
	console.log("foo");
})();
var index_default = "foo";

//#endregion
return index_default;
});`,
      'umd',
    )
    expect(result).toMatchInlineSnapshot(`
      "(function(global, factory) {
        typeof exports === 'object' && typeof module !== 'undefined' ? module.exports =  factory() :
        typeof define === 'function' && define.amd ? define([], factory) :
        (global = typeof globalThis !== 'undefined' ? globalThis : global || self, (global.lib = factory()));
      })(this, function() {injectCSS();

      //#region entry.js
      (async () => {
      	await new Promise((resolve) => setTimeout(resolve, 1e3));
      	console.log("foo");
      })();
      var index_default = "foo";

      //#endregion
      return index_default;
      });"
    `)
  })

  test('should inject helper for umd with nested name', async () => {
    const result = getInlinedCSSInjectedCode(
      `(function(global, factory) {
  typeof exports === 'object' && typeof module !== 'undefined' ?  factory(exports) :
  typeof define === 'function' && define.amd ? define(['exports'], factory) :
  (global = typeof globalThis !== 'undefined' ? globalThis : global || self, factory((global.nested = global.nested || {},global.nested.lib = {})));
})(this, function(exports) {
Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });

//#region a.ts
	const foo = "foo";

//#endregion
exports.foo = foo;
});`,
      'umd',
    )
    expect(result).toMatchInlineSnapshot(`
      "(function(global, factory) {
        typeof exports === 'object' && typeof module !== 'undefined' ?  factory(exports) :
        typeof define === 'function' && define.amd ? define(['exports'], factory) :
        (global = typeof globalThis !== 'undefined' ? globalThis : global || self, factory((global.nested = global.nested || {},global.nested.lib = {})));
      })(this, function(exports) {injectCSS();
      Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });

      //#region a.ts
      	const foo = "foo";

      //#endregion
      exports.foo = foo;
      });"
    `)
  })

  test('should inject multiple helpers', async () => {
    const result = getInlinedCSSInjectedCode(
      `(function() {

"use strict";

//#region src/index.js
(async () => {
	await new Promise((resolve) => setTimeout(resolve, 1e3));
	console.log("foo", { ..."foo" });
})();

//#endregion
})();`,
      'iife',
    )
    expect(result).toMatchInlineSnapshot(`
      "(function() {

      "use strict";injectCSS();

      //#region src/index.js
      (async () => {
      	await new Promise((resolve) => setTimeout(resolve, 1e3));
      	console.log("foo", { ..."foo" });
      })();

      //#endregion
      })();"
    `)
  })

  test('should inject CSS after the shebang line for es', async () => {
    const result = getInlinedCSSInjectedCode(
      `#!/usr/bin/env node
console.log("foo");`,
      'es',
    )
    expect(result).toMatchInlineSnapshot(`
      "#!/usr/bin/env node
      injectCSS();console.log("foo");"
    `)
  })

  test('should inject CSS at the start for es without shebang', async () => {
    const result = getInlinedCSSInjectedCode(`console.log("foo");`, 'es')
    expect(result).toMatchInlineSnapshot(`"injectCSS();console.log("foo");"`)
  })

  test('should inject CSS for es shebang without trailing newline', async () => {
    const result = getInlinedCSSInjectedCode(`#!/usr/bin/env node`, 'es')
    expect(result).toMatchInlineSnapshot(`
      "#!/usr/bin/env node
      injectCSS();"
    `)
  })
})
