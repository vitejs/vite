import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, test } from 'vitest'
import { PartialEnvironment } from '../baseEnvironment'
import { resolveConfig } from '../config'
import type { Environment } from '../environment'
import { createIsConfiguredAsExternal, shouldExternalize } from '../external'

describe('createIsConfiguredAsExternal', () => {
  test('default', async () => {
    const isExternal = await createIsExternal()
    expect(isExternal('@vitejs/cjs-ssr-dep')).toBe(false)
  })

  test('force external', async () => {
    const isExternal = await createIsExternal(true)
    expect(isExternal('@vitejs/cjs-ssr-dep')).toBe(true)
  })
})

async function createIsExternal(external?: true) {
  const resolvedConfig = await resolveConfig(
    {
      configFile: false,
      root: fileURLToPath(new URL('./', import.meta.url)),
      resolve: { external },
    },
    'serve',
  )
  const environment = new PartialEnvironment('ssr', resolvedConfig)
  return createIsConfiguredAsExternal(environment)
}

// Fixture where `lib` (bundled via noExternal) depends on its own nested
// copy of `devalue`, while the project root has a different copy (#24218).
const nestedDepFixture = fileURLToPath(
  new URL('./fixtures/ssr-external-nested-dep', import.meta.url),
)
const nestedDepLibImporter = join(nestedDepFixture, 'node_modules/lib/index.js')
const nestedDepRootImporter = join(nestedDepFixture, 'entry.js')

describe('shouldExternalize with a nested dependency copy (#24218)', () => {
  async function createShouldExternalize(command: 'serve' | 'build') {
    const resolvedConfig = await resolveConfig(
      {
        configFile: false,
        root: nestedDepFixture,
        // In build mode the ssr environment is only created when it is
        // configured, so declare it explicitly.
        environments: command === 'build' ? { ssr: {} } : undefined,
        resolve: { noExternal: ['lib'] },
      },
      command,
    )
    const environment = new PartialEnvironment('ssr', resolvedConfig)
    return (id: string, importer?: string) =>
      shouldExternalize(environment as Environment, id, importer)
  }

  test('build: the root importer externalizes the root copy', async () => {
    const isExternal = await createShouldExternalize('build')
    expect(isExternal('devalue', nestedDepRootImporter)).toBe(true)
  })

  test('build: the nested importer bundles its own copy', async () => {
    const isExternal = await createShouldExternalize('build')
    expect(isExternal('devalue', nestedDepLibImporter)).toBe(false)
  })

  test('build: the decision is per importer, not cached by specifier', async () => {
    const isExternal = await createShouldExternalize('build')
    // Root first, then nested: the nested call must not reuse the root's
    // cached decision.
    expect(isExternal('devalue', nestedDepRootImporter)).toBe(true)
    expect(isExternal('devalue', nestedDepLibImporter)).toBe(false)

    // And the other order: the root call must not reuse the nested one.
    const isExternal2 = await createShouldExternalize('build')
    expect(isExternal2('devalue', nestedDepLibImporter)).toBe(false)
    expect(isExternal2('devalue', nestedDepRootImporter)).toBe(true)
  })

  test('serve: both importers still externalize', async () => {
    // In dev the externalized specifier still resolves from the importer
    // at runtime, so externalizing stays correct there.
    const isExternal = await createShouldExternalize('serve')
    expect(isExternal('devalue', nestedDepRootImporter)).toBe(true)
    expect(isExternal('devalue', nestedDepLibImporter)).toBe(true)
  })
})
