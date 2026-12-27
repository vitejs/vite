import type { RenderedChunk } from 'rolldown'
import { arraify, isCSSRequest } from '../utils'

export function needsSafariImportFix(
  target: string | string[] | false,
): boolean {
  // The baseline is already expanded. ES2023 still targets Safari 16.4,
  // while ES2024 requires Safari 17.4 (see esMap in css.ts).
  return (
    !!target &&
    arraify(target).some((value) => {
      const match = /^(safari|ios|es)(\d+)(?:\.\d+)*$/i.exec(value)
      return (
        !!match &&
        Number(match[2]) < (match[1].toLowerCase() === 'es' ? 2024 : 17)
      )
    })
  )
}

// WebKit < 17 can cache a branch as ready while the dependencies of a
// previously visited chunk are still loading (https://webkit.org/b/258540).
// For r1 -> [b, a], r2 -> a, a -> b, b -> c, the second visit to b can
// leave a cached before c arrives. A concurrent import of r2 then skips c.
// Make entries wait for those descendants directly, without serializing
// import() calls that may depend on each other via top-level await.
export function getSafariImports(
  chunks: Record<string, RenderedChunk>,
): Map<string, Map<string, string>> {
  // For each dynamic entry, map each additional import to the chunk
  // that originally imported it. URL hooks need that original host.
  const imports = new Map<string, Map<string, string>>()
  const entries = new Set<string>()
  for (const chunk of Object.values(chunks)) {
    // A manual chunk may be a dynamic import target without being a facade.
    for (const file of chunk.dynamicImports) {
      if (Object.hasOwn(chunks, file)) entries.add(file)
    }
  }
  if (entries.size < 2) return imports

  // Keep only one entry's graph at a time. Many lazy routes can share
  // the same large subtree without any of them containing a diamond.
  const seen = new Set<string>()
  const shared = new Set<string>()
  const repeated = new Set<string>()
  const cyclic = new Set<string>()
  for (const entry of entries) {
    const graph = new Set([entry])
    for (const file of graph) {
      if (seen.has(file)) shared.add(file)
      seen.add(file)
      for (const dep of chunks[file].imports) {
        if (!Object.hasOwn(chunks, dep)) continue
        if (graph.has(dep)) repeated.add(dep)
        if (dep === entry) cyclic.add(entry)
        graph.add(dep)
      }
    }
  }

  // A second visit waits for the chunk itself, but not its descendants.
  // Include the whole subtree since a new edge can itself create a second
  // path to a deeper dependency.
  const descendants = new Set<string>()
  for (const file of repeated) {
    if (!shared.has(file)) continue
    for (const dep of chunks[file].imports) {
      if (shared.has(dep)) descendants.add(dep)
    }
  }
  // Set iteration also visits children added during the walk.
  for (const file of descendants) {
    for (const dep of chunks[file].imports) {
      if (shared.has(dep)) descendants.add(dep)
    }
  }
  if (!descendants.size) return imports

  // Several lazy routes can import just the same shared chunk. Put the
  // extra imports there once if each route must wait for that chunk. A
  // shared entry could itself be cached, and a repeated dependency could
  // be part of a cycle. In either case keep the imports on the routes.
  const roots = new Set(entries)
  const firstRoute = new Map<string, string>()
  for (const entry of entries) {
    const deps = chunks[entry].imports
    if (shared.has(entry) || deps.length !== 1) continue
    const dep = deps[0]
    if (!shared.has(dep) || repeated.has(dep)) continue
    const first = firstRoute.get(dep)
    if (first === undefined) {
      firstRoute.set(dep, entry)
    } else {
      roots.delete(first)
      roots.delete(entry)
      roots.add(dep)
    }
  }

  for (const entry of roots) {
    // Shortcuts through an entry cycle can reorder side effects when
    // evaluation starts from a different member of that cycle.
    if (cyclic.has(entry)) continue
    const graph = new Set([entry])
    const direct = new Set(chunks[entry].imports)
    const extra = new Map<string, string>()
    for (const importer of graph) {
      for (const file of chunks[importer].imports) {
        if (graph.has(file) || !Object.hasOwn(chunks, file)) continue
        graph.add(file)
        if (importer === entry || !descendants.has(file)) continue
        // In the example r1 already waits for b to instantiate c. This
        // shortcut is unsafe if another route can cache the entry itself.
        if (!shared.has(entry) && direct.has(importer)) continue
        const chunk = chunks[file]
        if (!chunk.exports.length && chunk.moduleIds.every(isCSSRequest))
          continue
        extra.set(file, importer)
      }
    }
    if (extra.size) imports.set(entry, extra)
  }
  return imports
}
