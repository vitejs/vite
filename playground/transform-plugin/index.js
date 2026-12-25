import barJson from 'virtual:/bar.json'
import 'virtual:/style.custom'
import customJson from 'virtual:/data.custom'
import customText from 'virtual:/text.custom'
import customTs from 'virtual:/value.custom'
import renderJsx from './doc.md'
import fooJson from './foo.json'

// 'TRANSFORM_COUNT' is injected by the transform plugin
document.getElementById('transform-count').innerHTML = TRANSFORM_COUNT

document.getElementById('module-type-json-pre').innerHTML =
  fooJson.moduleTypePre
document.getElementById('module-type-json-post').innerHTML =
  fooJson.moduleTypePost

document.getElementById('module-type-json-virtual-pre').innerHTML =
  barJson.moduleTypePre
document.getElementById('module-type-json-virtual-post').innerHTML =
  barJson.moduleTypePost

document.getElementById('module-type-jsx').textContent = renderJsx()
document.getElementById('module-type-ts').textContent = String(customTs(41))
document.getElementById('module-type-json-custom').textContent =
  customJson.greeting
document.getElementById('module-type-text').textContent = customText
document.getElementById('module-type-css').className = 'mt-css'

// 'LAZY_HOOK_FILTER_CONTENT' is replaced by lazy-hook-filter plugin
document.getElementById('lazy-hook-filter').innerHTML =
  'LAZY_HOOK_FILTER_CONTENT'
