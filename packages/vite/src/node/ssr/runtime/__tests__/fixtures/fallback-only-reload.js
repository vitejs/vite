globalThis.__fallbackOnlyReloadRuns =
  (globalThis.__fallbackOnlyReloadRuns ?? 0) + 1

export const loadDep = () => import('./fallback-only-reload-dep.js')
