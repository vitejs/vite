import path from 'node:path'
import { describe, expect, test } from 'vitest'
import { build } from '../../build'
import {
  applyEdits,
  createDefaultRename,
  inlineCSSValues,
  scopeCSS,
} from '../../plugins/cssModules'

function scope(css: string, options: { global?: boolean } = {}) {
  const { edits, exports } = scopeCSS(css, {
    rename: (name) => `_${name}`,
    global: false,
    exportGlobals: false,
    ...options,
  })
  return { css: applyEdits(css, edits), exports: Object.fromEntries(exports) }
}

describe('scopeCSS', () => {
  for (const [input, output] of [
    ['.a.b > #c:hover{}', '._a._b > #_c:hover{}'],
    [
      '[data-x=".b"] .a::before{content:".c{"}',
      '[data-x=".b"] ._a::before{content:".c{"}',
    ],
    ['/* .a{} */ .b{margin:.5px}', '/* .a{} */ ._b{margin:.5px}'],
    [
      '.a{&:hover .b{} @media print{.c{}}}',
      '._a{&:hover ._b{} @media print{._c{}}}',
    ],
    [':global(.a) .b, :global .c .d, .e{}', '.a ._b, .c .d, ._e{}'],
    ['@scope (.a) to (.b){}', '@scope (._a) to (._b){}'],
    ['.a{background:url(data:x;.b{})}', '._a{background:url(data:x;.b{})}'],
  ]) {
    test(`selector ${input}`, () => {
      expect(scope(input).css).toBe(output)
    })
  }

  for (const [input, output] of [
    ['@keyframes a{50.5%{}}', '@keyframes _a{50.5%{}}'],
    ['@keyframes :global(a){}', '@keyframes a{}'],
    ['.x{animation:a 1s ease infinite}', '._x{animation:_a 1s ease infinite}'],
    [
      '.x{animation:infinite infinite, ease 1s}',
      '._x{animation:infinite _infinite, ease 1s}',
    ],
    ['.x{animation:global(a) var(--b)}', '._x{animation:a var(--b)}'],
    [':global .x{animation:a}', '.x{animation:a}'],
  ]) {
    test(`animation ${input}`, () => {
      expect(scope(input).css).toBe(output)
    })
  }

  test('composes', () => {
    const { css, exports } = scope(
      `.a{color:red} .b{composes:a; composes: c d from "./x.css"; composes: e from global}`,
    )
    expect(css).toBe('._a{color:red} ._b{}')
    expect(exports.b).toStrictEqual([
      '_b',
      '_a',
      { from: './x.css', name: 'c' },
      { from: './x.css', name: 'd' },
      'e',
    ])
  })

  for (const input of [
    '.a .b{composes:c}',
    '.a{.b{composes:c}}',
    '.a{composes:missing}',
  ]) {
    test(`invalid composes ${input}`, () => {
      expect(() => scope(input)).toThrow(/composition is only|not found/)
    })
  }

  test('unescapes exported names', () => {
    expect(scope('.sm\\:a{}')).toStrictEqual({
      css: '._sm\\:a{}',
      exports: { 'sm:a': ['_sm:a'] },
    })
  })
})

test('inlineCSSValues', async () => {
  const css = `@value a, b as c from "./x.css"; @value d: 1px a; :export{e:d} .x{margin:d;color:c}`
  const values = (await inlineCSSValues(css, async () => ({
    a: '2px',
    b: 'red',
  })))!
  expect(applyEdits(css, values.edits).trim()).toBe(
    '.x{margin:1px 2px;color:red}',
  )
  expect(Object.fromEntries(values.exports)).toStrictEqual({
    a: '2px',
    c: 'red',
    d: '1px 2px',
    e: '1px 2px',
  })
  expect([...values.imports]).toStrictEqual(['./x.css'])
  expect(await inlineCSSValues('.a{}', async () => ({}))).toBeUndefined()
})

test('createDefaultRename generates the names of postcss-modules', () => {
  const rename = createDefaultRename('.foo {\nposition: fixed;\n}\n.bar{}')
  expect([rename('foo'), rename('bar')]).toStrictEqual([
    '_foo_d7uri_1',
    '_bar_d7uri_4',
  ])
})

test('files that are composed from are linked, not inlined', async () => {
  const root = path.join(import.meta.dirname, '../fixtures/css-module-link')
  const result = await build({
    root,
    configFile: false,
    logLevel: 'silent',
    build: {
      write: false,
      cssMinify: false,
      rolldownOptions: { input: path.join(root, 'main.js') },
    },
  })
  const { output } = Array.isArray(result) ? result[0] : (result as any)
  const css: string = output.find((o: any) =>
    o.fileName.endsWith('.css'),
  ).source

  // the shared rule is emitted once, before the rules that override it
  expect(css.match(/color: blue/g)).toHaveLength(1)
  expect(css.indexOf('color: blue')).toBeLessThan(css.indexOf('color: red'))
  // it also goes through the preprocessor of its own language
  expect(css).toContain('color: teal')
  expect(css).not.toContain('$color')
})
