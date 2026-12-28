import path from 'node:path'
import { expect, test } from 'vitest'
import { build } from '../../build'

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
