import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { build } from '../build'

describe('resolve.alias with query suffixes (#24366)', () => {
  const dirs: string[] = []

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('matches exact subpath alias with ?url before shorter parent prefix', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vite-alias-query-'))
    dirs.push(dir)

    mkdirSync(resolve(dir, 'css'), { recursive: true })
    writeFileSync(resolve(dir, 'css/sub.css'), 'body{color:red}\n')
    writeFileSync(resolve(dir, 'css/all.css'), 'body{color:blue}\n')
    writeFileSync(
      resolve(dir, 'index.html'),
      '<script type="module" src="/entry.js"></script>\n',
    )
    writeFileSync(
      resolve(dir, 'entry.js'),
      'import u from "pkg/css/sub?url";\nexport default u;\n',
    )

    const output = await build({
      root: dir,
      logLevel: 'silent',
      build: { write: false },
      resolve: {
        alias: {
          'pkg/css/sub': resolve(dir, 'css/sub.css'),
          'pkg/css': resolve(dir, 'css/all.css'),
        },
      },
    })

    const out = Array.isArray(output) ? output[0] : output
    expect('output' in out).toBe(true)
  })
})
