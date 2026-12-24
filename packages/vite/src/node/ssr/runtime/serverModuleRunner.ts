import { existsSync, readFileSync } from 'node:fs'
import { ModuleRunner, createNodeImportMeta } from 'vite/module-runner'
import type {
  ModuleEvaluator,
  ModuleRunnerHmr,
  ModuleRunnerOptions,
} from 'vite/module-runner'
import type { HotPayload } from '#types/hmrPayload'
import type { ModuleRunnerTransport } from '../../../shared/moduleRunnerTransport'
import type { DevEnvironment } from '../../server/environment'
import type {
  HotChannelClient,
  NormalizedServerHotChannel,
} from '../../server/hmr'

/**
 * @experimental
 */
export interface ServerModuleRunnerOptions extends Omit<
  ModuleRunnerOptions,
  'root' | 'fetchModule' | 'hmr' | 'transport'
> {
  /**
   * Disable HMR or configure HMR logger.
   */
  hmr?:
    | false
    | {
        logger?: ModuleRunnerHmr['logger']
      }
  /**
   * Provide a custom module evaluator. This controls how the code is executed.
   */
  evaluator?: ModuleEvaluator
}

function createHMROptions(
  environment: DevEnvironment,
  options: ServerModuleRunnerOptions,
) {
  if (environment.config.server.hmr === false || options.hmr === false) {
    return false
  }
  if (!('api' in environment.hot)) return false

  const defaultLogger: ModuleRunnerHmr['logger'] = {
    debug: (...msg) =>
      environment.logger.info(msg.join(' '), {
        timestamp: true,
      }),
    error: (err) =>
      environment.logger.error(
        err instanceof Error ? err.message : String(err),
        { timestamp: true },
      ),
  }

  return {
    logger: options.hmr?.logger ?? defaultLogger,
    partialAccept: environment.config.experimental.hmrPartialAccept,
  }
}

const prepareStackTrace = {
  retrieveFile(id: string) {
    if (existsSync(id)) {
      return readFileSync(id, 'utf-8')
    }
  },
}

function resolveSourceMapOptions(
  environment: DevEnvironment,
  options: ServerModuleRunnerOptions,
) {
  if (options.sourcemapInterceptor != null) {
    if (options.sourcemapInterceptor === 'prepareStackTrace') {
      return prepareStackTrace
    }
    if (typeof options.sourcemapInterceptor === 'object') {
      return { ...prepareStackTrace, ...options.sourcemapInterceptor }
    }
    return options.sourcemapInterceptor
  }
  // Node's own source map support reads the map from the evaluated code,
  // which only has it when `dev.sourcemapForDebugger` is enabled
  if (
    environment.config.dev.sourcemapForDebugger &&
    typeof process !== 'undefined' &&
    'setSourceMapsEnabled' in process
  ) {
    return 'node'
  }
  return prepareStackTrace
}

export const createServerModuleRunnerTransport = (options: {
  channel: NormalizedServerHotChannel
}): ModuleRunnerTransport => {
  const hmrClient: HotChannelClient = {
    send: (payload: HotPayload) => {
      if (
        payload.type !== 'custom' &&
        payload.type !== 'update' &&
        payload.type !== 'bundled-dev-update' &&
        payload.type !== 'bundled-dev-state' &&
        payload.type !== 'full-reload'
      ) {
        throw new Error(
          `Cannot send events of type '${payload.type}' from the client to the server.`,
        )
      }
      options.channel.send(payload)
    },
  }

  let handler: ((data: HotPayload) => void) | undefined

  return {
    connect({ onMessage }) {
      options.channel.api!.outsideEmitter.on('send', onMessage)
      options.channel.api!.innerEmitter.emit(
        'vite:client:connect',
        undefined,
        hmrClient,
      )
      onMessage({ type: 'connected' })
      handler = onMessage
    },
    disconnect() {
      if (handler) {
        options.channel.api!.outsideEmitter.off('send', handler)
      }
      options.channel.api!.innerEmitter.emit(
        'vite:client:disconnect',
        undefined,
        hmrClient,
      )
    },
    send(payload) {
      if (payload.type !== 'custom') {
        throw new Error(
          'Cannot send non-custom events from the server to the client.',
        )
      }
      options.channel.api!.innerEmitter.emit(
        payload.event,
        payload.data,
        hmrClient,
      )
    },
  }
}

/**
 * Create an instance of the Vite SSR runtime that support HMR.
 * @experimental
 */
export function createServerModuleRunner(
  environment: DevEnvironment,
  options: ServerModuleRunnerOptions = {},
): ModuleRunner {
  const hmr = createHMROptions(environment, options)
  return new ModuleRunner(
    {
      rolldownRuntime: environment.config.isBundled,
      ...options,
      transport: createServerModuleRunnerTransport({
        channel: environment.hot as NormalizedServerHotChannel,
      }),
      hmr,
      createImportMeta: createNodeImportMeta,
      sourcemapInterceptor: resolveSourceMapOptions(environment, options),
    },
    options.evaluator,
  )
}

export interface ServerModuleRunnerFactoryOptions<E extends DevEnvironment> {
  runner?: (environment: E, options?: ServerModuleRunnerOptions) => ModuleRunner
  runnerOptions?: ServerModuleRunnerOptions
}
