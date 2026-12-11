import type { MinimalPluginContext } from 'rolldown'
import type { BuildEnvironment } from './build'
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

export function getRenderBuiltUrlPlugins({
  environment,
}: MinimalPluginContext): readonly PluginWithRequiredHook<'renderBuiltUrl'>[] {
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
  return plugins
}

export function runRenderBuiltUrlHooks(
  context: MinimalPluginContext,
  plugins: readonly PluginWithRequiredHook<'renderBuiltUrl'>[],
  specifier: BuiltAssetSpecifier,
  info: RenderBuiltUrlInfo,
): BuiltAssetSpecifier {
  for (const { renderBuiltUrl } of plugins) {
    const types =
      typeof renderBuiltUrl === 'object' && renderBuiltUrl.filter?.type
    if (types && !types.includes(info.type)) continue
    specifier = getHookHandler(renderBuiltUrl).call(
      context as ThisParameterType<RenderBuiltUrlHook>,
      specifier,
      info,
    )
  }
  return specifier
}
