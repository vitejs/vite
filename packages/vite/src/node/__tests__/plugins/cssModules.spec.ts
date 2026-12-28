import path from 'node:path'
import { describe, expect, onTestFinished, test } from 'vitest'
import { build } from '../../build'
import type { InlineConfig } from '../../config'
import { createServer } from '../../server'

const root = path.join(import.meta.dirname, '../fixtures/css-module-link')

async function buildFixture(entry: string, config: InlineConfig = {}) {
  const result = await build({
    ...config,
    root,
    configFile: false,
    logLevel: 'silent',
    build: {
      write: false,
      minify: false,
      cssMinify: false,
      ...config.build,
      rolldownOptions: {
        ...config.build?.rolldownOptions,
        input: path.join(root, entry),
        preserveEntrySignatures: 'strict',
      },
    },
  })
  const { output } = Array.isArray(result) ? result[0] : (result as any)
  const { code } = output.find((o: any) => o.type === 'chunk')
  const css: string =
    output.find((o: any) => o.fileName.endsWith('.css'))?.source ?? ''
  return { code, css }
}

const load = (code: string) =>
  import(/* @vite-ignore */ `data:text/javascript,${encodeURIComponent(code)}`)

describe('css modules that are composed from', () => {
  test('are included once, before the files that use them', async () => {
    const { css } = await buildFixture('main.js')
    expect(css.match(/color: blue/g)).toHaveLength(1)
    expect(css.indexOf('color: blue')).toBeLessThan(css.indexOf('color: red'))
    // they also go through the preprocessor of their own language
    expect(css).toContain('color: teal')
    expect(css).not.toContain('$color')
  })

  const configs: Array<[string, InlineConfig]> = [
    ['default options', {}],
    [
      'a target without arbitrary export names',
      { build: { target: 'es2020' } },
    ],
    [
      'names that are the same after localsConvention',
      { css: { modules: { localsConvention: 'camelCaseOnly' } } },
    ],
    [
      'global modules',
      { css: { modules: { globalModulePaths: [/\/names\.module/] } } },
    ],
    [
      'external files',
      { build: { rolldownOptions: { external: [/\/names\.module/] } } },
    ],
  ]
  for (const [name, config] of configs) {
    test(`export the right class names with ${name}`, async () => {
      const { code, css } = await buildFixture(
        'composes-names.module.css',
        config,
      )
      const { default: classes } = await load(code)
      expect(classes.names).toMatch(
        /^_names_\w+_1 _foo-bar_\w+_1 _default_\w+_9$/,
      )
      for (const name of classes.names.split(' ').slice(1)) {
        expect(css).toContain(`.${name} {`)
      }
    })
  }

  test('can compose from other files that are not named as css modules', async () => {
    const { code, css } = await buildFixture('nested.module.css')
    const { default: classes } = await load(code)
    expect(classes.nested).toMatch(/^_nested_\w+_1 _outer_\w+_1 _inner_\w+_1$/)
    expect(css).toContain(`.${classes.nested.split(' ')[2]} {`)
  })

  test('can not depend on each other', async () => {
    await expect(buildFixture('circular-a.module.css')).rejects.toThrow(
      'Circular dependency',
    )

    const server = await createServer({
      root,
      configFile: false,
      logLevel: 'silent',
      server: { middlewareMode: true, ws: false, watch: null },
      optimizeDeps: { noDiscovery: true },
    })
    onTestFinished(() => server.close())
    await expect(
      server.ssrLoadModule('/circular-a.module.css'),
    ).rejects.toThrow('Circular dependency')
  })
})
