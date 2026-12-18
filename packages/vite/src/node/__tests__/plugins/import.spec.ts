import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import MagicString from 'magic-string'
import { parseAst } from 'rolldown/parseAst'
import { beforeEach, describe, expect, test, vi } from 'vitest'
import {
  initEsModuleLexer,
  parseWithEsModuleLexer,
} from '../../es-module-lexer'
import {
  interopNamedImports,
  transformCjsImport,
} from '../../plugins/importAnalysis'
import { createServer } from '../../server'
import { rewriteIdentifierReferences } from '../../ssr/ssrTransform'

describe('runTransform', () => {
  const config: any = {
    command: 'serve',
    logger: {
      warn: vi.fn(),
    },
  }

  function runTransformCjsImport(importExp: string, isNodeMode: boolean) {
    const result = transformCjsImport(
      importExp,
      './node_modules/.vite/deps/react.js',
      'react',
      0,
      'modA',
      isNodeMode,
      config,
    )
    if (result === undefined) return undefined
    const joined = result.hoistedAssignments
      ? `${result.hoistedAssignments}; ${result.importLine}`
      : result.importLine
    expect(joined.split('\n'), 'result line count').toHaveLength(
      importExp.split('\n').length,
    )
    return joined.replaceAll(';', ';\n')
  }

  beforeEach(() => {
    config.logger.warn.mockClear()
  })

  describe('escaped URLs', async () => {
    await initEsModuleLexer()
    const url = '/node_modules/.vite/deps/dep\'"\\\n\r\t.js'

    for (const source of [
      'import "dep"',
      'import value from "dep"',
      'import(\n  "dep"\n)',
      "export * from 'dep'",
      'export * from "dep"',
      "export * from 'de\\\np'",
    ]) {
      test(`preserves the URL and line count in ${source}`, () => {
        const str = new MagicString(source)
        const [imports] = parseWithEsModuleLexer(source)
        interopNamedImports(str, imports[0], url, 0, 'modA', false, config)
        const code = str.toString()
        const [rewrittenImports] = parseWithEsModuleLexer(code)
        expect(
          rewrittenImports.map((specifier) => specifier.specifier),
        ).toStrictEqual([url])
        // keep the number of lines for sourcemap
        expect(code.split('\n')).toHaveLength(source.split('\n').length)
      })
    }
  })

  test('import specifier', () => {
    expect(
      runTransformCjsImport(
        'import { useState, Component, "👋" as fake } from "react"',
        false,
      ),
    ).toMatchInlineSnapshot(`
      "const useState = __vite__cjsImport0_react["useState"];
       const Component = __vite__cjsImport0_react["Component"];
       const fake = __vite__cjsImport0_react["👋"];
       import __vite__cjsImport0_react from "./node_modules/.vite/deps/react.js""
    `)
    expect(
      runTransformCjsImport(
        'import { useState, Component, "👋" as fake } from "react"',
        true,
      ),
    ).toMatchInlineSnapshot(`
      "const useState = __vite__cjsImport0_react["useState"];
       const Component = __vite__cjsImport0_react["Component"];
       const fake = __vite__cjsImport0_react["👋"];
       import __vite__cjsImport0_react from "./node_modules/.vite/deps/react.js""
    `)
  })

  test('import specifier with escaped characters', () => {
    expect(
      runTransformCjsImport(
        `import { "quo\\"te" as quoted, 'new\\nline' as newline } from "react"`,
        false,
      ),
    ).toMatchInlineSnapshot(`
      "const quoted = __vite__cjsImport0_react["quo\\"te"];
       const newline = __vite__cjsImport0_react["new\\nline"];
       import __vite__cjsImport0_react from "./node_modules/.vite/deps/react.js""
    `)
  })

  test('import default specifier', () => {
    expect(runTransformCjsImport('import React from "react"', false))
      .toMatchInlineSnapshot(`
      "const React = !__vite__cjsImport0_react.__esModule ? __vite__cjsImport0_react : __vite__cjsImport0_react.default;
       import __vite__cjsImport0_react from "./node_modules/.vite/deps/react.js""
    `)
    expect(runTransformCjsImport('import React from "react"', true))
      .toMatchInlineSnapshot(`
        "const React = __vite__cjsImport0_react;
         import __vite__cjsImport0_react from "./node_modules/.vite/deps/react.js""
      `)

    expect(
      runTransformCjsImport('import { default as React } from "react"', false),
    ).toMatchInlineSnapshot(`
      "const React = !__vite__cjsImport0_react.__esModule ? __vite__cjsImport0_react : __vite__cjsImport0_react.default;
       import __vite__cjsImport0_react from "./node_modules/.vite/deps/react.js""
    `)
  })

  test('import all specifier', () => {
    expect(runTransformCjsImport('import * as react from "react"', false))
      .toMatchInlineSnapshot(`
      "const react = ((m, n) => n || !m?.__esModule ? {	...typeof m === "object" && !Array.isArray(m) || typeof m === "function" ? m : {},	default: m} : m)(__vite__cjsImport0_react, 0);
       import __vite__cjsImport0_react from "./node_modules/.vite/deps/react.js""
    `)
    expect(runTransformCjsImport('import * as react from "react"', true))
      .toMatchInlineSnapshot(`
        "const react = ((m, n) => n || !m?.__esModule ? {	...typeof m === "object" && !Array.isArray(m) || typeof m === "function" ? m : {},	default: m} : m)(__vite__cjsImport0_react, 1);
         import __vite__cjsImport0_react from "./node_modules/.vite/deps/react.js""
      `)
  })

  test('export all specifier', () => {
    expect(
      runTransformCjsImport('export * from "react"', false),
    ).toMatchInlineSnapshot(`undefined`)
    expect(
      runTransformCjsImport('export * from "react"', true),
    ).toMatchInlineSnapshot(`undefined`)

    expect(config.logger.warn).toBeCalledWith(
      expect.stringContaining(`export * from "react"\` in modA`),
    )

    expect(
      runTransformCjsImport('export * as react from "react"', false),
    ).toMatchInlineSnapshot(`undefined`)

    expect(config.logger.warn).toBeCalledTimes(2)
  })

  test('export name specifier', () => {
    expect(
      runTransformCjsImport(
        'export { useState, Component, "👋" } from "react"',
        false,
      ),
    ).toMatchInlineSnapshot(`
      "const __vite__cjsExportI_useState = __vite__cjsImport0_react["useState"];
       const __vite__cjsExportI_Component = __vite__cjsImport0_react["Component"];
       const __vite__cjsExportL_1d0452e3 = __vite__cjsImport0_react["👋"];
       export { __vite__cjsExportI_useState as useState, __vite__cjsExportI_Component as Component, __vite__cjsExportL_1d0452e3 as "👋" };
       import __vite__cjsImport0_react from "./node_modules/.vite/deps/react.js""
    `)
    expect(
      runTransformCjsImport(
        'export { useState, Component, "👋" } from "react"',
        true,
      ),
    ).toMatchInlineSnapshot(`
      "const __vite__cjsExportI_useState = __vite__cjsImport0_react["useState"];
       const __vite__cjsExportI_Component = __vite__cjsImport0_react["Component"];
       const __vite__cjsExportL_1d0452e3 = __vite__cjsImport0_react["👋"];
       export { __vite__cjsExportI_useState as useState, __vite__cjsExportI_Component as Component, __vite__cjsExportL_1d0452e3 as "👋" };
       import __vite__cjsImport0_react from "./node_modules/.vite/deps/react.js""
    `)

    expect(
      runTransformCjsImport(
        'export { useState as useStateAlias, Component as ComponentAlias, "👋" as "👍" } from "react"',
        false,
      ),
    ).toMatchInlineSnapshot(`
      "const __vite__cjsExportI_useStateAlias = __vite__cjsImport0_react["useState"];
       const __vite__cjsExportI_ComponentAlias = __vite__cjsImport0_react["Component"];
       const __vite__cjsExportL_5d57d39e = __vite__cjsImport0_react["👋"];
       export { __vite__cjsExportI_useStateAlias as useStateAlias, __vite__cjsExportI_ComponentAlias as ComponentAlias, __vite__cjsExportL_5d57d39e as "👍" };
       import __vite__cjsImport0_react from "./node_modules/.vite/deps/react.js""
    `)
  })

  test('export default specifier', () => {
    expect(runTransformCjsImport('export { default } from "react"', false))
      .toMatchInlineSnapshot(`
      "const __vite__cjsExportDefault_0 = !__vite__cjsImport0_react.__esModule ? __vite__cjsImport0_react : __vite__cjsImport0_react.default;
       export default __vite__cjsExportDefault_0;
       import __vite__cjsImport0_react from "./node_modules/.vite/deps/react.js""
    `)
    expect(runTransformCjsImport('export { default } from "react"', true))
      .toMatchInlineSnapshot(`
        "const __vite__cjsExportDefault_0 = __vite__cjsImport0_react;
         export default __vite__cjsExportDefault_0;
         import __vite__cjsImport0_react from "./node_modules/.vite/deps/react.js""
      `)

    expect(
      runTransformCjsImport('export { default as React} from "react"', false),
    ).toMatchInlineSnapshot(`
      "const __vite__cjsExportI_React = !__vite__cjsImport0_react.__esModule ? __vite__cjsImport0_react : __vite__cjsImport0_react.default;
       export { __vite__cjsExportI_React as React };
       import __vite__cjsImport0_react from "./node_modules/.vite/deps/react.js""
    `)

    expect(
      runTransformCjsImport(
        'export { Component as default } from "react"',
        false,
      ),
    ).toMatchInlineSnapshot(`
      "const __vite__cjsExportDefault_0 = __vite__cjsImport0_react["Component"];
       export default __vite__cjsExportDefault_0;
       import __vite__cjsImport0_react from "./node_modules/.vite/deps/react.js""
    `)
  })

  test('rewrites CJS named import references for live bindings', () => {
    const source = [
      'import { count, inc } from "counter"',
      'export function run() {',
      '  inc()',
      '  const fn = (count) => count',
      '  return { count, shadowed: fn(42) }',
      '}',
    ].join('\n')
    const str = new MagicString(source)
    const [imports] = parseWithEsModuleLexer(source)
    const cjsIdToImportMap = new Map<string, string>()
    interopNamedImports(
      str,
      imports[0],
      '/@id/counter',
      0,
      'entry.js',
      false,
      config,
      cjsIdToImportMap,
    )
    rewriteIdentifierReferences(source, str, parseAst(source), cjsIdToImportMap)
    const output = str.toString()
    expect(output).not.toContain('const count =')
    expect(output).not.toContain('const inc =')
    expect(output).toContain('(0,__vite__cjsImport0_counter["inc"])()')
    expect(output).toContain('count: __vite__cjsImport0_counter["count"]')
    expect(output).toContain('const fn = (count) => count')
  })

  test('live-binding updates from optimized CJS dep with delayed initialization', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vite-14353-'))
    try {
      const pkgDir = path.join(tmpDir, 'node_modules', 'cjs-live-dep')
      fs.mkdirSync(pkgDir, { recursive: true })
      fs.writeFileSync(
        path.join(pkgDir, 'package.json'),
        JSON.stringify({ name: 'cjs-live-dep', main: 'index.js' }),
      )
      fs.writeFileSync(
        path.join(pkgDir, 'index.js'),
        [
          'let value = null;',
          'exports.init = function() { value = "initialized"; };',
          'Object.defineProperty(exports, "value", {',
          '  enumerable: true,',
          '  get: function() { return value; }',
          '});',
        ].join('\n'),
      )
      fs.writeFileSync(
        path.join(tmpDir, 'entry.js'),
        [
          'import { value, init } from "cjs-live-dep";',
          'export function getBeforeAndAfter() {',
          '  const before = value;',
          '  init();',
          '  return [before, value];',
          '}',
        ].join('\n'),
      )

      const server = await createServer({
        root: tmpDir,
        logLevel: 'silent',
        server: { middlewareMode: true },
        optimizeDeps: { include: ['cjs-live-dep'] },
      })
      try {
        const res = await server.transformRequest('/entry.js')
        expect(res?.code).toBeDefined()
        expect(res!.code).not.toContain('const value =')
        expect(res!.code).toContain('__vite__cjsImport0_cjsLiveDep["value"]')
        expect(res!.code).toContain(
          '(0,__vite__cjsImport0_cjsLiveDep["init"])()',
        )
      } finally {
        await server.close()
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
