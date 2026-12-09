import fs from 'node:fs'
import path from 'node:path'
import type { ResolverFunction, ResolverObject } from '#dep-types/alias'
import type {
  Alias,
  AliasOptions,
  DepOptimizationOptions,
  DevEnvironment,
  ResolvedConfig,
} from '..'
import { cleanUrl, withTrailingSlash } from '../../shared/utils'
import { isDepOptimizationDisabled } from '../optimizer'
import type { Plugin } from '../plugin'
import {
  bareImportRE,
  isInNodeModules,
  isOptimizable,
  moduleListContains,
} from '../utils'
import { tryOptimizedResolve } from './resolve'

/**
 * A plugin to avoid an aliased AND optimized dep from being aliased in src
 */
export function preAliasPlugin(config: ResolvedConfig): Plugin {
  const findPatterns = getAliasPatterns(config.resolve.alias)
  return {
    name: 'vite:pre-alias',
    applyToEnvironment(environment) {
      if (environment.config.isBundled) {
        return false
      }
      return !isDepOptimizationDisabled(environment.config.optimizeDeps)
    },
    async resolveId(id, importer, options) {
      const environment = this.environment as DevEnvironment
      const ssr = environment.config.consumer === 'server'
      const depsOptimizer = environment.depsOptimizer
      if (
        importer &&
        depsOptimizer &&
        bareImportRE.test(id) &&
        !options.scan &&
        id !== '@vite/client' &&
        id !== '@vite/env'
      ) {
        if (findPatterns.some((pattern) => matches(pattern, id))) {
          const optimizedId = await tryOptimizedResolve(
            depsOptimizer,
            id,
            importer,
            config.resolve.preserveSymlinks,
            config.packageCache,
          )
          if (optimizedId) {
            return optimizedId // aliased dep already optimized
          }
          if (depsOptimizer.options.noDiscovery) {
            return
          }
          const resolved = await this.resolve(id, importer, options)
          if (resolved && !depsOptimizer.isOptimizedDepFile(resolved.id)) {
            const optimizeDeps = depsOptimizer.options
            const resolvedId = cleanUrl(resolved.id)
            const isVirtual = resolvedId === id || resolvedId.includes('\0')
            if (
              !isVirtual &&
              fs.existsSync(resolvedId) &&
              !moduleListContains(optimizeDeps.exclude, id) &&
              path.isAbsolute(resolvedId) &&
              (isInNodeModules(resolvedId) ||
                optimizeDeps.include?.includes(id)) &&
              isOptimizable(resolvedId, optimizeDeps) &&
              (!ssr || optimizeAliasReplacementForSSR(resolvedId, optimizeDeps))
            ) {
              // aliased dep has not yet been optimized
              const optimizedInfo = depsOptimizer!.registerMissingImport(
                id,
                resolvedId,
              )
              return { id: depsOptimizer!.getOptimizedDepId(optimizedInfo) }
            }
          }
          return resolved
        }
      }
    },
  }
}

function optimizeAliasReplacementForSSR(
  id: string,
  optimizeDeps: DepOptimizationOptions,
) {
  if (optimizeDeps.include?.includes(id)) {
    return true
  }
  // In the regular resolution, the default for non-external modules is to
  // be optimized if they are CJS. Here, we don't have the package id but
  // only the replacement file path. We could find the package.json from
  // the id and respect the same default in the future.
  // Default to not optimize an aliased replacement for now, forcing the
  // user to explicitly add it to the ssr.optimizeDeps.include list.
  return false
}

// In sync with rollup plugin alias logic, plus exact-alias ?query / #hash boundaries
function matches(pattern: string | RegExp, importee: string) {
  if (pattern instanceof RegExp) {
    return pattern.test(importee)
  }
  if (importee.length < pattern.length) {
    return false
  }
  if (importee === pattern) {
    return true
  }
  if (importee.startsWith(withTrailingSlash(pattern))) {
    return true
  }
  return matchesAliasPostfix(pattern, importee)
}

function matchesAliasPostfix(pattern: string, importee: string): boolean {
  if (
    pattern.length === 0 ||
    pattern.endsWith('/') ||
    !importee.startsWith(pattern)
  ) {
    return false
  }
  const next = importee[pattern.length]
  return next === '?' || next === '#'
}

function resolveCustomResolver(
  customResolver: Alias['customResolver'],
): ResolverFunction | null {
  if (!customResolver) {
    return null
  }
  if (typeof customResolver === 'function') {
    return customResolver
  }
  const hook = (customResolver as ResolverObject).resolveId as
    | ResolverFunction
    | { handler?: ResolverFunction }
    | undefined
  if (typeof hook === 'function') {
    return hook
  }
  if (hook && typeof hook === 'object' && typeof hook.handler === 'function') {
    return hook.handler
  }
  return null
}

/**
 * Matches exact string aliases followed by `?query` or `#hash` before a
 * later shorter parent-prefix alias can intercept the specifier.
 */
export function aliasPostfixPlugin(
  fallbackEntries: Alias[] = [],
  useNoResolvedMeta = false,
): Plugin {
  return {
    name: 'vite:alias-postfix',
    resolveId: {
      filter: { id: /[?#]/ },
      async handler(source, importer, resolveOptions) {
        const entries =
          this.environment?.config.resolve.alias ?? fallbackEntries
        let matchedEntry: Alias | undefined
        for (const entry of entries) {
          if (entry.find instanceof RegExp) {
            if (entry.find.test(source)) {
              return null
            }
            continue
          }
          if (
            source === entry.find ||
            source.startsWith(withTrailingSlash(entry.find))
          ) {
            return null
          }
          if (matchesAliasPostfix(entry.find, source)) {
            matchedEntry = entry
            break
          }
        }
        if (!matchedEntry) {
          return null
        }

        const updatedId =
          matchedEntry.replacement +
          source.slice((matchedEntry.find as string).length)
        const entryResolver = resolveCustomResolver(matchedEntry.customResolver)
        if (entryResolver) {
          return entryResolver.call(
            this,
            updatedId,
            importer,
            resolveOptions as Parameters<ResolverFunction>[2],
          )
        }

        const resolved = await this.resolve(updatedId, importer, {
          ...resolveOptions,
          skipSelf: true,
        })
        if (resolved) {
          return resolved
        }
        if (
          useNoResolvedMeta &&
          (!this.environment?.config.isBundled ||
            entries.some((v) => v.customResolver))
        ) {
          return {
            id: updatedId,
            meta: { 'vite:alias': { noResolved: true } },
          }
        }
        return { id: updatedId }
      },
    },
  }
}

function getAliasPatterns(
  entries: (AliasOptions | undefined) & Alias[],
): (string | RegExp)[] {
  if (Array.isArray(entries)) {
    return entries.map((entry) => entry.find)
  }
  return Object.entries(entries).map(([find]) => find)
}

export function getAliasPatternMatcher(
  entries: (AliasOptions | undefined) & Alias[],
): (importee: string) => boolean {
  const patterns = getAliasPatterns(entries)
  return (importee: string) =>
    patterns.some((pattern) => matches(pattern, importee))
}
