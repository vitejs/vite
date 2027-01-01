// https://gist.github.com/samthor/64b114e4a4f539915a95b91ffd340acc
// DO NOT ALTER THIS CONTENT
export const safari10NoModuleFix: string = `!function(){var e=document,t=e.createElement("script");if(!("noModule"in t)&&"onbeforeload"in t){var n=!1;e.addEventListener("beforeload",(function(e){if(e.target===t)n=!0;else if(!e.target.hasAttribute("nomodule")||!n)return;e.preventDefault()}),!0),t.type="module",t.src=".",e.head.appendChild(t),t.remove()}}();`

export const legacyPolyfillId: string = 'vite-legacy-polyfill'
export const legacyEntryId: string = 'vite-legacy-entry'
// `getElementById` might return an unrelated element. check if it's `<script>` to avoid DOM clobbering.
// If that fails, find a `<script>` with the corresponding id, so that the app loads in accidental ID conflicts.
export const systemJSInlineCode: string = `!function(){var e=document.getElementById('${legacyEntryId}');if(!e||"SCRIPT"!=e.tagName)for(var t=document.getElementsByTagName("script"),n=t.length;n--;){if(t[n].id=='${legacyEntryId}'){e=t[n];break}}System.import(e.getAttribute('data-src'))}()`

const detectModernBrowserVarName = '__vite_is_modern_browser'
const detectImportMetaResolveErrorName = 'ViteLegacyFeatureDetectError'
const detectImportMetaResolveErrorMessage = 'import.meta.resolve not supported'
const detectImportMetaResolveDataUrlPrefix = 'data:text/javascript,'

/**
 * Silence the intentional errors thrown by the feature detection modules while
 * keeping unrelated application errors observable.
 */
export const suppressModernBrowserDetectErrors: string = `!function(){var e=${JSON.stringify(detectImportMetaResolveErrorName)},n=${JSON.stringify(detectImportMetaResolveErrorMessage)},t=${JSON.stringify(detectImportMetaResolveDataUrlPrefix)},a="if(!import.meta.resolve)";function r(r){var o=r&&r.error,i=(o&&o.name===e&&o.message===n)||!o&&typeof r.filename=="string"&&r.filename.indexOf(t)===0&&r.filename.indexOf(a)>-1&&(r.message||"").indexOf(n)>-1;if(!i)return;r.preventDefault&&r.preventDefault(),r.stopImmediatePropagation&&r.stopImmediatePropagation()}window.addEventListener("error",r,!0)}();`

/**
 * Create an inline module to detect if the browser supports import.meta.resolve
 *
 * This is an inline module to execute the code before other imports.
 * Throwing an error can prevent the browser from executing the rest of the code.
 *
 * Note that due to a bug in Safari 15.x and below, each inline module has to be unique,
 * otherwise Safari will only throw the error for the first time that module is imported.
 * https://github.com/vitejs/vite/issues/22008
 */
const createDetectImportMetaResolveSupportModule = (chunkId: string | null) =>
  `${detectImportMetaResolveDataUrlPrefix}${chunkId != null ? `${JSON.stringify(chunkId)};` : ''}if(!import.meta.resolve)throw Object.assign(Error(${JSON.stringify(detectImportMetaResolveErrorMessage)}),{name:${JSON.stringify(detectImportMetaResolveErrorName)}})`

// detect support via syntax errors
export const detectModernBrowserDetector: string = `import.meta.url;import("_").catch(()=>1);(async function*(){})().next()`
export const detectModernBrowserCode: string = `import'${createDetectImportMetaResolveSupportModule(null)}';${detectModernBrowserDetector};window.${detectModernBrowserVarName}=true`
// `=== true` is important to avoid DOM clobbering. `window.${detectModernBrowserVarName}` can be an element.
export const dynamicFallbackInlineCode: string = `!function(){if(window.${detectModernBrowserVarName}===true)return;console.warn("vite: loading legacy chunks, syntax error above and the same error below should be ignored");var e=document.getElementById("${legacyPolyfillId}");if(!e||"SCRIPT"!=e.tagName)for(var t=document.getElementsByTagName("script"),n=t.length;n--;){if(t[n].id=='${legacyPolyfillId}'){e=t[n];break}}var s=document.createElement("script");s.src=e.src,s.onload=function(){${systemJSInlineCode}},document.body.appendChild(s)}();`

export const createModernChunkLegacyGuard = (chunkId: string): string =>
  `import'${createDetectImportMetaResolveSupportModule(chunkId)}';export function __vite_legacy_guard(){${detectModernBrowserDetector}};`
