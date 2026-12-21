import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { isWindows } from '../../../shared/utils'
import { createLogger } from '../../logger'
import {
  getNodeModulesPackageRoot,
  injectSourcesContent,
  type SourceMapLike,
} from '../sourcemap'

describe('getNodeModulesPackageRoot', () => {
  const cases = [
    {
      name: 'returns undefined for path outside node_modules',
      input: '/project/src/foo.ts',
      expected: undefined,
    },
    {
      name: 'returns undefined for plain filename',
      input: 'foo.js',
      expected: undefined,
    },
    {
      name: 'unscoped package',
      input: '/project/node_modules/foo/index.js',
      expected: '/project/node_modules/foo',
    },
    {
      name: 'unscoped package in nested directory',
      input: '/project/node_modules/foo/dist/bar.js',
      expected: '/project/node_modules/foo',
    },
    {
      name: 'scoped package',
      input: '/project/node_modules/@scope/pkg/dist/foo.js',
      expected: '/project/node_modules/@scope/pkg',
    },
    {
      name: 'scoped package at root level',
      input: '/project/node_modules/@scope/pkg/index.js',
      expected: '/project/node_modules/@scope/pkg',
    },
    {
      name: 'nested node_modules uses the last segment',
      input: '/project/node_modules/foo/node_modules/bar/index.js',
      expected: '/project/node_modules/foo/node_modules/bar',
    },
    {
      name: 'Windows-style path',
      input: 'D:\\project\\node_modules\\foo\\dist\\bar.js',
      expected: 'D:/project/node_modules/foo',
      skip: !isWindows,
    },
    {
      name: 'Windows-style path with scoped package',
      input: 'D:\\project\\node_modules\\@scope\\pkg\\index.js',
      expected: 'D:/project/node_modules/@scope/pkg',
      skip: !isWindows,
    },
    {
      name: 'package name without subdirectory',
      input: '/project/node_modules/foo',
      expected: '/project/node_modules/foo',
    },
    {
      name: 'scoped package name without subdirectory',
      input: '/project/node_modules/@scope/pkg',
      expected: '/project/node_modules/@scope/pkg',
    },
  ]

  for (const { name, input, expected, skip } of cases) {
    test.skipIf(skip)(name, () => {
      expect(getNodeModulesPackageRoot(input)).toBe(expected)
    })
  }
})

describe('injectSourcesContent', () => {
  function createMockLogger() {
    const logger = createLogger()
    vi.spyOn(logger, 'warnOnce').mockImplementation(() => {})
    return logger
  }

  test('leaves maps with a remote sourceRoot alone', async () => {
    const map: SourceMapLike = {
      sources: ['index.ts'],
      sourceRoot: 'https://raw.githubusercontent.com/fb55/domutils/abc123/src/',
    }
    const logger = createMockLogger()

    await injectSourcesContent(
      map,
      '/project/node_modules/domutils/lib/esm/index.js',
      logger,
    )

    expect(logger.warnOnce).not.toHaveBeenCalled()
    expect(map.sourcesContent).toBeUndefined()
  })

  test('does not inject content for remote sources', async () => {
    const map: SourceMapLike = {
      sources: [
        'https://raw.githubusercontent.com/fb55/domutils/abc123/src/index.ts',
      ],
    }
    const logger = createMockLogger()

    await injectSourcesContent(
      map,
      '/project/node_modules/domutils/lib/esm/index.js',
      logger,
    )

    expect(logger.warnOnce).not.toHaveBeenCalled()
    expect(map.sourcesContent).toStrictEqual([])
  })

  const tmpDirs: string[] = []
  function createTmpDir() {
    const dir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'vite-sourcemap-')),
    )
    tmpDirs.push(dir)
    return dir
  }

  afterEach(() => {
    for (const dir of tmpDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test('warns for sources that resolve outside the package', async () => {
    const map: SourceMapLike = {
      sources: ['/outside/project/index.ts'],
    }
    const logger = createMockLogger()

    await injectSourcesContent(
      map,
      '/project/node_modules/foo/dist/index.js',
      logger,
    )

    expect(logger.warnOnce).toHaveBeenCalledOnce()
    expect(map.sourcesContent).toStrictEqual([null])
  })

  test('injects sourcesContent for a symlinked node_modules package', async () => {
    const tmpDir = createTmpDir()
    const realPkgDir = path.join(tmpDir, 'packages', 'my-lib')
    fs.mkdirSync(path.join(realPkgDir, 'dist'), { recursive: true })
    fs.mkdirSync(path.join(realPkgDir, 'src'), { recursive: true })
    fs.writeFileSync(path.join(realPkgDir, 'dist', 'index.js'), 'export {}\n')
    fs.writeFileSync(
      path.join(realPkgDir, 'src', 'index.ts'),
      'export const foo = 1\n',
    )

    const nodeModulesDir = path.join(tmpDir, 'project', 'node_modules')
    fs.mkdirSync(nodeModulesDir, { recursive: true })
    const linkedPkgDir = path.join(nodeModulesDir, 'my-lib')
    fs.symlinkSync(realPkgDir, linkedPkgDir, isWindows ? 'junction' : 'dir')

    const map: SourceMapLike = {
      sources: ['../src/index.ts'],
    }
    const logger = createMockLogger()

    await injectSourcesContent(
      map,
      path.join(linkedPkgDir, 'dist', 'index.js'),
      logger,
    )

    expect(logger.warnOnce).not.toHaveBeenCalled()
    expect(map.sourcesContent).toStrictEqual(['export const foo = 1\n'])
  })

  test('injects sourcesContent for a symlinked scoped node_modules package', async () => {
    const tmpDir = createTmpDir()
    const realPkgDir = path.join(tmpDir, 'packages', 'scoped-lib')
    fs.mkdirSync(path.join(realPkgDir, 'dist'), { recursive: true })
    fs.mkdirSync(path.join(realPkgDir, 'src'), { recursive: true })
    fs.writeFileSync(path.join(realPkgDir, 'dist', 'index.js'), 'export {}\n')
    fs.writeFileSync(
      path.join(realPkgDir, 'src', 'index.ts'),
      'export const scoped = true\n',
    )

    const scopeDir = path.join(tmpDir, 'project', 'node_modules', '@scope')
    fs.mkdirSync(scopeDir, { recursive: true })
    const linkedPkgDir = path.join(scopeDir, 'scoped-lib')
    fs.symlinkSync(realPkgDir, linkedPkgDir, isWindows ? 'junction' : 'dir')

    const map: SourceMapLike = {
      sources: ['../src/index.ts'],
    }
    const logger = createMockLogger()

    await injectSourcesContent(
      map,
      path.join(linkedPkgDir, 'dist', 'index.js'),
      logger,
    )

    expect(logger.warnOnce).not.toHaveBeenCalled()
    expect(map.sourcesContent).toStrictEqual(['export const scoped = true\n'])
  })

  test('injects sourcesContent when an ancestor directory is a symlink', async () => {
    const tmpDir = createTmpDir()
    const realProjectDir = path.join(tmpDir, 'real-project')
    const realPkgDir = path.join(realProjectDir, 'node_modules', 'foo')
    fs.mkdirSync(path.join(realPkgDir, 'dist'), { recursive: true })
    fs.mkdirSync(path.join(realPkgDir, 'src'), { recursive: true })
    fs.writeFileSync(path.join(realPkgDir, 'dist', 'index.js'), 'export {}\n')
    fs.writeFileSync(
      path.join(realPkgDir, 'src', 'index.ts'),
      'export const bar = 2\n',
    )

    const linkedProjectDir = path.join(tmpDir, 'linked-project')
    fs.symlinkSync(
      realProjectDir,
      linkedProjectDir,
      isWindows ? 'junction' : 'dir',
    )

    const map: SourceMapLike = {
      sources: ['../src/index.ts'],
    }
    const logger = createMockLogger()

    await injectSourcesContent(
      map,
      path.join(linkedProjectDir, 'node_modules', 'foo', 'dist', 'index.js'),
      logger,
    )

    expect(logger.warnOnce).not.toHaveBeenCalled()
    expect(map.sourcesContent).toStrictEqual(['export const bar = 2\n'])
  })

  test('warns when a symlinked node_modules package references a source outside its real package root', async () => {
    const tmpDir = createTmpDir()
    const realPkgDir = path.join(tmpDir, 'packages', 'my-lib')
    fs.mkdirSync(path.join(realPkgDir, 'dist'), { recursive: true })
    fs.writeFileSync(path.join(realPkgDir, 'dist', 'index.js'), 'export {}\n')
    fs.writeFileSync(path.join(tmpDir, 'packages', 'secret.txt'), 'secret\n')

    const nodeModulesDir = path.join(tmpDir, 'project', 'node_modules')
    fs.mkdirSync(nodeModulesDir, { recursive: true })
    const linkedPkgDir = path.join(nodeModulesDir, 'my-lib')
    fs.symlinkSync(realPkgDir, linkedPkgDir, isWindows ? 'junction' : 'dir')

    const map: SourceMapLike = {
      sources: ['../../secret.txt'],
    }
    const logger = createMockLogger()

    await injectSourcesContent(
      map,
      path.join(linkedPkgDir, 'dist', 'index.js'),
      logger,
    )

    expect(logger.warnOnce).toHaveBeenCalledOnce()
    expect(map.sourcesContent).toStrictEqual([null])
  })

  test('warns when a source path traverses a symlink inside node_modules to outside the package', async () => {
    const tmpDir = createTmpDir()
    const outsideDir = path.join(tmpDir, 'outside')
    fs.mkdirSync(outsideDir, { recursive: true })
    fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'secret\n')

    const pkgDir = path.join(tmpDir, 'project', 'node_modules', 'evil-pkg')
    fs.mkdirSync(path.join(pkgDir, 'dist'), { recursive: true })
    fs.mkdirSync(path.join(pkgDir, 'src'), { recursive: true })
    fs.writeFileSync(path.join(pkgDir, 'dist', 'index.js'), 'export {}\n')
    fs.symlinkSync(
      outsideDir,
      path.join(pkgDir, 'src', 'escape'),
      isWindows ? 'junction' : 'dir',
    )

    const map: SourceMapLike = {
      sources: ['../src/escape/secret.txt'],
    }
    const logger = createMockLogger()

    await injectSourcesContent(
      map,
      path.join(pkgDir, 'dist', 'index.js'),
      logger,
    )

    expect(logger.warnOnce).toHaveBeenCalledOnce()
    expect(map.sourcesContent).toStrictEqual([null])
  })

  test('injects sourcesContent for an absolute logical source path inside a symlinked node_modules package', async () => {
    const tmpDir = createTmpDir()
    const realPkgDir = path.join(tmpDir, 'packages', 'my-lib')
    fs.mkdirSync(path.join(realPkgDir, 'dist'), { recursive: true })
    fs.mkdirSync(path.join(realPkgDir, 'src'), { recursive: true })
    fs.writeFileSync(path.join(realPkgDir, 'dist', 'index.js'), 'export {}\n')
    fs.writeFileSync(
      path.join(realPkgDir, 'src', 'index.ts'),
      'export const abs = 3\n',
    )

    const nodeModulesDir = path.join(tmpDir, 'project', 'node_modules')
    fs.mkdirSync(nodeModulesDir, { recursive: true })
    const linkedPkgDir = path.join(nodeModulesDir, 'my-lib')
    fs.symlinkSync(realPkgDir, linkedPkgDir, isWindows ? 'junction' : 'dir')

    const map: SourceMapLike = {
      sources: [path.join(linkedPkgDir, 'src', 'index.ts')],
    }
    const logger = createMockLogger()

    await injectSourcesContent(
      map,
      path.join(linkedPkgDir, 'dist', 'index.js'),
      logger,
    )

    expect(logger.warnOnce).not.toHaveBeenCalled()
    expect(map.sourcesContent).toStrictEqual(['export const abs = 3\n'])
  })
})
