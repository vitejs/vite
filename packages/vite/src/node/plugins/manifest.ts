import path from 'node:path'
import type { OutputChunk, RenderedChunk } from 'rolldown'
import { viteManifestPlugin as nativeManifestPlugin } from 'rolldown/experimental'
import { type Environment, perEnvironmentPlugin } from '..'
import { isWindows, slash } from '../../shared/utils'
import type { BuildEnvironment } from '../build'
import { perEnvironmentState } from '../environment'
import type { Plugin } from '../plugin'
import { normalizePath } from '../utils'
import { cssEntriesMap } from './asset'
import { getWorkerManifest } from './worker'

const endsWithJSRE = /\.[cm]?js$/

export type Manifest = Record<string, ManifestChunk>

export interface ManifestChunk {
  /**
   * The input file name of this chunk / asset if known
   */
  src?: string
  /**
   * The output file name of this chunk / asset
   */
  file: string
  /**
   * The list of CSS files imported by this chunk
   */
  css?: string[]
  /**
   * The list of asset files imported by this chunk, excluding CSS files
   */
  assets?: string[]
  /**
   * Whether this chunk or asset is an entry point
   */
  isEntry?: boolean
  /**
   * The name of this chunk / asset if known
   */
  name?: string
  // names field is deprecated (removed from types, but still emitted for backward compatibility)
  /**
   * Whether this chunk is a dynamic entry point
   *
   * This field is only present in JS chunks.
   */
  isDynamicEntry?: boolean
  /**
   * Whether this chunk belongs to a web worker bundle.
   */
  isWorker?: boolean
  /**
   * Whether this chunk is the entry point of a web worker bundle.
   */
  isWorkerEntry?: boolean
  /**
   * The list of statically imported chunks by this chunk
   *
   * The values are the keys of the manifest. This field is only present in JS chunks.
   */
  imports?: string[]
  /**
   * The list of dynamically imported chunks by this chunk
   *
   * The values are the keys of the manifest. This field is only present in JS chunks.
   */
  dynamicImports?: string[]
}

export function manifestPlugin(): Plugin {
  const getState = perEnvironmentState(() => {
    return {
      manifest: {} as Manifest,
      outputCount: 0,
      reset() {
        this.manifest = {}
        this.outputCount = 0
      },
    }
  })

  return perEnvironmentPlugin('native:manifest', (environment) => {
    const root = environment.config.root
    const outPath =
      typeof environment.config.build.manifest === 'string'
        ? environment.config.build.manifest
        : '.vite/manifest.json'

    const envs: Record<string, Environment> = {}
    function getChunkName(chunk: OutputChunk) {
      return (
        getChunkOriginalFileName(chunk, root, false) ??
        `_${path.basename(chunk.fileName)}`
      )
    }

    return [
      {
        name: 'native:manifest-envs',
        buildStart() {
          envs[environment.name] = this.environment
        },
      },
      nativeManifestPlugin({
        root,
        outPath,
        keepVirtualIds: true,
        isOutputOptionsForLegacyChunks:
          environment.config.isOutputOptionsForLegacyChunks,
        cssEntries() {
          return Object.fromEntries(
            [...cssEntriesMap.get(envs[environment.name])!.values()].map(
              ({ name, referenceId }) => {
                return [referenceId, name]
              },
            ),
          )
        },
      }),
      {
        name: 'native:manifest-compatible',
        generateBundle(_, bundle) {
          const asset = bundle[outPath]
          if (asset.type === 'asset') {
            let manifest: Manifest | undefined
            for (const output of Object.values(bundle)) {
              const importedCss = output.viteMetadata?.importedCss
              const importedAssets = output.viteMetadata?.importedAssets
              if (!importedCss?.size && !importedAssets?.size) continue
              manifest ??= JSON.parse(asset.source.toString()) as Manifest
              if (output.type === 'chunk') {
                const item = manifest[getChunkName(output)]
                if (!item) continue
                if (importedCss?.size) {
                  item.css = [...importedCss]
                }
                if (importedAssets?.size) {
                  item.assets = [...importedAssets]
                }
              } else if (output.type === 'asset' && output.names.length > 0) {
                // Add every unique asset to the manifest, keyed by its original name
                const keys =
                  output.originalFileNames.length > 0
                    ? output.originalFileNames
                    : [`_${path.basename(output.fileName)}`]

                for (const key of keys) {
                  const item = manifest[key]
                  if (!item) continue
                  if (!(item.file && endsWithJSRE.test(item.file))) {
                    if (importedCss?.size) {
                      item.css = [...importedCss]
                    }
                    if (importedAssets?.size) {
                      item.assets = [...importedAssets]
                    }
                  }
                }
              }
            }

            const workerManifest = getWorkerManifest(this.environment)
            if (workerManifest) {
              manifest ??= JSON.parse(asset.source.toString()) as Manifest
              Object.assign(manifest, workerManifest)
            }

            const environment = this.environment as BuildEnvironment
            // The manifest is always computed and stored on
            // `environment.manifest`. The `build.manifest` option only controls
            // whether the manifest file is written to disk.
            const emitManifestFile = !!environment.config.build.manifest
            const finalize = (finalManifest: Manifest) => {
              environment.manifest = finalManifest
              if (emitManifestFile) {
                asset.source = JSON.stringify(finalManifest, undefined, 2)
              } else {
                delete bundle[outPath]
              }
            }

            const output = this.environment.config.build.rolldownOptions.output
            const outputLength = Array.isArray(output) ? output.length : 1
            if (outputLength === 1) {
              finalize(manifest ?? JSON.parse(asset.source.toString()))
              return
            }

            const state = getState(this)
            state.outputCount++
            state.manifest = Object.assign(
              state.manifest,
              manifest ?? JSON.parse(asset.source.toString()),
            )
            if (state.outputCount >= outputLength) {
              finalize(state.manifest)
              state.reset()
            } else {
              delete bundle[outPath]
            }
          }
        },
      },
    ]
  })
}

export function getChunkOriginalFileName(
  chunk: OutputChunk | RenderedChunk,
  root: string,
  isLegacy: boolean,
): string | undefined {
  const id = chunk.facadeModuleId
  if (id) {
    // Relativizing a virtual id would resolve it against the process cwd.
    let name = id.startsWith('\0')
      ? isWindows
        ? slash(id)
        : id
      : normalizePath(path.relative(root, id))
    if (isLegacy && !chunk.name.includes('-legacy')) {
      const ext = path.extname(name)
      const endPos = ext.length !== 0 ? -ext.length : undefined
      name = `${name.slice(0, endPos)}-legacy${ext}`
    }
    return name.replace(/\0/g, '')
  }
}
