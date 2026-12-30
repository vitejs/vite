import { value as plain } from './variant.js'
import { value as attributed } from './variant.js' with {
  kind: 'requested',
  lang: 'a&b?#=% 日本語',
}

export { plain, attributed }
export { value as reexported } from './variant.js' with {
  lang: 'a&b?#=% 日本語',
  kind: 'requested',
}
export * as namespace from './variant.js?plugin=a%26b?value' with {
  kind: 'requested',
  lang: 'a&b?#=% 日本語',
}
export { default as virtual } from 'virtual:attribute-variant' with {
  kind: 'virtual',
  lang: 'a&b?#=% 日本語',
}
