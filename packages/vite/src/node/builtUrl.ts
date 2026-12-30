import path from 'node:path'
import type { MinimalPluginContext } from 'rolldown'
import { joinUrlSegments, splitFileAndPostfix } from '../shared/utils'
import type { BuildEnvironment } from './build'
import type { Environment } from './environment'
import type { PluginWithRequiredHook } from './plugin'
import { getHookHandler, getSortedPluginsByHook } from './plugins'

export interface UrlComponents {
  protocol?: string
  username?: string
  password?: string
  hostname?: string
  port?: number
  pathname?: string
  searchParams?: URLSearchParams
  hash?: string
}

type PartialRequiredForUrl<
  RequiredProp extends keyof UrlComponents,
  OptionalProp extends keyof UrlComponents = never,
> = Required<Pick<UrlComponents, RequiredProp>> &
  Pick<UrlComponents, OptionalProp>

export type PartialUrl =
  | PartialRequiredForUrl<'protocol' | 'hostname', keyof UrlComponents> // Absolute URL
  | PartialRequiredForUrl<'hostname', Exclude<keyof UrlComponents, 'protocol'>> // Scheme-relative URL
  | PartialRequiredForUrl<'pathname', 'searchParams' | 'hash'> // Root-relative or path-relative URL
  | PartialRequiredForUrl<'searchParams', 'hash'> // Query with an optional fragment
  | PartialRequiredForUrl<'hash'> // Fragment only

export type BuiltAssetSpecifier =
  | { type: 'raw'; value: string }
  | { type: 'url'; value: PartialUrl }

export type RenderBuiltUrlType =
  | 'asset'
  | 'public'
  | 'static-import'
  | 'dynamic-import'

export interface RenderBuiltUrlInfo {
  type: RenderBuiltUrlType
  hostId: string
  hostType: 'js' | 'css' | 'html'
}

/** @experimental */
export type RenderBuiltUrlHook = (
  this: MinimalPluginContext & { environment: BuildEnvironment },
  url: BuiltAssetSpecifier,
  info: RenderBuiltUrlInfo,
) => BuiltAssetSpecifier

const sortedPlugins = new WeakMap<
  BuildEnvironment,
  PluginWithRequiredHook<'renderBuiltUrl'>[]
>()

export function getRenderBuiltUrlPlugins(
  environment: Environment,
  type: RenderBuiltUrlType,
): readonly PluginWithRequiredHook<'renderBuiltUrl'>[] {
  if (
    environment.mode !== 'build' ||
    environment.config.experimental.renderBuiltUrl
  ) {
    return []
  }
  let plugins = sortedPlugins.get(environment)
  if (!plugins) {
    plugins = getSortedPluginsByHook('renderBuiltUrl', environment.plugins)
    sortedPlugins.set(environment, plugins)
  }
  return plugins.filter(({ renderBuiltUrl }) => {
    const types =
      typeof renderBuiltUrl === 'object' && renderBuiltUrl.filter?.type
    return !types || types.includes(type)
  })
}

export function runRenderBuiltUrlHooks(
  context: MinimalPluginContext,
  plugins: readonly PluginWithRequiredHook<'renderBuiltUrl'>[],
  specifier: BuiltAssetSpecifier,
  info: RenderBuiltUrlInfo,
): BuiltAssetSpecifier {
  for (const { renderBuiltUrl } of plugins) {
    specifier = getHookHandler(renderBuiltUrl).call(
      context as ThisParameterType<RenderBuiltUrlHook>,
      specifier,
      info,
    )
  }
  return specifier
}

const authorityRE = /^([a-z][a-z\d+.-]*:)?\/\/([^/?#]*)/i
const colonInFirstPathSegmentRE = /^[^/:]*:/
const absoluteUrlRE = /^[a-z][a-z\d+.-]*:/i

export function parseBuiltAssetSpecifier(url: string): BuiltAssetSpecifier {
  const authority = authorityRE.exec(url)
  const pathAndQuery = authority ? url.slice(authority[0].length) : url
  const { file: pathname, postfix } = splitFileAndPostfix(pathAndQuery)
  const hashIndex = postfix.indexOf('#')
  const search = hashIndex < 0 ? postfix : postfix.slice(0, hashIndex)
  const hash = hashIndex < 0 ? undefined : postfix.slice(hashIndex)
  const searchParams = new URLSearchParams(search)

  if (authority) {
    const [, protocol, host] = authority
    const urlWithScheme = `vite://${host}`
    if (URL.canParse(urlWithScheme)) {
      const parsed = new URL(urlWithScheme)
      return {
        type: 'url',
        value: {
          protocol,
          hostname: parsed.hostname,
          username: parsed.username || undefined,
          password: parsed.password || undefined,
          port: parsed.port ? Number(parsed.port) : undefined,
          pathname,
          searchParams,
          hash,
        },
      }
    }
  } else if (!colonInFirstPathSegmentRE.test(pathname)) {
    return { type: 'url', value: { pathname, searchParams, hash } }
  }
  return { type: 'raw', value: url }
}

export function stringifyBuiltAssetSpecifier(
  specifier: BuiltAssetSpecifier,
): string {
  if (specifier.type === 'raw') return specifier.value
  const {
    protocol,
    username,
    password,
    hostname,
    port,
    pathname,
    searchParams,
    hash,
  }: UrlComponents = specifier.value
  let authority = ''
  if (hostname !== undefined) {
    const scheme = protocol ? `${protocol.replace(/:$/, '')}:` : ''
    const userinfo =
      username || password
        ? `${username ?? ''}${password ? `:${password}` : ''}@`
        : ''
    authority = `${scheme}//${userinfo}${hostname}${port === undefined ? '' : `:${port}`}`
  }
  const urlPath = pathname ?? ''
  const search = searchParams?.toString()
  return (
    authority +
    (authority && urlPath && !urlPath.startsWith('/') ? '/' : '') +
    urlPath +
    (search ? `?${search}` : '') +
    (hash ? `#${hash.replace(/^#/, '')}` : '')
  )
}

export function renderBuiltUrl(
  context: MinimalPluginContext,
  url: string,
  info: RenderBuiltUrlInfo,
  plugins: ReturnType<
    typeof getRenderBuiltUrlPlugins
  > = getRenderBuiltUrlPlugins(context.environment, info.type),
): string | undefined {
  if (!plugins.length) return
  const original = parseBuiltAssetSpecifier(url)
  const serialized = stringifyBuiltAssetSpecifier(original)
  const result = stringifyBuiltAssetSpecifier(
    runRenderBuiltUrlHooks(context, plugins, original, info),
  )
  return result === serialized ? url : result
}

export function encodeBuiltUrlPath(filename: string): string {
  return encodeURI(filename)
    .replaceAll('#', '%23')
    .replaceAll('?', '%3F')
    .replace(/!~%7B([\w$]{1,17})%7D~/g, '!~{$1}~')
}

export function relativeBuiltUrl(filename: string, hostId: string): string {
  const relative = path.posix.relative(path.posix.dirname(hostId), filename)
  return relative.startsWith('../') ? relative : `./${relative}`
}

export function isRelativeBuiltUrl(url: string): boolean {
  return !url.startsWith('/') && !absoluteUrlRE.test(url)
}

export function toBuiltAssetUrl(
  environment: Environment,
  filename: string,
  postfix: string,
  hostId: string,
  toRelative: (filename: string, hostId: string) => string,
): string {
  const { base, consumer } = environment.config
  const relative = (base === '' || base === './') && consumer !== 'server'
  const pathname = encodeBuiltUrlPath(
    relative ? toRelative(filename, hostId) : filename,
  )
  return (relative ? pathname : joinUrlSegments(base, pathname)) + postfix
}

export function renderBuiltAssetUrl(
  context: MinimalPluginContext,
  filename: string,
  postfix: string,
  info: RenderBuiltUrlInfo,
  toRelative: (filename: string, hostId: string) => string,
): string | undefined {
  const plugins = getRenderBuiltUrlPlugins(context.environment, info.type)
  if (!plugins.length) return
  return renderBuiltUrl(
    context,
    toBuiltAssetUrl(
      context.environment,
      filename,
      postfix,
      info.hostId,
      toRelative,
    ),
    info,
    plugins,
  )
}
