import fs from 'node:fs'
import path from 'node:path'
import { cleanUrl, unwrapId, withTrailingSlash } from '../../shared/utils'
import { FS_PREFIX } from '../constants'
import { fsPathFromId, injectQuery, normalizePath, stripBase } from '../utils'
import type { DevEnvironment } from './environment'

const attributesQueryPrefix = 'attributes='
const attributesQueryRE = new RegExp(
  `^([^#]*?)([?&])${attributesQueryPrefix}([\\w-]+)(&|(?=#|$))`,
)

export function withModuleUrlAttributes(
  url: string,
  attributes: Record<string, string> | undefined,
): string {
  if (!attributes) return url
  const keys = Object.keys(attributes)
    .filter((key) => key !== '__proto__')
    .sort()
  if (!keys.length) return url
  const encoded = Buffer.from(JSON.stringify(attributes, keys)).toString(
    'base64url',
  )
  return injectQuery(url, attributesQueryPrefix + encoded)
}

export function parseModuleUrl(url: string): {
  url: string
  attributes?: Record<string, string>
} {
  const match = attributesQueryRE.exec(url)
  if (match) {
    try {
      const attributes = JSON.parse(
        Buffer.from(match[3], 'base64url').toString(),
      )
      if (
        attributes &&
        typeof attributes === 'object' &&
        !Array.isArray(attributes) &&
        Object.values(attributes).every((value) => typeof value === 'string')
      ) {
        const [, before, separator, , next] = match
        return {
          url: before + (next ? separator : '') + url.slice(match[0].length),
          attributes,
        }
      }
    } catch {
      // An invalid attribute parameter is left in the URL.
    }
  }
  return { url }
}

/** Map a normalized filesystem path to a ModuleURL. */
export function fileToModuleUrl(file: string, root: string): string {
  if (file === root) {
    return '/'
  }
  const rootWithSlash = withTrailingSlash(root)
  // file within root, create root-relative url
  if (file.startsWith(rootWithSlash)) {
    return '/' + file.slice(rootWithSlash.length)
  }
  // out of root, use /@fs/ prefix
  return path.posix.join(FS_PREFIX, file)
}

export function moduleUrlToFilePath(pathname: string, root: string): string {
  return pathname.startsWith(FS_PREFIX)
    ? fsPathFromId(pathname)
    : normalizePath(path.resolve(root, `.${pathname}`))
}

/**
 * Choose a ModuleURL from a raw resolved ID and its effective attributes.
 * ModuleURLs have no base and keep virtual IDs unwrapped, matching module
 * graph and HMR identities.
 * This does not resolve the ID.
 *
 * e.g. `/project/src/main.js` -> `/src/main.js` for root `/project`.
 */
export function resolvedIdToModuleUrl(
  environment: DevEnvironment,
  rawId: string,
  attributes?: Record<string, string>,
): string {
  const { root } = environment.config
  let url = rawId
  if (
    rawId.startsWith(withTrailingSlash(root)) ||
    environment.depsOptimizer?.isOptimizedDepFile(rawId) ||
    // vite-plugin-react isn't following the leading \0 virtual module convention.
    // This is a temporary hack to avoid expensive fs checks for React apps.
    // We'll remove this as soon we're able to fix the react plugins.
    (rawId !== '/@react-refresh' &&
      path.isAbsolute(rawId) &&
      fs.existsSync(cleanUrl(rawId)))
  ) {
    // an optimized deps may not yet exists in the filesystem, or
    // a regular file exists but is out of root
    url = fileToModuleUrl(rawId, root)
  }
  return withModuleUrlAttributes(url, attributes)
}

/**
 * Recover the base-free, unwrapped ModuleURL from a decoded BrowserURL.
 * HTTP URI decoding and request query normalization belong to the caller.
 */
export function browserUrlToModuleUrl(
  browserUrl: string,
  base: string,
): string {
  return unwrapId(stripBase(browserUrl, base))
}
