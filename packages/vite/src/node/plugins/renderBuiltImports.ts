import MagicString from 'magic-string'
import type { OutputBundle, OutputChunk, PluginContext } from 'rolldown'
import { parseSync, Visitor } from 'rolldown/utils'
import { cleanUrl, splitFileAndPostfix } from '../../shared/utils'
import {
  encodeBuiltUrlPath,
  getRenderBuiltUrlPlugins,
  parseBuiltAssetSpecifier,
  relativeBuiltUrl,
  renderBuiltUrl,
} from '../builtUrl'
import { perEnvironmentState } from '../environment'
import { initEsModuleLexer, parseWithEsModuleLexer } from '../es-module-lexer'
import type { Plugin } from '../plugin'
import { escapeRegex } from '../utils'
import { clearChunkImportMapAliases, getImportMap } from './html'

type ImportType = 'static-import' | 'dynamic-import'

interface ImportRewrite {
  target: string
  type: ImportType
  original: string
  rendered: string
}

interface FinalImportRewrite extends Omit<ImportRewrite, 'original'> {
  resolvedUrl: string
  preloadUrl: string | false
}

const getState = perEnvironmentState(() => ({
  preliminary: new Map<string, ImportRewrite[]>(),
  final: new Map<string, FinalImportRewrite[]>(),
}))

export function getPreliminaryBuiltImportRewrites(
  context: PluginContext,
  fileName: string,
): readonly ImportRewrite[] {
  return getState(context).preliminary.get(fileName) ?? []
}

export function getBuiltImportRewrites(
  context: PluginContext,
  fileName: string,
): readonly FinalImportRewrite[] {
  return getState(context).final.get(fileName) ?? []
}

export function renderBuiltImportsPlugin(): Plugin {
  return {
    name: 'vite:render-built-imports',

    async renderStart() {
      const state = getState(this)
      state.preliminary.clear()
      state.final.clear()
      clearChunkImportMapAliases(this.environment.config)
      if (
        getRenderBuiltUrlPlugins(this.environment, 'static-import').length ||
        getRenderBuiltUrlPlugins(this.environment, 'dynamic-import').length
      ) {
        await initEsModuleLexer()
      }
    },

    renderChunk: {
      // The legacy plugin converts ES imports to SystemJS in its renderChunk hook.
      order: 'pre',
      handler(code, chunk, { format }, { chunks }) {
        if (format !== 'es' && format !== 'cjs') return
        if (chunk.imports.length === 0 && chunk.dynamicImports.length === 0)
          return

        const staticPlugins = getRenderBuiltUrlPlugins(
          this.environment,
          'static-import',
        )
        const dynamicPlugins = getRenderBuiltUrlPlugins(
          this.environment,
          'dynamic-import',
        )
        if (!staticPlugins.length && !dynamicPlugins.length) return

        const getTargets = (imports: readonly string[]) => {
          const targets = new Map<string, string>()
          for (const target of imports) {
            if (!Object.hasOwn(chunks, target)) continue
            const url = relativeBuiltUrl(target, chunk.fileName)
            targets.set(url, target)
            targets.set(encodeBuiltUrlPath(url), target)
          }
          return targets
        }
        const staticTargets = getTargets(chunk.imports)
        const dynamicTargets = getTargets(chunk.dynamicImports)
        if (!staticTargets.size && !dynamicTargets.size) return

        const rewrites: ImportRewrite[] = []
        const s = new MagicString(code)
        const rewrite = (
          original: string,
          type: ImportType,
          start: number,
          end: number,
        ) => {
          const plugins =
            type === 'static-import' ? staticPlugins : dynamicPlugins
          const targets =
            type === 'static-import' ? staticTargets : dynamicTargets
          const target = targets.get(cleanUrl(original))
          if (!target || !plugins.length) return
          const rendered = renderBuiltUrl(
            this,
            original,
            { type, hostId: chunk.fileName, hostType: 'js' },
            plugins,
          )!.replace(encodedQueryHashPlaceholderRE, decodeURIComponent)
          if (rendered === original) return
          rewrites.push({ target, type, original, rendered })
          s.update(start, end, JSON.stringify(rendered))
        }

        for (const entry of parseWithEsModuleLexer(code)[0]) {
          if (entry.type === 'static' || entry.type === 'reexport-star') {
            rewrite(
              entry.specifier,
              'static-import',
              entry.start - 1,
              entry.end + 1,
            )
          } else if (
            entry.type === 'dynamic' &&
            entry.specifier !== undefined &&
            !entry.glob
          ) {
            rewrite(entry.specifier, 'dynamic-import', entry.start, entry.end)
          }
        }

        if (format === 'cjs') {
          new Visitor({
            CallExpression(node) {
              if (
                node.callee.type !== 'Identifier' ||
                node.callee.name !== 'require' ||
                node.arguments.length !== 1
              )
                return
              const [arg] = node.arguments
              if (arg.type !== 'Literal' || typeof arg.value !== 'string')
                return
              const type = staticTargets.has(cleanUrl(arg.value))
                ? 'static-import'
                : 'dynamic-import'
              rewrite(arg.value, type, arg.start, arg.end)
            },
          }).visit(parseSync(chunk.fileName, code).program)
        }

        if (rewrites.length) {
          getState(this).preliminary.set(chunk.fileName, rewrites)
          return {
            code: s.toString(),
            map: this.environment.config.build.sourcemap
              ? s.generateMap({ hires: 'boundary' })
              : null,
          }
        }
      },
    },

    generateBundle: {
      // HTML and the preload plugin need the final URLs and import map aliases.
      order: 'pre',
      handler(_, bundle) {
        const state = getState(this)
        if (!state.preliminary.size) return
        const { config } = this.environment
        const importMap = getImportMap(bundle, config)
        const chunks = getOutputChunks(bundle)
        const stableNames = new Map(
          Object.entries(importMap?.mapping ?? {}).map(([stable, filename]) => [
            filename,
            stable,
          ]),
        )
        const hashes = getChunkHashes(chunks.values(), stableNames)
        const finalize = (specifier: string, kind: 'stable' | 'content') =>
          specifier.replace(
            hashPlaceholderRE,
            (hash) => hashes.get(hash)?.[kind] ?? hash,
          )

        for (const [preliminaryName, rewrites] of state.preliminary) {
          const host = chunks.get(preliminaryName)
          if (!host) continue
          const final: FinalImportRewrite[] = []
          for (const { target, type, original, rendered } of rewrites) {
            const imported = chunks.get(target)
            if (!imported) continue
            const renderedUrl = finalize(rendered, 'stable')
            const resolvedUrl = resolveBuiltImportUrl(
              renderedUrl,
              host.fileName,
              config.base,
            )
            let preloadUrl = isImportUrl(renderedUrl) ? resolvedUrl : false
            if (importMap && imported.code !== '') {
              const originalKey = resolveBuiltImportUrl(
                finalize(original, 'stable'),
                host.fileName,
                config.base,
              )
              if (
                resolvedUrl !== originalKey &&
                Object.hasOwn(importMap.content.imports, originalKey)
              ) {
                // The hook can move the hash anywhere in the URL. Resolve the
                // same rewrite with the content hash for the map destination.
                const aliasDestination = resolveBuiltImportUrl(
                  finalize(rendered, 'content'),
                  host.fileName,
                  config.base,
                  importMap.content.imports[originalKey],
                )
                if (
                  Object.hasOwn(importMap.content.imports, resolvedUrl) &&
                  importMap.content.imports[resolvedUrl] !== aliasDestination
                ) {
                  this.error(
                    `renderBuiltUrl produced the conflicting import map key ${JSON.stringify(resolvedUrl)} in ${host.fileName}.`,
                  )
                }
                importMap.addAlias(resolvedUrl, aliasDestination)
                preloadUrl = aliasDestination
              }
            }
            final.push({
              target: imported.fileName,
              type,
              rendered: renderedUrl,
              resolvedUrl,
              preloadUrl,
            })
          }
          state.final.set(host.fileName, final)
        }
        if (importMap)
          importMap.asset.source = JSON.stringify(importMap.content)
      },
    },
  }
}

function getOutputChunks(bundle: OutputBundle): Map<string, OutputChunk> {
  const chunks = new Map<string, OutputChunk>()
  for (const output of Object.values(bundle)) {
    if (output.type === 'chunk') chunks.set(output.preliminaryFileName, output)
  }
  return chunks
}

const hashPlaceholderRE = /!~\{[\w$]{1,17}\}~/g

// URLSearchParams escapes placeholders that Rolldown needs to see in the JS.
const encodedQueryHashPlaceholderRE = /%21%7E%7B(?:\w|%24){1,17}%7D%7E/g

function getChunkHashes(
  chunks: Iterable<OutputChunk>,
  stableNames: Map<string, string>,
) {
  const hashes = new Map<string, { stable: string; content: string }>()
  for (const { fileName, preliminaryFileName } of chunks) {
    const placeholders = preliminaryFileName.match(hashPlaceholderRE)
    if (!placeholders) continue
    const parts = preliminaryFileName.split(hashPlaceholderRE).map(escapeRegex)
    const pattern = new RegExp(`^${parts.join('([\\w$-]+?)')}$`)
    const content = pattern.exec(fileName)
    const stableName = stableNames.get(fileName)
    const stable = stableName ? pattern.exec(stableName) : content
    if (!content || !stable) continue
    for (const [index, placeholder] of placeholders.entries()) {
      hashes.set(placeholder, {
        stable: stable[index + 1],
        content: content[index + 1],
      })
    }
  }
  return hashes
}

const outputOrigin = 'https://vite.invalid'

function isImportUrl(specifier: string): boolean {
  return /^(?:\/|\.\.?\/)/.test(specifier) || URL.canParse(specifier)
}

// Relative rewrites are stored relative to the output directory so they can be
// reused by a preload in a different chunk or HTML file.
export function rebaseBuiltImportUrl(url: string, host: string): string {
  if (!url.startsWith('./')) return url
  const { file, postfix } = splitFileAndPostfix(url.slice(2))
  return relativeBuiltUrl(file, encodeBuiltUrlPath(host)) + postfix
}

export function resolveBuiltImportUrl(
  specifier: string,
  host: string,
  base: string,
  bareDestination: string = specifier,
): string {
  const parsed = parseBuiltAssetSpecifier(specifier)
  if (parsed.type === 'raw' || !isImportUrl(specifier)) return bareDestination
  const outputBase = new URL(base, outputOrigin)
  const reference =
    specifier.startsWith('/') || 'hostname' in parsed.value ? specifier : base
  return formatImportUrl(
    new URL(specifier, new URL(encodeBuiltUrlPath(host), outputBase)),
    reference,
  )
}

function formatImportUrl(url: URL, reference: string): string {
  if (reference.startsWith('//')) return url.href.slice(url.protocol.length)
  if (url.origin === outputOrigin && !URL.canParse(reference)) {
    const prefix = reference === '' || reference.startsWith('./') ? '.' : ''
    return prefix + url.pathname + url.search + url.hash
  }
  return url.href
}
