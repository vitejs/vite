import { dataToEsm } from '@rollup/pluginutils'
import * as mrmime from 'mrmime'
import { cleanUrl } from '../../shared/utils'
import type { ResolvedConfig } from '../config'
import type { Plugin } from '../plugin'
import type { ViteDevServer } from '../server'
import { getModuleTypeFromId, isOxcModuleType } from '../server/moduleType'
import { createFilter, stripBomTag } from '../utils'
import {
  type OxcOptions,
  createExplicitExcludeMatcher,
  runOxcTransform,
} from './oxc'

/**
 * Lowers modules with non-JS `moduleType`s into JS during unbundled dev,
 * mirroring Rolldown's built-in module type handling in bundled modes.
 */
export function moduleTypeTransformPlugin(config: ResolvedConfig): Plugin {
  const oxcOptions =
    config.oxc !== false ? (config.oxc as OxcOptions) : undefined
  const isExplicitlyExcluded = oxcOptions
    ? createExplicitExcludeMatcher(oxcOptions.exclude, config.root)
    : undefined
  const jsxRefreshFilter =
    oxcOptions && (oxcOptions.jsxRefreshInclude || oxcOptions.jsxRefreshExclude)
      ? createFilter(oxcOptions.jsxRefreshInclude, oxcOptions.jsxRefreshExclude)
      : undefined
  const oxcTransformOptions = oxcOptions
    ? (() => {
        const {
          jsxInject: _jsxInject,
          include: _include,
          exclude: _exclude,
          jsxRefreshInclude: _jsxRefreshInclude,
          jsxRefreshExclude: _jsxRefreshExclude,
          ...rest
        } = oxcOptions
        return rest
      })()
    : undefined

  let server: ViteDevServer | undefined

  return {
    name: 'vite:module-type',
    applyToEnvironment(environment) {
      return !environment.config.isBundled
    },
    configureServer(_server) {
      server = _server
    },
    transform: {
      filter: {
        moduleType: [
          'json',
          'text',
          'base64',
          'dataurl',
          'binary',
          'bytes',
          'empty',
          'ts',
          'tsx',
          'jsx',
        ],
      },
      async handler(code, _id, { rawId: id, attributes, moduleType }) {
        switch (moduleType) {
          case 'json': {
            const source = stripBomTag(code)
            const namedExports =
              config.json.namedExports !== false && attributes.type !== 'json'
            const isNamedExports =
              namedExports && source.trimStart().startsWith('{')
            const isStringify =
              config.json.stringify !== false &&
              (config.json.stringify === true || source.length > 10_000)
            const parsed = JSON.parse(source)
            if (
              !isNamedExports &&
              (isStringify || attributes.type === 'json')
            ) {
              return {
                code: `export default /*#__PURE__*/ JSON.parse(${JSON.stringify(source)})`,
                map: { mappings: '' },
                moduleType: 'js',
              }
            }
            return {
              code: dataToEsm(parsed, {
                preferConst: true,
                namedExports,
              }),
              map: { mappings: '' },
              moduleType: 'js',
            }
          }
          case 'text':
            return {
              code: `export default ${JSON.stringify(code)}`,
              map: { mappings: '' },
              moduleType: 'js',
            }
          case 'base64':
            return {
              code: `export default ${JSON.stringify(Buffer.from(code).toString('base64'))}`,
              map: { mappings: '' },
              moduleType: 'js',
            }
          case 'binary':
          case 'bytes':
            return {
              code: `export default Uint8Array.from(atob(${JSON.stringify(Buffer.from(code).toString('base64'))}), byte => byte.charCodeAt(0))`,
              map: { mappings: '' },
              moduleType: 'js',
            }
          case 'dataurl': {
            const mimeType = mrmime.lookup(cleanUrl(id)) || 'text/plain'
            return {
              code: `export default ${JSON.stringify(`data:${mimeType};charset=utf-8,${encodeURIComponent(code)}`)}`,
              map: { mappings: '' },
              moduleType: 'js',
            }
          }
          case 'empty':
            return {
              code: '',
              map: { mappings: '' },
              moduleType: 'js',
            }
          case 'ts':
          case 'tsx':
          case 'jsx': {
            if (
              !oxcOptions ||
              !oxcTransformOptions ||
              !isOxcModuleType(moduleType)
            ) {
              return
            }
            if (oxcOptions.jsx === 'preserve' && moduleType === 'jsx') {
              return
            }
            if (
              isExplicitlyExcluded?.(id) ||
              isExplicitlyExcluded?.(cleanUrl(id))
            ) {
              return
            }
            if (
              oxcOptions.include !== undefined &&
              getModuleTypeFromId(id) === moduleType
            ) {
              return
            }
            return runOxcTransform(
              this,
              code,
              id,
              oxcTransformOptions,
              moduleType,
              oxcOptions.jsxInject,
              jsxRefreshFilter,
              config,
              server?.watcher,
            )
          }
        }
      },
    },
  }
}
