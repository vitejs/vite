import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { OutputAsset, RollupOutput } from 'rollup'
import { expect, test } from 'vitest'
import { build } from '../../build'
import type { PluginOption } from '../../plugin'
import type { LicenseEntry } from '../../plugins/license'

function createTempProject(
  files: Record<string, string | Uint8Array>,
  packages: Record<
    string,
    {
      version?: string
      license?: string
      licenseText?: string
      files: Record<string, string | Uint8Array>
    }
  >,
): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vite-license-'))
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(root, relPath)
    fs.mkdirSync(path.dirname(absPath), { recursive: true })
    fs.writeFileSync(absPath, content)
  }
  for (const [pkgName, pkg] of Object.entries(packages)) {
    const pkgDir = path.join(root, 'node_modules', pkgName)
    fs.mkdirSync(pkgDir, { recursive: true })
    fs.writeFileSync(
      path.join(pkgDir, 'package.json'),
      JSON.stringify({
        name: pkgName,
        version: pkg.version ?? '1.0.0',
        ...(pkg.license ? { license: pkg.license } : {}),
      }),
    )
    if (pkg.licenseText) {
      fs.writeFileSync(path.join(pkgDir, 'LICENSE'), pkg.licenseText)
    }
    for (const [relPath, content] of Object.entries(pkg.files)) {
      const absPath = path.join(pkgDir, relPath)
      fs.mkdirSync(path.dirname(absPath), { recursive: true })
      fs.writeFileSync(absPath, content)
    }
  }
  return root
}

async function buildLicenseJson(
  root: string,
  plugins?: PluginOption[],
): Promise<LicenseEntry[]> {
  const result = (await build({
    root,
    logLevel: 'silent',
    plugins,
    build: {
      write: false,
      license: {
        fileName: '.vite/license.json',
      },
    },
  })) as RollupOutput
  const licenseAsset = result.output.find(
    (asset) => asset.fileName === '.vite/license.json',
  ) as OutputAsset | undefined
  expect(licenseAsset).toBeDefined()
  return JSON.parse(String(licenseAsset!.source)) as LicenseEntry[]
}

test('markdown', async () => {
  const result = (await build({
    root: fileURLToPath(new URL('./fixtures/license', import.meta.url)),
    logLevel: 'silent',
    build: {
      write: false,
      license: true,
    },
  })) as RollupOutput
  const licenseAsset = result.output.find(
    (asset) => asset.fileName === '.vite/license.md',
  ) as OutputAsset | undefined
  expect(licenseAsset).toBeDefined()
  expect(licenseAsset?.source).toMatchSnapshot()
})

test('json', async () => {
  const result = (await build({
    root: fileURLToPath(new URL('./fixtures/license', import.meta.url)),
    logLevel: 'silent',
    build: {
      write: false,
      license: {
        fileName: '.vite/license.json',
      },
    },
  })) as RollupOutput
  const licenseAsset = result.output.find(
    (asset) => asset.fileName === '.vite/license.json',
  ) as OutputAsset | undefined
  expect(licenseAsset).toBeDefined()
  expect(licenseAsset?.source).toMatchSnapshot()
})

test('css @import, url assets, pure css entries, and watched plugin dependencies', async () => {
  const root = createTempProject(
    {
      'index.html': '<script type="module" src="./main.js"></script>',
      'pure.css': '@import "pure-css-dep/index.css";',
      'app.css':
        '@import "css-dep/style.css";\n.local { background: url("css-emitted-asset-dep/big.woff2"); }',
      'main.js':
        'import "./app.css";\nimport("./pure.css");\nimport { used } from "virtual:plugin-watched";\nimport { unused } from "unused-js-dep";\nif (false) console.log(unused);\nconsole.log(used(), "__PLUG__");',
    },
    {
      'css-dep': {
        version: '1.0.0',
        license: 'MIT',
        files: {
          'style.css':
            '@import "css-transitive-dep/tokens.css";\n.a { background: url("css-asset-dep/font.woff2"); color: red; }',
        },
      },
      'css-transitive-dep': {
        version: '1.1.0',
        license: 'ISC',
        files: {
          'tokens.css': ':root { --x: 1; }',
        },
      },
      'css-asset-dep': {
        version: '1.2.0',
        license: 'BSD-2-Clause',
        files: {
          'font.woff2': 'small-inlined-font',
        },
      },
      'css-emitted-asset-dep': {
        version: '1.3.0',
        license: 'MPL-2.0',
        files: {
          'big.woff2': new Uint8Array(6000).fill(65),
        },
      },
      'pure-css-dep': {
        version: '2.0.0',
        license: 'Apache-2.0',
        licenseText: 'Apache License Text',
        files: {
          'index.css': '.b { color: blue; }',
        },
      },
      'plugin-dep': {
        version: '3.0.0',
        license: 'BSD-3-Clause',
        files: {
          'tokens.json': '{"ok":true}',
        },
      },
      'virtual-watched-dep': {
        version: '4.0.0',
        license: '0BSD',
        files: {
          'extra.txt': 'watched-from-virtual',
        },
      },
      'unused-js-dep': {
        version: '5.0.0',
        license: 'MIT',
        files: {
          'index.js': 'export function unused() { return Math.random(); }',
        },
      },
    },
  )

  try {
    const entries = await buildLicenseJson(root, [
      {
        name: 'test-watched-plugin',
        resolveId(id) {
          if (id === 'virtual:plugin-watched') return '\0' + id
        },
        load(id) {
          if (id === '\0virtual:plugin-watched') {
            this.addWatchFile(
              path.join(root, 'node_modules/virtual-watched-dep/extra.txt'),
            )
            return 'export function used() { return Math.random(); }'
          }
        },
        transform(code, id) {
          if (id.endsWith('/main.js')) {
            this.addWatchFile(
              path.join(root, 'node_modules/plugin-dep/tokens.json'),
            )
            return code.replace('__PLUG__', 'ok')
          }
        },
      },
    ])

    expect(entries).toStrictEqual([
      { name: 'css-asset-dep', version: '1.2.0', identifier: 'BSD-2-Clause' },
      { name: 'css-dep', version: '1.0.0', identifier: 'MIT' },
      {
        name: 'css-emitted-asset-dep',
        version: '1.3.0',
        identifier: 'MPL-2.0',
      },
      { name: 'css-transitive-dep', version: '1.1.0', identifier: 'ISC' },
      { name: 'plugin-dep', version: '3.0.0', identifier: 'BSD-3-Clause' },
      {
        name: 'pure-css-dep',
        version: '2.0.0',
        identifier: 'Apache-2.0',
        text: 'Apache License Text',
      },
      { name: 'virtual-watched-dep', version: '4.0.0', identifier: '0BSD' },
    ])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('emitted assets and workers include live dependencies and exclude dead ones', async () => {
  const root = createTempProject(
    {
      'index.html': '<script type="module" src="./main.js"></script>',
      'worker.css': '@import "worker-css-dep/style.css";',
      'worker.js':
        'import "./worker.css";\nimport { run } from "worker-dep";\nself.postMessage(run());',
      'inline-worker.js':
        'import { inlineRun } from "inline-worker-dep";\nimport { unused } from "dead-worker-export-dep";\nif (false) console.log(unused());\nself.postMessage(inlineRun());',
      'dead-worker.js':
        'import { dead } from "dead-worker-dep";\nself.postMessage(dead());',
      'main.js':
        'import InlineWorker from "./inline-worker.js?worker&inline";\nimport DeadWorker from "./dead-worker.js?worker";\nnew Worker(new URL("./worker.js", import.meta.url), { type: "module" });\nnew InlineWorker();\nif (false) new DeadWorker();',
    },
    {
      'emitted-asset-dep': {
        version: '1.0.0',
        license: 'MIT',
        files: {
          'logo.svg': '<svg></svg>',
        },
      },
      'worker-dep': {
        version: '2.0.0',
        license: 'ISC',
        files: {
          'index.js': 'export function run() { return Math.random(); }',
        },
      },
      'worker-css-dep': {
        version: '2.1.0',
        license: 'MIT',
        files: {
          'style.css': '.w { color: green; }',
        },
      },
      'inline-worker-dep': {
        version: '3.0.0',
        license: 'Apache-2.0',
        files: {
          'index.js': 'export function inlineRun() { return Math.random(); }',
        },
      },
      'dead-worker-export-dep': {
        version: '4.0.0',
        license: 'MIT',
        files: {
          'index.js': 'export function unused() { return Math.random(); }',
        },
      },
      'dead-worker-dep': {
        version: '5.0.0',
        license: 'MIT',
        files: {
          'index.js': 'export function dead() { return Math.random(); }',
        },
      },
    },
  )

  try {
    const entries = await buildLicenseJson(root, [
      {
        name: 'emit-node-modules-asset',
        buildStart() {
          this.emitFile({
            type: 'asset',
            name: 'logo.svg',
            originalFileName: 'node_modules/emitted-asset-dep/logo.svg',
            source: '<svg></svg>',
          })
        },
      },
    ])

    expect(entries).toStrictEqual([
      { name: 'emitted-asset-dep', version: '1.0.0', identifier: 'MIT' },
      { name: 'inline-worker-dep', version: '3.0.0', identifier: 'Apache-2.0' },
      { name: 'worker-css-dep', version: '2.1.0', identifier: 'MIT' },
      { name: 'worker-dep', version: '2.0.0', identifier: 'ISC' },
    ])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('markdown output includes css @import dependencies', async () => {
  const root = createTempProject(
    {
      'index.html': '<link rel="stylesheet" href="./style.css">',
      'style.css': '@import "css-md-dep/index.css";',
    },
    {
      'css-md-dep': {
        version: '1.0.0',
        license: 'MIT',
        licenseText: 'MIT License Body',
        files: {
          'index.css': '.x { display: block; }',
        },
      },
    },
  )

  try {
    const result = (await build({
      root,
      logLevel: 'silent',
      build: {
        write: false,
        license: true,
      },
    })) as RollupOutput
    const licenseAsset = result.output.find(
      (asset) => asset.fileName === '.vite/license.md',
    ) as OutputAsset | undefined
    expect(licenseAsset).toBeDefined()
    expect(licenseAsset?.source).toContain('## css-md-dep - 1.0.0 (MIT)')
    expect(licenseAsset?.source).toContain('MIT License Body')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
