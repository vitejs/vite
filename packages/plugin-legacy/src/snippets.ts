// https://gist.github.com/samthor/64b114e4a4f539915a95b91ffd340acc
// DO NOT ALTER THIS CONTENT
export const safari10NoModuleFix: string = `!function(){var e=document,t=e.createElement("script");if(!("noModule"in t)&&"onbeforeload"in t){var n=!1;e.addEventListener("beforeload",(function(e){if(e.target===t)n=!0;else if(!e.target.hasAttribute("nomodule")||!n)return;e.preventDefault()}),!0),t.type="module",t.src=".",e.head.appendChild(t),t.remove()}}();`

export const legacyPolyfillId: string = 'vite-legacy-polyfill'
export const legacyEntryId: string = 'vite-legacy-entry'
// `getElementById` might return an unrelated element. check if it's `<script>` to avoid DOM clobbering.
// If that fails, find a `<script>` with the corresponding id, so that the app loads in accidental ID conflicts.
export const systemJSInlineCode: string = `!function(){var e=document.getElementById('${legacyEntryId}');if(!e||"SCRIPT"!=e.tagName)for(var t=document.getElementsByTagName("script"),n=t.length;n--;){if(t[n].id=='${legacyEntryId}'){e=t[n];break}}System.import(e.getAttribute('data-src'))}()`

const detectModernBrowserVarName = '__vite_is_modern_browser'
export const detectModernBrowserDetector: string = `import.meta.url;import("_").catch(()=>1);(async function*(){})().next()`
export const detectModernBrowserCode: string = `${detectModernBrowserDetector};window.${detectModernBrowserVarName}=true`
// `=== true` is important to avoid DOM clobbering. `window.${detectModernBrowserVarName}` can be an element.
export const dynamicFallbackInlineCode: string = `!function(){if(window.${detectModernBrowserVarName}===true)return;console.warn("vite: loading legacy chunks, syntax error above and the same error below should be ignored");var e=document.getElementById("${legacyPolyfillId}");if(!e||"SCRIPT"!=e.tagName)for(var t=document.getElementsByTagName("script"),n=t.length;n--;){if(t[n].id=='${legacyPolyfillId}'){e=t[n];break}}var s=document.createElement("script");s.src=e.src,s.onload=function(){${systemJSInlineCode}},document.body.appendChild(s)}();`

export const modernChunkLegacyGuard: string = `export function __vite_legacy_guard(){${detectModernBrowserDetector}};`
