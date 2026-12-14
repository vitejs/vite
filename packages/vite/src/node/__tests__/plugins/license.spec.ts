import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { OutputAsset, RollupOutput } from 'rollup'
import { expect, test } from 'vitest'
import { build } from '../../build'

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

test('handles non-string license fields in package.json', async () => {
  const tmpDir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'vite-license-test-')),
  )
  try {
    fs.writeFileSync(
      path.join(tmpDir, 'index.js'),
      "import a from 'pkg-obj';\nimport b from 'pkg-num';\nconsole.log(a(), b());\n",
    )
    fs.mkdirSync(path.join(tmpDir, 'node_modules/pkg-obj'), {
      recursive: true,
    })
    fs.writeFileSync(
      path.join(tmpDir, 'node_modules/pkg-obj/package.json'),
      JSON.stringify({
        name: 'pkg-obj',
        version: '1.0.0',
        main: 'index.js',
        license: { type: ' MIT ', url: 'https://example.com' },
      }),
    )
    fs.writeFileSync(
      path.join(tmpDir, 'node_modules/pkg-obj/index.js'),
      'export default () => Math.random();\n',
    )
    fs.mkdirSync(path.join(tmpDir, 'node_modules/pkg-num'), {
      recursive: true,
    })
    fs.writeFileSync(
      path.join(tmpDir, 'node_modules/pkg-num/package.json'),
      JSON.stringify({
        name: 'pkg-num',
        version: '1.0.0',
        main: 'index.js',
        license: 123,
      }),
    )
    fs.writeFileSync(
      path.join(tmpDir, 'node_modules/pkg-num/index.js'),
      'export default () => Math.random();\n',
    )

    const result = (await build({
      root: tmpDir,
      configFile: false,
      logLevel: 'silent',
      build: {
        write: false,
        rolldownOptions: {
          input: path.join(tmpDir, 'index.js'),
        },
        license: {
          fileName: '.vite/license.json',
        },
      },
    })) as RollupOutput

    const licenseAsset = result.output.find(
      (asset) => asset.fileName === '.vite/license.json',
    ) as OutputAsset | undefined
    expect(licenseAsset).toBeDefined()
    expect(JSON.parse(licenseAsset!.source as string)).toStrictEqual([
      { name: 'pkg-num', version: '1.0.0' },
      { name: 'pkg-obj', version: '1.0.0', identifier: 'MIT' },
    ])
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
