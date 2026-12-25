import fs from 'node:fs'
import path from 'node:path'
import { cleanUrl } from '../../shared/utils'
import { getModuleWatchFiles } from '../build'
import type { Environment } from '../environment'
import type { PackageCache } from '../packages'
import { findNearestMainPackageData } from '../packages'
import type { Plugin } from '../plugin'
import { isInNodeModules, normalizePath, sortObjectKeys } from '../utils'
import { removedPureCssFilesCache } from './css'
import { removedHtmlEntryChunksCache } from './html'
import { getLiveWorkerBundles } from './worker'

export interface LicenseEntry {
  /**
   * Package name
   */
  name: string
  /**
   * Package version
   */
  version: string
  /**
   * SPDX license identifier (from package.json "license" field)
   */
  identifier?: string
  /**
   * License file text
   */
  text?: string
}

export interface LicenseOptions {
  /**
   * The output file name of the license file relative to the output directory.
   * Specify a path that ends with `.json` to output the raw JSON metadata.
   *
   * @default '.vite/license.md'
   */
  fileName: string
}

const licenseConfigDefaults = Object.freeze({
  fileName: '.vite/license.md',
} satisfies LicenseOptions)

// https://github.com/npm/npm-packlist/blob/53b2a4f42b7fef0f63e8f26a3ea4692e23a58fed/lib/index.js#L284-L286
const licenseFiles = [/^license/i, /^licence/i, /^copying/i]

export function licensePlugin(): Plugin {
  return {
    name: 'vite:license',

    applyToEnvironment(environment) {
      return environment.config.build.license !== false
    },

    generateBundle(_, bundle) {
      const licenseOption = this.environment.config.build.license
      const config = this.environment.getTopLevelConfig()

      const packageCache: PackageCache = new Map()
      // Track license via a key to its license entry.
      // A key consists of "name@version" of a package.
      const licenses: Record<string, LicenseEntry> = {}
      const checkedPaths = new Set<string>()

      const addLicenseFromPath = (rawPath: string) => {
        if (rawPath.startsWith('\0')) return
        const filePath = normalizePath(cleanUrl(rawPath))
        if (!isInNodeModules(filePath) || checkedPaths.has(filePath)) return
        checkedPaths.add(filePath)

        // Find the dependency package.json
        const dir = fs
          .statSync(filePath, { throwIfNoEntry: false })
          ?.isDirectory()
          ? filePath
          : path.dirname(filePath)
        const pkgData = findNearestMainPackageData(dir, packageCache)
        if (!pkgData) return

        // Grab the package.json keys and check if already exists in the licenses
        // oxlint-disable-next-line typescript/no-useless-default-assignment -- version might be actually missing
        const { name, version = '0.0.0', license } = pkgData.data
        const key = `${name}@${version}`
        if (licenses[key]) return

        // If not, create a new license entry
        const entry: LicenseEntry = { name, version }
        if (license) {
          entry.identifier = license.trim()
        }
        const licenseFile = findLicenseFile(pkgData.dir)
        if (licenseFile) {
          entry.text = fs.readFileSync(licenseFile, 'utf-8').trim()
        }
        licenses[key] = entry
      }

      const collectFromModuleIds = (
        environment: Environment,
        moduleIds: Iterable<string>,
      ) => {
        for (const moduleId of moduleIds) {
          addLicenseFromPath(moduleId)
          for (const watchedFile of getModuleWatchFiles(
            environment,
            moduleId,
          )) {
            addLicenseFromPath(watchedFile)
          }
        }
      }

      const liveModuleIds = new Set<string>()
      for (const file in bundle) {
        const chunk = bundle[file]
        if (chunk.type === 'asset') {
          for (const originalFileName of chunk.originalFileNames) {
            addLicenseFromPath(path.resolve(config.root, originalFileName))
          }
          continue
        }

        for (const moduleId of chunk.moduleIds) {
          liveModuleIds.add(moduleId)
        }
      }

      addChunkModuleIds(
        removedPureCssFilesCache.get(config)?.values(),
        liveModuleIds,
      )
      addChunkModuleIds(removedHtmlEntryChunksCache.get(config), liveModuleIds)

      collectFromModuleIds(this.environment, liveModuleIds)

      for (const workerBundle of getLiveWorkerBundles(
        this.environment,
        liveModuleIds,
      )) {
        const workerConfig = workerBundle.environment.getTopLevelConfig()
        const workerModuleIds = new Set(workerBundle.moduleIds)
        addChunkModuleIds(
          removedPureCssFilesCache.get(workerConfig)?.values(),
          workerModuleIds,
        )
        collectFromModuleIds(workerBundle.environment, workerModuleIds)
        for (const originalFileName of workerBundle.assetOriginalFileNames) {
          addLicenseFromPath(path.resolve(workerConfig.root, originalFileName))
        }
      }

      const licenseEntries = Object.values(sortObjectKeys(licenses))
      const licenseOutputFileName =
        typeof licenseOption === 'object'
          ? licenseOption.fileName
          : licenseConfigDefaults.fileName

      // Emit as a JSON file
      if (licenseOutputFileName.endsWith('.json')) {
        this.emitFile({
          fileName: licenseOutputFileName,
          type: 'asset',
          source: JSON.stringify(licenseEntries, null, 2),
        })
        return
      }

      // Emit a license file as markdown
      const markdown = licenseEntryToMarkdown(licenseEntries)
      this.emitFile({
        fileName: licenseOutputFileName,
        type: 'asset',
        source: markdown,
      })
    },
  }
}

function licenseEntryToMarkdown(licenses: LicenseEntry[]) {
  if (licenses.length === 0) {
    return `\
# Licenses

The app does not bundle any dependencies with licenses.
`
  }

  let text = `\
# Licenses

The app bundles dependencies which contain the following licenses:
`
  for (const license of licenses) {
    const nameAndVersionText = `${license.name} - ${license.version}`
    const identifierText = license.identifier ? ` (${license.identifier})` : ''

    text += `\n## ${nameAndVersionText}${identifierText}\n`
    if (license.text) {
      text += `\n${license.text}\n`
    }
  }
  return text
}

function addChunkModuleIds(
  chunks: Iterable<{ moduleIds: string[] }> | undefined,
  target: Set<string>,
): void {
  if (!chunks) return
  for (const chunk of chunks) {
    for (const moduleId of chunk.moduleIds) {
      target.add(moduleId)
    }
  }
}

function findLicenseFile(pkgDir: string) {
  const files = fs.readdirSync(pkgDir, { withFileTypes: true })
  const matchedFile = files.find(
    (file) => file.isFile() && licenseFiles.some((re) => re.test(file.name)),
  )
  if (matchedFile) {
    return path.join(pkgDir, matchedFile.name)
  }
}
