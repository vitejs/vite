import path from 'node:path'
import picomatch from 'picomatch'
import type { FSWatcher, WatchOptions } from '#dep-types/chokidar'

const externalPnpWatches = new WeakMap<
  FSWatcher,
  (file: string, isVirtual: boolean) => boolean
>()

export function createExternalPnpWatch(
  initialPaths: string[],
  { cwd, depth = Infinity, disableGlobbing }: WatchOptions,
): {
  ignored: (file: string) => boolean
  attach: (watcher: FSWatcher) => void
} {
  const absolute = (file: string) => path.resolve(cwd ?? '', file)
  const explicitPaths = new Set<string>()
  const explicitGlobs = new Map<string, (file: string) => boolean>()
  const scopedDirectories = new Set<string>()
  const files = new Set<string>()

  function trackPath(file: string) {
    const resolved = absolute(file)
    explicitPaths.add(resolved)
    if (!disableGlobbing) {
      const pattern = resolved.split(path.sep).join('/')
      if (picomatch.scan(pattern).isGlob) {
        explicitGlobs.set(resolved, picomatch(pattern, { dot: true }))
      }
    }
  }

  for (const file of initialPaths) trackPath(file)

  function hasDirectoryWatch(directory: string) {
    for (let level = 0; level <= depth; level++) {
      if (explicitPaths.has(directory)) return true
      const parent = path.dirname(directory)
      if (parent === directory) break
      directory = parent
    }
    return false
  }

  function ignored(file: string): boolean {
    if (!scopedDirectories.size) return false
    const resolved = absolute(file)
    const directory = path.dirname(resolved)
    if (
      !scopedDirectories.has(directory) ||
      scopedDirectories.has(resolved) ||
      files.has(resolved) ||
      explicitPaths.has(resolved) ||
      hasDirectoryWatch(directory)
    ) {
      return false
    }
    const globPath = resolved.split(path.sep).join('/')
    for (const matches of explicitGlobs.values()) {
      if (matches(globPath)) return false
    }
    return true
  }

  function attach(watcher: FSWatcher) {
    const add = watcher.add.bind(watcher)
    const unwatch = watcher.unwatch.bind(watcher)

    watcher.add = (...args) => {
      // Only public add(paths) calls express a new explicit scope.
      if (args.length === 1) {
        const [paths] = args
        for (const file of typeof paths === 'string' ? [paths] : paths) {
          trackPath(file)
        }
      }
      return add(...args)
    }
    watcher.unwatch = (paths) => {
      for (const file of typeof paths === 'string' ? [paths] : paths) {
        const resolved = absolute(file)
        explicitPaths.delete(resolved)
        explicitGlobs.delete(resolved)
      }
      return unwatch(paths)
    }

    externalPnpWatches.set(watcher, (file, isVirtual) => {
      if (files.has(file)) return true
      if (!isVirtual) return false
      files.add(file)

      const directory = path.dirname(file)
      if (scopedDirectories.has(directory) || hasDirectoryWatch(directory)) {
        add(file)
      } else {
        // A direct file watch closes on unlink on some platforms. Keep its
        // immediate parent watched and admit only requested names there.
        scopedDirectories.add(directory)
        add(directory)
      }
      return true
    })
  }

  return { ignored, attach }
}

export function watchExternalPnpFile(
  watcher: FSWatcher,
  file: string,
  isVirtual: boolean,
): boolean {
  return externalPnpWatches.get(watcher)?.(file, isVirtual) ?? false
}
