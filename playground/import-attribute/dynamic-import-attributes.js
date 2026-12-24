import * as first from './variant.js' with {
  kind: 'requested',
  lang: 'a&b?#=% 日本語',
}

export async function load() {
  let evaluations = 0
  const same = await import(
    `./var\u0069ant.js` /* specifier */,
    /* options */ { with: { lang: 'a&b?#=% 日本語', kind: 'requested' } }
  )
  const second = await import('./variant.js', {
    with: { kind: 'second', lang: 'a&b?#=% 日本語' },
  })
  const plain = await import('./variant.js')
  // oxfmt-ignore
  const trailing = await import('./variant.js', /* trailing comma */)
  const options = { with: {} }
  const runtime = await import('./variant.js', options)
  const ignored = await import('data:text/javascript,export default 42', {
    with: {},
    /* @vite-ignore */
    extra: ++evaluations,
  })
  const data = await import('./local-json.data', { with: { type: 'json' } })

  return {
    sameModule: same === first,
    distinctVariant: second !== first && second !== plain,
    plain: plain.message,
    trailingSameModule: trailing === plain,
    runtimeSameModule: runtime === plain,
    ignored: ignored.default,
    evaluations,
    data: data.default,
  }
}
