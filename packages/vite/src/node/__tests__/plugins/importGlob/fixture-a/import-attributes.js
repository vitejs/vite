import.meta.glob('./modules/a.ts', {
  eager: true,
  with: { type: 'text', 'custom-key': 'a"b\\c\n' },
})

Object.values(
  import.meta.glob('./modules/a.ts', {
    import: 'default',
    query: '?custom',
    with: { type: 'text', 'custom-key': 'a"b\\c\n' },
  }),
)

Object.keys(
  import.meta.glob('./modules/a.ts', {
    eager: true,
    with: { type: 'text', 'custom-key': 'a"b\\c\n' },
  }),
)

import.meta.glob('./modules/a.ts', { with: {} })
