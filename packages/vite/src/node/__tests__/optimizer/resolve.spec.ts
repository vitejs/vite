import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, test } from 'vitest'
import { expandGlobIds } from '../../optimizer/resolve'

const fixtureRoot = path.join(import.meta.dirname, '../fixtures/glob-exports')

function makeConfig(root: string): any {
  return {
    root,
    resolve: { preserveSymlinks: false },
    packageCache: new Map(),
  }
}

describe('expandGlobIds', () => {
  test('skips null-valued exports (private subpath patterns)', () => {
    const result = expandGlobIds('my-pkg/*', makeConfig(fixtureRoot))

    expect(result).toContain('my-pkg')
    expect(result).toContain('my-pkg/utils')
    expect(result).toContain('my-pkg/public')
    expect(result).not.toContain('my-pkg/private')
    expect(result).not.toContain('my-pkg/also-private')
  })

  test('continues past null or empty conditional export branches', () => {
    const tempRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), 'vite-glob-exports-'),
    )
    try {
      const pkgDir = path.join(tempRoot, 'node_modules', 'cond-pkg')
      const distDir = path.join(pkgDir, 'dist')
      fs.mkdirSync(distDir, { recursive: true })
      fs.writeFileSync(path.join(distDir, 'index.js'), '')
      fs.writeFileSync(path.join(distDir, 'utils.js'), '')
      fs.writeFileSync(path.join(distDir, 'helpers.js'), '')
      fs.writeFileSync(
        path.join(pkgDir, 'package.json'),
        JSON.stringify({
          name: 'cond-pkg',
          exports: {
            '.': './dist/index.js',
            './*': {
              browser: null,
              types: {},
              default: './dist/*.js',
            },
          },
        }),
      )

      const result = expandGlobIds('cond-pkg/*', makeConfig(tempRoot))

      expect(result).toContain('cond-pkg')
      expect(result).toContain('cond-pkg/utils')
      expect(result).toContain('cond-pkg/helpers')
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true })
    }
  })
})
