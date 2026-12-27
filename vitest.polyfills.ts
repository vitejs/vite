// Vitest 5.1+ uses `Map.groupBy` to print failed tests. Node 20 does not have it,
// so the reporter crashes and the failure details are lost.
// TODO: remove this when we don't support Node 20 anymore
// eslint-disable-next-line n/no-unsupported-features/es-builtins
Map.groupBy ??= <K, T>(
  items: Iterable<T>,
  keySelector: (item: T, index: number) => K,
): Map<K, T[]> => {
  const groups = new Map<K, T[]>()
  let index = 0
  for (const item of items) {
    const key = keySelector(item, index++)
    const group = groups.get(key)
    if (group) {
      group.push(item)
    } else {
      groups.set(key, [item])
    }
  }
  return groups
}
