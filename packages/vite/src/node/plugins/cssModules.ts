/**
 * CSS Modules, computed in one pass over the text: scoped CSS, exported names
 * and references to other files. A reference is left to the caller, so that
 * the module graph links files instead of each file inlining the others.
 */

/** A class or value of another CSS module. */
export interface CSSModuleReference {
  from: string
  name: string
}

export interface ScopeCSSOptions {
  rename: (name: string) => string
  /** names are global unless marked with `:local` */
  global: boolean
  exportGlobals: boolean
}

/** Replaces `source[start, end)` with `text`. Edits are ordered and disjoint. */
export interface CSSEdit {
  start: number
  end: number
  text: string
}

export interface ScopeCSSResult {
  edits: CSSEdit[]
  exports: Map<string, Array<string | CSSModuleReference>>
}

export interface CSSValuesResult {
  edits: CSSEdit[]
  /** `@value` and `:export` entries */
  exports: Map<string, string>
  /** files that are referenced only for their values */
  imports: Set<string>
}

const boundaryRE =
  /\/\*[\s\S]*?(?:\*\/|$)|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\\[\s\S]|[(){};]/g
const space = String.raw`[ \t\r\n\f]`
const identSource = String.raw`(?:\\(?:[\da-f]{1,6}${space}?|[^\da-f])|[\w\u0080-\uffff-])+`
const selectorRE = new RegExp(
  String.raw`\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\[[^\]]*\]` +
    String.raw`|:(global|local)(?![\w-])(\(?)${space}*|[.#](?!\d)(${identSource})|\\[\s\S]|[(),]`,
  'gi',
)
const singleClassRE = new RegExp(
  String.raw`^(?::local(?:\(${space}*|${space}+))?\.(${identSource})(?:${space}*\))?$`,
  'i',
)
const keyframesRE = new RegExp(
  String.raw`^(@[\w-]*keyframes${space}+)(?::(global|local)\(${space}*)?(${identSource})(?:${space}*\))?`,
  'i',
)
const scopeRE = /^@[\w-]*scope(?![\w-])/i
const animationRE = /animation(?:-name)?$/i
const animationTokenRE = new RegExp(
  String.raw`\/\*[\s\S]*?\*\/|"[^"]*"|'[^']*'|(,)|(global|local)\(([^()]*)\)` +
    String.raw`|[\w-]+\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\)|!\w+|[\d.+][\w.%+-]*|-\d[\w.%]*|(${identSource})`,
  'gi',
)
const localValueRE = /:local\s*\((.+?)\)/g
const composesRE = /^(?:composes|compose-with)$/i
const composesFromRE = /\sfrom\s+(?:"([^"]*)"|'([^']*)'|(global))$/
const composesGlobalRE = /^global\(([^)]+)\)$/

// always keywords, no matter how often they appear
const animationKeywords = new Set(
  'none initial inherit unset revert revert-layer'.split(' '),
)
// keywords the first time they appear in an animation, a name after that
const animationPropertyKeywords = new Set(
  (
    'normal reverse alternate alternate-reverse forwards backwards both infinite paused running ' +
    'ease ease-in ease-out ease-in-out linear step-end step-start'
  ).split(' '),
)

const unescapeRE = /\\(?:([\da-f]{1,6})\s?|([\s\S]))/gi
function unescapeIdent(name: string): string {
  return name.includes('\\')
    ? name.replace(unescapeRE, (_, hex, char) =>
        hex ? String.fromCodePoint(Number.parseInt(hex, 16)) : char,
      )
    : name
}

function skipSpaceAndComments(source: string, i: number, end: number): number {
  while (i < end) {
    if (source.charCodeAt(i) <= 32) i++
    else if (source.startsWith('/*', i)) {
      const close = source.indexOf('*/', i + 2)
      i = close < 0 ? end : close + 2
    } else break
  }
  return i
}

/**
 * Calls `open` for every `prelude {`, `statement` for everything that ends
 * without a block and `close` for every `}`.
 */
function walkCSS(
  source: string,
  visitor: {
    open: (start: number, end: number) => void
    statement: (start: number, end: number, after: number) => void
    close?: (after: number) => void
  },
): void {
  boundaryRE.lastIndex = 0
  let start = 0
  let parens = 0
  let match: RegExpExecArray | null
  while ((match = boundaryRE.exec(source))) {
    const token = match[0]
    const index = match.index
    if (token === '(') {
      parens++
    } else if (token === ')') {
      if (parens) parens--
    } else if (token.length === 1 && !parens) {
      const contentStart = skipSpaceAndComments(source, start, index)
      if (token === '{') {
        visitor.open(contentStart, index)
      } else {
        if (contentStart < index) {
          visitor.statement(
            contentStart,
            index,
            token === ';' ? index + 1 : index,
          )
        }
        if (token === '}') visitor.close?.(index + 1)
      }
      start = index + 1
    }
  }
}

export function scopeCSS(
  source: string,
  { rename, global: globalByDefault, exportGlobals }: ScopeCSSOptions,
): ScopeCSSResult {
  const edits: CSSEdit[] = []
  const exports: ScopeCSSResult['exports'] = new Map()
  const renamed = new Map<string, string>()

  interface Block {
    /** class names that `composes` in this block applies to */
    owners: string[] | undefined
    global: boolean
    keyframes: boolean
  }
  const stack: Block[] = []

  const edit = (start: number, end: number, text: string) => {
    if (start !== end || text) edits.push({ start, end, text })
  }
  const scoped = (name: string) => {
    let result = renamed.get(name)
    if (result === undefined) {
      result = rename(name)
      renamed.set(name, result)
      const key = unescapeIdent(name)
      const value = unescapeIdent(result)
      const existing = exports.get(key)
      if (!existing) exports.set(key, [value])
      else if (!existing.includes(value)) existing.push(value)
    }
    return result
  }

  /** @returns the names `composes` applies to and the mode of the declarations */
  const selector = (
    start: number,
    end: number,
  ): Pick<Block, 'owners' | 'global'> => {
    const text = source.slice(start, end)
    const parens: Array<{ global: boolean; unwrap: boolean }> = []
    const owners: string[] = []
    let global = globalByDefault
    // whether every selector of the list is a single class
    let single = true
    let selectorStart = 0
    const finishSelector = (selectorEnd: number) => {
      const name = singleClassRE.exec(
        text.slice(selectorStart, selectorEnd).trim(),
      )
      if (name) owners.push(unescapeIdent(name[1]))
      else single = false
      selectorStart = selectorEnd + 1
    }

    selectorRE.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = selectorRE.exec(text))) {
      const [token, mode, paren, name] = match
      const from = start + match.index
      const to = from + token.length
      if (mode) {
        const next = mode.toLowerCase() === 'global'
        if (paren) parens.push({ global, unwrap: true })
        edit(from, to, '')
        global = next
      } else if (name) {
        if (!global) {
          edit(from + 1, to, scoped(name))
        } else if (exportGlobals) {
          const key = unescapeIdent(name)
          exports.set(key, [key])
        }
      } else if (token === '(') {
        parens.push({ global, unwrap: false })
      } else if (token === ')') {
        const opened = parens.pop()
        if (opened) {
          global = opened.global
          if (opened.unwrap) edit(from, to, '')
        }
      } else if (token === ',' && !parens.length) {
        finishSelector(match.index)
        global = globalByDefault
      }
    }
    finishSelector(text.length)
    return { owners: single ? owners : undefined, global }
  }

  const composes = (value: string) => {
    const block = stack.at(-1)
    if (!block?.owners || stack.some((b) => b !== block && b.owners)) {
      throw new Error(
        'composition is only allowed when selector is single :local class name',
      )
    }
    for (const part of value.split(',')) {
      const text = part.trim()
      const match = composesFromRE.exec(text)
      const from = match?.[1] ?? match?.[2]
      for (const name of text.slice(0, match?.index).trim().split(/\s+/)) {
        const global = match?.[3] ? name : composesGlobalRE.exec(name)?.[1]
        let values: Array<string | CSSModuleReference>
        if (global !== undefined) values = [global]
        else if (from !== undefined) {
          values = [{ from, name: unescapeIdent(name) }]
        } else {
          const local = exports.get(unescapeIdent(name))
          if (!local) {
            throw new Error(
              `referenced class name "${name}" in composes not found`,
            )
          }
          values = [...local]
        }
        for (const owner of block.owners) exports.get(owner)!.push(...values)
      }
    }
  }

  const animation = (start: number, end: number, global: boolean) => {
    const seen = new Set<string>()
    for (const match of source.slice(start, end).matchAll(animationTokenRE)) {
      const [token, comma, mode, inner, name] = match
      const from = start + match.index
      if (comma) {
        seen.clear()
      } else if (mode) {
        edit(
          from,
          from + token.length,
          mode.toLowerCase() === 'local' ? scoped(inner.trim()) : inner.trim(),
        )
      } else if (name && !global) {
        const keyword = name.toLowerCase()
        if (animationKeywords.has(keyword)) continue
        if (animationPropertyKeywords.has(keyword) && !seen.has(keyword)) {
          seen.add(keyword)
          continue
        }
        edit(from, from + token.length, scoped(name))
      }
    }
  }

  walkCSS(source, {
    open(start, end) {
      const parent = stack.at(-1)
      if (source[start] !== '@') {
        stack.push(
          parent?.keyframes
            ? { owners: undefined, global: parent.global, keyframes: false }
            : { ...selector(start, end), keyframes: false },
        )
        return
      }
      const prelude = source.slice(start, end)
      const keyframes = keyframesRE.exec(prelude)
      let global = globalByDefault
      if (keyframes) {
        const [match, before, mode, name] = keyframes
        if (mode) global = mode.toLowerCase() === 'global'
        const from = start + before.length
        const to = start + match.length
        edit(from, to, global ? name : scoped(name))
      } else if (scopeRE.test(prelude)) {
        selector(start, end)
      }
      stack.push({ owners: undefined, global, keyframes: !!keyframes })
    },
    statement(start, end, after) {
      if (!stack.length || source[start] === '@') return
      const colon = source.indexOf(':', start)
      if (colon < 0 || colon >= end) return
      const property = source.slice(start, colon).trimEnd()
      if (composesRE.test(property)) {
        composes(source.slice(colon + 1, end).trim())
        while (source.charCodeAt(start - 1) <= 32) start--
        edit(start, after, '')
      } else if (animationRE.test(property)) {
        animation(colon + 1, end, stack.at(-1)!.global)
      } else if (source.startsWith(':local', source.indexOf(':', colon + 1))) {
        const value = source.slice(colon + 1, end)
        for (const match of value.matchAll(localValueRE)) {
          const from = colon + 1 + match.index
          edit(from, from + match[0].length, scoped(match[1]))
        }
      }
    },
    close() {
      stack.pop()
    },
  })

  return { edits, exports }
}

const valuesHintRE = /@value|:import|:export|@icss-/i
const valueRE = /^@value\s+/i
const valueImportRE = /\sfrom\s+("[^"]*"|'[^']*'|[\w-]+)$/
const valueAliasRE = /^([\w-]+)(?:\s+as\s+([\w-]+))?/
const valueNameRE = /^[\w-]+/
const icssRE = /^(?::|@icss-)(import|export)\b/i
const symbolRE = /\$?[\w-]+/g

/**
 * Inlines `@value` and `:import` symbols and collects `:export`. The value of
 * another file is needed to produce the text, so unlike `composes` these
 * cannot be linked by the module graph.
 * @returns undefined when the source does not use any of them
 */
export async function inlineCSSValues(
  source: string,
  loadExports: (from: string) => Promise<Record<string, string>>,
): Promise<CSSValuesResult | undefined> {
  if (!valuesHintRE.test(source)) return

  const symbols = new Map<string, string>()
  const exports = new Map<string, string>()
  const imports = new Set<string>()
  const removed: CSSEdit[] = []
  const replace = (text: string) =>
    text.replace(symbolRE, (name) => symbols.get(name) || name)
  const unquote = (path: string) => path.replace(/["']/g, '')

  const values: string[] = []
  const blocks: Array<{
    from?: string
    entries: Array<[name: string, value: string]>
  }> = []
  let block: (typeof blocks)[number] | undefined
  let blockStart = 0
  walkCSS(source, {
    open(start, end) {
      const icss = icssRE.exec(source.slice(start, end))
      if (!icss) return
      block = {
        from:
          icss[1].toLowerCase() === 'import'
            ? source
                .slice(start + icss[0].length, end)
                .replace(/["'()]/g, '')
                .trim()
            : undefined,
        entries: [],
      }
      blocks.push(block)
      blockStart = start
    },
    statement(start, end, after) {
      const text = source.slice(start, end)
      if (block) {
        const colon = text.indexOf(':')
        if (colon > 0) {
          block.entries.push([
            text.slice(0, colon).trim(),
            text.slice(colon + 1).trim(),
          ])
        }
      } else if (valueRE.test(text)) {
        values.push(text.replace(valueRE, '').trim())
        removed.push({ start, end: after, text: '' })
      }
    },
    close(after) {
      if (!block) return
      removed.push({ start: blockStart, end: after, text: '' })
      block = undefined
    },
  })

  for (const { from, entries } of blocks) {
    if (from === undefined) continue
    imports.add(from)
    const loaded = await loadExports(from)
    for (const [alias, name] of entries) symbols.set(alias, loaded[name])
  }
  for (const value of values) {
    const imported = valueImportRE.exec(value)
    if (imported) {
      const from = unquote(symbols.get(imported[1]) ?? imported[1])
      imports.add(from)
      const loaded = await loadExports(from)
      const aliases = value.slice(0, imported.index).trim()
      for (const alias of aliases.replace(/^\(|\)$/g, '').split(',')) {
        const match = valueAliasRE.exec(alias.trim())
        if (!match) throw new Error(`@value import "${alias}" is invalid`)
        const [, name, local = name] = match
        symbols.set(local, loaded[name])
        exports.set(local, loaded[name])
      }
    } else {
      const name = valueNameRE.exec(value)?.[0]
      if (!name) continue
      const definition = replace(
        value.slice(name.length).replace(/^:/, '').trim(),
      )
      symbols.set(name, definition)
      exports.set(name, definition)
    }
  }
  for (const { from, entries } of blocks) {
    if (from !== undefined) continue
    for (const [name, value] of entries) exports.set(name, replace(value))
  }

  const edits: CSSEdit[] = []
  let next = 0
  const inline = (start: number, end: number) => {
    while (next < removed.length && removed[next].start < start) {
      edits.push(removed[next++])
    }
    if (next && removed[next - 1].end > start) return
    for (const match of source.slice(start, end).matchAll(symbolRE)) {
      const value = symbols.get(match[0])
      if (value) {
        const from = start + match.index
        edits.push({ start: from, end: from + match[0].length, text: value })
      }
    }
  }
  if (symbols.size) {
    walkCSS(source, {
      open(start, end) {
        inline(
          source[start] === '@' ? skipAtRuleName(source, start) : start,
          end,
        )
      },
      statement(start, end) {
        const colon = source.indexOf(':', start)
        if (source[start] === '@') inline(skipAtRuleName(source, start), end)
        else if (colon > 0 && colon < end) inline(colon + 1, end)
      },
    })
  }
  edits.push(...removed.slice(next))

  return { edits, exports, imports }
}

function skipAtRuleName(source: string, start: number): number {
  let i = start + 1
  while (/[\w-]/.test(source[i])) i++
  return i
}

export function applyEdits(source: string, edits: CSSEdit[]): string {
  let result = ''
  let copied = 0
  for (const { start, end, text } of edits) {
    result += source.slice(copied, start) + text
    copied = end
  }
  return result + source.slice(copied)
}

/** The names `postcss-modules` generates by default. */
export function createDefaultRename(
  css: string,
  hashPrefix = '',
): (name: string) => string {
  let hash = 5381
  const hashed = hashPrefix + css
  for (let i = hashed.length; i;) hash = (hash * 33) ^ hashed.charCodeAt(--i)
  const suffix = (hash >>> 0).toString(36).slice(0, 5)

  const lineBreaks: number[] = []
  for (let i = 0; i < css.length; i++) {
    const char = css.charCodeAt(i)
    if (char === 10 || char === 13) lineBreaks.push(i)
  }
  return (name) => {
    // `slice(0, -1)` when the name is not used as a class
    const index = css.indexOf(`.${name}`)
    const position = index < 0 ? css.length - 1 : index
    let low = 0
    let high = lineBreaks.length
    while (low < high) {
      const middle = (low + high) >> 1
      if (lineBreaks[middle] < position) low = middle + 1
      else high = middle
    }
    return `_${name}_${suffix}_${low + 1}`
  }
}
