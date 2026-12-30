import fs from 'node:fs'
import path from 'node:path'
import { Worker } from 'node:worker_threads'
import { TraceMap, originalPositionFor } from '@jridgewell/trace-mapping'
import type { DevRuntime } from 'rolldown/experimental/runtime'
import type { FetchResult } from 'vite/module-runner'
import {
  type MockInstance,
  afterEach,
  beforeEach,
  describe,
  expect,
  vi,
} from 'vitest'
import type { ModuleRunner } from '../../../../module-runner'
import { BUNDLED_DEV_HMR_PATCH_FILENAME } from '../../../../shared/constants'
import type { ViteFetchResult } from '../../../../shared/invokeMethods'
import { promiseWithResolvers } from '../../../../shared/utils'
import type { BundledDev } from '../../../server/bundledDev'
import type { DevEnvironment } from '../../../server/environment'
import { numberToPos } from '../../../utils'
import * as ssrTransformModule from '../../ssrTransform'
import {
  type BundledDevControl,
  bundledDevTest as it,
} from './bundledDevHarness'

describe('a runner pulls updates', () => {
  it.override('files', {
    'main.js': `export { value } from './dep.js'\nimport.meta.hot.accept()\n`,
    'dep.js': `export const value = 'old'\n`,
  })

  it('pulls an update that was pushed before it fetched its entry', async ({
    runner,
    bundled,
  }) => {
    const entry = bundled.holdFetch((url) => url === '/main.js')
    const imported = runner.import('/main.js')
    await entry.reached

    // the held result is the entry from before the edit
    const push = await bundled.edit('dep.js', `export const value = 'new'\n`)
    entry.release()
    const main = await imported

    expect(main.value).toBe('new')
    const pulls = bundled.pulls()
    expect(Number(pulls[0].get('g'))).toBeLessThan(push.gen)

    // the update was applied, so nothing is missed any more
    await runner._bundledDevHmrClient!.catchUpMissedUpdates()
    expect(bundled.pulls()).toHaveLength(pulls.length)
    expect(bundled.reloadNeeded()).toStrictEqual([])
  })
})

describe('the shared client on real updates', () => {
  // the accept callback writes into log.js, which no update runs again
  const selfAccepting = (value: string) =>
    `import { log } from './log.js'\n` +
    `export const value = '${value}'\n` +
    `import.meta.hot.accept((mod) => log.push(mod.value))\n`

  describe('updates and catch-ups', () => {
    it.override('files', {
      'main.js': `import './dep.js'\nimport './other.js'\nexport { log } from './log.js'\n`,
      'log.js': `export const log = []\n`,
      'dep.js': selfAccepting('dep 1'),
      'other.js': selfAccepting('other 1'),
    })

    it('pulls the code of an update and applies it', async ({
      runner,
      bundled,
    }) => {
      const { log } = await runner.import('/main.js')

      const push = await bundled.edit('dep.js', selfAccepting('dep 2'))
      await bundled.settle()

      const pulls = bundled.pulls()
      expect(pulls).toHaveLength(1)
      expect(Number(pulls[0].get('s'))).toBe(bundled.runtime().epoch)
      expect(Number(pulls[0].get('g'))).toBe(push.gen)
      expect(log).toStrictEqual(['dep 2'])
      expect(bundled.runtime().appliedGen).toBe(push.gen)
      expect(bundled.reloadNeeded()).toStrictEqual([])
    })

    it('drops the factory of an earlier update when the module changes again', async ({
      runner,
      bundled,
    }) => {
      const { log } = await runner.import('/main.js')
      await bundled.edit('dep.js', selfAccepting('dep 2'))
      await bundled.settle()
      // the runner holds the factory that the first update pulled
      const runtime = bundled.runtime()
      const depId = [...runtime.moduleCache.keys()].find((id) =>
        id.endsWith('/dep.js'),
      )!
      expect(runtime.hasFactory(depId)).toBe(true)

      const push = await bundled.edit('dep.js', selfAccepting('dep 3'))
      await bundled.settle()

      const pulls = bundled.pulls()
      expect(pulls).toHaveLength(2)
      expect(Number(pulls[1].get('g'))).toBe(push.gen)
      expect(log).toStrictEqual(['dep 2', 'dep 3'])
      expect(bundled.reloadNeeded()).toStrictEqual([])
    })

    it('walks again with the changes of a catch-up', async ({
      runner,
      bundled,
    }) => {
      const { log } = await runner.import('/main.js')

      const firstPull = bundled.holdPull(() => true, 'render-later')
      await bundled.edit('dep.js', selfAccepting('dep 2'))
      await firstPull.reached

      // `other.js` changes while the pull for `dep.js` waits, and its push is
      // late: only the catch-up in the answer can tell the client
      const pushes = bundled.holdPushes()
      const otherPush = await bundled.edit('other.js', selfAccepting('other 2'))
      firstPull.release()
      await bundled.settle()

      const pulls = bundled.pulls()
      expect(pulls).toHaveLength(2)
      expect(Number(pulls[1].get('g'))).toBe(otherPush.gen)
      expect(log).toStrictEqual(['dep 2', 'other 2'])

      // the late push brings nothing new
      pushes.deliver(await pushes.next())
      await bundled.settle()
      expect(bundled.pulls()).toHaveLength(2)
      expect(log).toHaveLength(2)
      expect(bundled.reloadNeeded()).toStrictEqual([])
    })

    it('only marks modules stale for an update a catch-up already applied', async ({
      runner,
      bundled,
    }) => {
      const { log } = await runner.import('/main.js')

      const firstPull = bundled.holdPull(() => true, 'render-later')
      await bundled.edit('dep.js', selfAccepting('dep 2'))
      await firstPull.reached

      // `dep.js` changes again while its pull waits, and the push is late
      const pushes = bundled.holdPushes()
      const latePush = await bundled.edit('dep.js', selfAccepting('dep 3'))
      firstPull.release()
      await bundled.settle()
      expect(log).toStrictEqual(['dep 3'])
      expect(bundled.runtime().appliedGen).toBe(latePush.gen)

      pushes.deliver(latePush)
      await bundled.settle()
      expect(bundled.pulls()).toHaveLength(1)
      expect(log).toStrictEqual(['dep 3'])
      // the factory from the catch-up is as new as the push, so it stays
      const runtime = bundled.runtime()
      const depId = [...runtime.moduleCache.keys()].find((id) =>
        id.endsWith('/dep.js'),
      )!
      expect(runtime.hasFactory(depId)).toBe(true)
      expect(bundled.reloadNeeded()).toStrictEqual([])
    })

    it('catches up with a push that went out before it connected', async ({
      runner,
      bundled,
    }) => {
      await runner.import('/main.js')
      const missed = await bundled.edit('dep.js', selfAccepting('dep 2'))
      await bundled.settle()
      await runner.close()

      // this runner connects after the push of `dep.js`, and its entry is
      // still the output from before that edit
      const late = bundled.openRunner()
      const { log } = await late.import('/main.js')
      await bundled.settle(late)
      expect(log).toStrictEqual(['dep 2'])
      expect(bundled.runtime(late).knownGen).toBe(missed.gen)

      const push = await bundled.edit('other.js', selfAccepting('other 2'))
      await bundled.settle(late)
      expect(log).toStrictEqual(['dep 2', 'other 2'])
      expect(bundled.runtime(late).knownGen).toBe(push.gen)
      expect(bundled.runtime(late).appliedGen).toBe(push.gen)
      expect(bundled.reloadNeeded()).toStrictEqual([])
    })
  })

  describe('edits during the pulls of an update', () => {
    it.override('files', {
      'main.js': `import './a.js'\nimport './b.js'\nimport './c.js'\nexport { log } from './log.js'\n`,
      'log.js': `export const log = []\n`,
      'a.js': selfAccepting('a 1'),
      'b.js': selfAccepting('b 1'),
      'c.js': selfAccepting('c 1'),
    })

    it('keeps walking while each pull brings a newer edit', async ({
      runner,
      bundled,
    }) => {
      const { log } = await runner.import('/main.js')

      const firstPull = bundled.holdPull(() => true, 'render-later')
      await bundled.edit('a.js', selfAccepting('a 2'))
      await firstPull.reached

      // the pushes are late, so only the catch-up in a pull's answer has the edits
      const pushes = bundled.holdPushes()
      const secondPull = bundled.holdPull(() => true, 'render-later')
      await bundled.edit('b.js', selfAccepting('b 2'))
      firstPull.release()
      await secondPull.reached
      await bundled.edit('c.js', selfAccepting('c 2'))
      secondPull.release()
      await bundled.settle()

      expect(log).toStrictEqual(['a 2', 'b 2', 'c 2'])
      expect(bundled.reloadNeeded()).toStrictEqual([])

      // the late pushes bring nothing new
      for (let i = 0; i < 2; i++) pushes.deliver(await pushes.next())
      await bundled.settle()
      expect(log).toHaveLength(3)
      expect(bundled.reloadNeeded()).toStrictEqual([])
    })
  })

  describe('hot contexts', () => {
    const versioned = (version: number) =>
      `import { log } from './log.js'\n` +
      `export const version = ${version}\n` +
      `import.meta.hot.data.runs = (import.meta.hot.data.runs ?? 0) + 1\n` +
      `export const runs = import.meta.hot.data.runs\n` +
      `export const disposedBy = import.meta.hot.data.disposedBy\n` +
      `import.meta.hot.dispose((data) => { data.disposedBy = version })\n` +
      'import.meta.hot.accept((mod) => log.push(`${version} -> ${mod.version}, run ${mod.runs}, disposed by ${mod.disposedBy}`))\n'
    it.override('files', {
      'main.js': `import './dep.js'\nexport { log } from './log.js'\n`,
      'log.js': `export const log = []\n`,
      'dep.js': versioned(1),
    })

    it('runs only the accept callback of the current version, and keeps the hot data', async ({
      runner,
      bundled,
    }) => {
      const { log } = await runner.import('/main.js')

      await bundled.edit('dep.js', versioned(2))
      await bundled.settle()
      await bundled.edit('dep.js', versioned(3))
      await bundled.settle()

      expect(log).toStrictEqual([
        '1 -> 2, run 2, disposed by 1',
        '2 -> 3, run 3, disposed by 2',
      ])
      expect(bundled.reloadNeeded()).toStrictEqual([])
    })
  })

  describe('lazy loads', () => {
    it.override('files', {
      'main.js':
        `import './dep.js'\nimport './app.js'\nexport { log } from './log.js'\n` +
        `export const loadRoute = () => import('./route.js')\n` +
        `export const loadLazy = () => import('./lazy.js')\n`,
      'log.js': `export const log = []\n`,
      'dep.js': selfAccepting('dep 1'),
      'route.js': `export const route = 'route'\n`,
      'app.js': `import './x.js'\nimport.meta.hot.accept()\n`,
      'x.js': `export const x = 1\n`,
      'lazy.js':
        `import { x } from './x.js'\nimport { log } from './log.js'\n` +
        `log.push(x)\nimport.meta.hot.accept()\n`,
    })

    it('applies the changes of a catch-up that came with a lazy load', async ({
      runner,
      bundled,
    }) => {
      const { log, loadRoute } = await runner.import('/main.js')

      // the push is late, so only the catch-up in the answer of the lazy load
      // can tell the client
      const pushes = bundled.holdPushes()
      const push = await bundled.edit('dep.js', selfAccepting('dep 2'))
      expect((await loadRoute()).route).toBe('route')
      await bundled.settle()

      const pulls = bundled.pulls()
      expect(pulls).toHaveLength(2)
      expect(pulls[0].has('l')).toBe(true)
      expect(Number(pulls[0].get('g'))).toBeLessThan(push.gen)
      expect(log).toStrictEqual(['dep 2'])
      expect(bundled.runtime().appliedGen).toBe(push.gen)

      // the catch-up already applied the change of the push, so the push
      // needs no pull
      pushes.deliver(push)
      await bundled.settle()
      expect(bundled.pulls()).toHaveLength(2)
      expect(log).toStrictEqual(['dep 2'])
      expect(bundled.reloadNeeded()).toStrictEqual([])
    })

    it('walks again when a module that imports the update ran during the pull', async ({
      runner,
      bundled,
    }) => {
      const { log, loadLazy } = await runner.import('/main.js')

      // the payload of `lazy.js` is rendered before the edit of `x.js`, and
      // `lazy.js` runs while the pull of the update waits
      const lazyPull = bundled.holdPull((query) => query.has('l'), 'render-now')
      const lazyLoaded = loadLazy()
      await lazyPull.reached
      const updatePull = bundled.holdPull(() => true, 'render-now')
      await bundled.edit('x.js', `export const x = 2\n`)
      await updatePull.reached
      lazyPull.release()
      await lazyLoaded
      expect(log).toStrictEqual([1])

      updatePull.release()
      await bundled.settle()
      expect(log).toStrictEqual([1, 2])
      expect(bundled.pulls().filter((query) => !query.has('l'))).toHaveLength(1)
      expect(bundled.reloadNeeded()).toStrictEqual([])
    })
  })

  describe('modules that did not run', () => {
    it.override('files', {
      'main.js':
        `export const loadRoute = () => import('./route.js')\n` +
        // a.cjs and b.cjs run only when this is called
        `export const loadA = () => require('./a.cjs')\n`,
      'a.cjs': `module.exports = require('./b.cjs')\n`,
      'b.cjs': `module.exports = { value: 1 }\n`,
      'route.js': `export const get = () => require('./dep.cjs').value\n`,
      'dep.cjs': `module.exports = { value: 1 }\n`,
    })

    it('ignores an update of modules the runner never ran', async ({
      runner,
      bundled,
    }) => {
      await runner.import('/main.js')

      // no module that ran imports b.cjs, so the client needs nothing of it
      const push = await bundled.edit(
        'b.cjs',
        `module.exports = { value: 2 }\n`,
      )
      await bundled.settle()

      expect(bundled.pulls()).toStrictEqual([])
      expect(bundled.runtime().appliedGen).toBe(push.gen)
      expect(bundled.reloadNeeded()).toStrictEqual([])
    })

    it('pulls a dropped factory of a module that did not run after the update', async ({
      runner,
      bundled,
    }) => {
      const { loadRoute } = await runner.import('/main.js')
      // the payload of route.js brings the factory of dep.cjs, which does not run
      const route = await loadRoute()
      const runtime = bundled.runtime()
      const depId = [...runtime.factories.keys()].find((id) =>
        id.endsWith('/dep.cjs'),
      )!
      expect(runtime.isExecuted(depId)).toBe(false)

      // the push drops that factory. A `require()` cannot wait for a pull, so
      // the client pulls the new factory at once and does not run it.
      await bundled.edit('dep.cjs', `module.exports = { value: 2 }\n`)
      await bundled.settle()
      expect(bundled.pulls()).toHaveLength(2)
      expect(runtime.hasFactory(depId)).toBe(true)
      expect(runtime.isExecuted(depId)).toBe(false)
      expect(bundled.reloadNeeded()).toStrictEqual([])
      expect(route.get()).toBe(2)
    })
  })

  describe('invalidate', () => {
    // main -> top -> a <-> b. top, a and b accept themselves, and a and b
    // call `invalidate()` in their accept callbacks.
    const invalidates = (name: string) =>
      `import { state } from './state.js'\n` +
      `export const value = '${name}'\n` +
      `import.meta.hot.accept(() => {\n` +
      // the limit ends the loop if the walk never sees where it started
      `  if (++state.invalidations <= 10) import.meta.hot.invalidate('test')\n` +
      `})\n`
    it.override('files', {
      'main.js': `import './top.js'\nexport { state } from './state.js'\n`,
      'state.js': `export const state = { invalidations: 0 }\n`,
      'top.js': `import './a.js'\nimport.meta.hot.accept()\n`,
      'a.js': `import './b.js'\n${invalidates('a')}`,
      'b.js': `import './a.js'\n${invalidates('b')}`,
    })

    it('requests a full reload when `invalidate()` calls come back to the module that started them', async ({
      runner,
      bundled,
    }) => {
      const { state } = await runner.import('/main.js')

      await bundled.edit('b.js', `import './a.js'\n${invalidates('b 2')}`)
      await bundled.settle()

      // b, then a, then the walk from a's importers reaches b again
      expect(state.invalidations).toBe(2)
      expect(bundled.reloadNeeded()).toStrictEqual([
        expect.stringMatching(/^update propagated back to \S*\/b\.js,/),
      ])
    })
  })

  describe('a new edit during `invalidate()`', () => {
    // main -> mid -> dep. main accepts mid, and dep accepts itself. The accept
    // callback runs the code of the old dep, and calls `invalidate()` once.
    const dep = (value: string) =>
      `import { log } from './log.js'\n` +
      `export const value = '${value}'\n` +
      `import.meta.hot.accept((mod) => {\n` +
      `  log.push(mod.value)\n` +
      `  if (mod.value === 'dep 2') import.meta.hot.invalidate('mid reads dep')\n` +
      `})\n`
    it.override('files', {
      'main.js':
        `import { log } from './log.js'\nimport './mid.js'\nexport { log }\n` +
        `import.meta.hot.accept('./mid.js', (mod) => log.push(\`mid: \${mod.mid}\`))\n`,
      'log.js': `export const log = []\n`,
      'mid.js': `import { value } from './dep.js'\nexport const mid = value\n`,
      'dep.js': dep('dep 1'),
    })

    it('applies a new edit of the module that called `invalidate()` as a normal update', async ({
      runner,
      bundled,
    }) => {
      const { log } = await runner.import('/main.js')

      // the first pull brings dep 2, and the second is the pull of `invalidate()`
      const invalidatePull = bundled.holdPull(
        () => bundled.pulls().length === 2,
        'render-later',
      )
      await bundled.edit('dep.js', dep('dep 2'))
      await invalidatePull.reached
      const push = await bundled.edit('dep.js', dep('dep 3'))
      invalidatePull.release()
      await bundled.settle()

      // the catch-up in the answer brings dep 3, which is not walked as part
      // of the `invalidate()`, so it does not count as coming back to dep.
      expect(log).toStrictEqual(['dep 2', 'mid: dep 3', 'dep 3'])
      expect(bundled.runtime().appliedGen).toBe(push.gen)
      expect(bundled.reloadNeeded()).toStrictEqual([])
    })
  })
})

describe('the channel that in-process runners share', () => {
  it.override('files', {
    'main.js': `export { value } from './dep.js'\nimport.meta.hot.accept()\n`,
    'dep.js': `export const value = 'dep 1'\n`,
  })

  it('brings each push once to each of two runners', async ({
    runner,
    bundled,
  }) => {
    const second = bundled.openRunner()
    await runner.import('/main.js')
    await second.import('/main.js')

    await bundled.edit('dep.js', `export const value = 'dep 2'\n`)
    for (const each of [runner, second]) {
      await bundled.settle(each)
      expect(each._bundledDevHmrClient!.handlePush).toHaveBeenCalledOnce()
      expect((await each.import('/main.js')).value).toBe('dep 2')
    }
    expect(bundled.reloadNeeded()).toStrictEqual([])
  })

  it('brings a build error to the runner, and then the fix', async ({
    root,
    runner,
    bundled,
  }) => {
    await runner.import('/main.js')
    const logged = promiseWithResolvers<unknown>()
    vi.spyOn(runner.hmrClient!.logger, 'error').mockImplementation(
      logged.resolve,
    )

    fs.writeFileSync(path.join(root, 'dep.js'), 'export const value =\n')
    expect(await logged.promise).toContain('Build failed')

    await bundled.edit('dep.js', `export const value = 'dep 2'\n`)
    await bundled.settle()
    expect((await runner.import('/main.js')).value).toBe('dep 2')
  })
})

describe('payloads of a lazy import', () => {
  it.override('files', {
    'main.js': `export const load = () => import('./lazy.js')\n`,
    'lazy.js': `export const value = 'lazy'\n`,
  })
  const isLazy = (id: string) => id.endsWith('/lazy.js')

  it('a payload of an old runtime that lands after a full reload releases only its own sourcemap', async ({
    runner,
    bundled,
  }) => {
    const oldEntry = await runner.import('/main.js')
    const oldRuntime = bundled.runtime()

    const oldPull = bundled.holdPull((query) => query.has('l'), 'render-now')
    const oldLoad = oldEntry.load()
    await oldPull.reached
    await runner._resetBundledDevRuntime()

    const newEntry = await runner.import('/main.js')
    expect((await newEntry.load()).value).toBe('lazy')
    oldPull.release()
    expect((await oldLoad).value).toBe('lazy')

    // the old payload is fetched last, as its answer was held
    const [newPayload, oldPayload] = bundled.payloads()
    expect([...oldRuntime.factories.keys()]).toStrictEqual([
      expect.toSatisfy(isLazy),
    ])
    const maps = runner.evaluatedModules
    expect(maps.getModuleSourceMapById(oldPayload.id)).toBeNull()
    expect(maps.getModuleSourceMapById(newPayload.id)).not.toBeNull()
    expect([...runner['payloadModuleIds'].keys()]).toStrictEqual([
      newPayload.url,
    ])
  })

  it('releases the sourcemap of a payload whose factory a newer payload replaces during its import', async ({
    runner,
    bundled,
  }) => {
    const entry = await runner.import('/main.js')
    const runtime = bundled.runtime()

    // the first payload stops after it ran, before its import ends
    const olderRan = promiseWithResolvers<void>()
    const finishOlder = promiseWithResolvers<void>()
    const runInlinedModule = runner.evaluator.runInlinedModule.bind(
      runner.evaluator,
    )
    vi.spyOn(runner.evaluator, 'runInlinedModule').mockImplementation(
      async (context, code, module) => {
        await runInlinedModule(context, code, module)
        if (module.url === bundled.payloads()[0]?.url) {
          olderRan.resolve()
          await finishOlder.promise
        }
      },
    )
    const load = entry.load()
    await olderRan.promise
    const lazyId = [...runtime.factories.keys()].find(isLazy)!

    // the push stays held, so the newer payload brings the update in its
    // catch-up, with the new factory. The older factory never runs, so the
    // older payload has nothing left in the module cache.
    const pushes = bundled.holdPushes()
    const push = await bundled.edit('lazy.js', `export const value = 'new'\n`)
    await runtime.pullPatch(new Set(), new Set([lazyId]))
    expect(Number(bundled.pulls()[1].get('g'))).toBeLessThan(push.gen)
    finishOlder.resolve()
    expect((await load).value).toBe('new')
    pushes.drop(push)

    const [olderPayload, newerPayload] = bundled.payloads()
    const maps = runner.evaluatedModules
    expect(maps.getModuleSourceMapById(olderPayload.id)).toBeNull()
    expect(maps.getModuleSourceMapById(newerPayload.id)).not.toBeNull()
  })

  describe('without HMR', () => {
    it.override('runnerOptions', { hmr: false })

    it('starts again from the current output after a Reload answer', async ({
      runner,
      environment,
      bundled,
    }) => {
      const oldEntry = await runner.import('/main.js')
      const oldRuntime = bundled.runtime()

      bundled.answerReload('too old')
      await expect(oldEntry.load()).rejects.toThrow('full reload')
      expect(oldRuntime.reloadReason).toBe('too old')

      // no full reload comes without HMR, so the next import replaces the runtime
      const resetClient = vi.spyOn(environment.bundledDev!, 'resetClient')
      const newEntry = await runner.import('/main.js')
      const newRuntime = bundled.runtime()
      expect(newRuntime).not.toBe(oldRuntime)
      expect(resetClient).toHaveBeenCalledExactlyOnceWith()
      expect(newEntry).not.toBe(oldEntry)
      expect((await newEntry.load()).value).toBe('lazy')
      expect(newRuntime.reloadReason).toBeUndefined()
    })
  })
})

describe('hot contexts of a replaced runtime', () => {
  const lazy = (value: string) =>
    `import { log } from './log.js'\n` +
    `export const value = '${value}'\n` +
    `import.meta.hot.accept((mod) => log.push(mod.value))\n`
  // each runtime runs its own log.js, so a log shows whose callback ran
  it.override('files', {
    'main.js': `export const load = () => import('./lazy.js')\nexport { log } from './log.js'\n`,
    'log.js': `export const log = []\n`,
    'lazy.js': lazy('lazy 1'),
  })

  it('a module that an old runtime runs after a full reload keeps the callbacks of the new runtime', async ({
    runner,
    bundled,
  }) => {
    const oldEntry = await runner.import('/main.js')
    const oldPull = bundled.holdPull((query) => query.has('l'), 'render-now')
    const oldLoad = oldEntry.load()
    await oldPull.reached
    await runner._resetBundledDevRuntime()
    const newEntry = await runner.import('/main.js')
    await newEntry.load()
    oldPull.release()
    await oldLoad

    await bundled.edit('lazy.js', lazy('lazy 2'))
    await bundled.settle()

    expect(newEntry.log).toStrictEqual(['lazy 2'])
    expect(oldEntry.log).toStrictEqual([])
    expect(bundled.reloadNeeded()).toStrictEqual([])
  })
})

describe('closing a runner', () => {
  it.override('runnerOptions', {})
  it.override('files', {
    'main.js': `import './dep.js'\nimport.meta.hot.accept()\n`,
    'dep.js': `import.meta.hot.accept()\n`,
  })

  it('releases cached modules and hot contexts', async ({ runner }) => {
    await runner.import('/main.js')
    expect(runner['rolldownDevRuntime']!.moduleCache.size).toBeGreaterThan(0)
    expect(runner['moduleHotContexts'].size).toBeGreaterThan(0)

    await runner.close()

    expect(runner['rolldownDevRuntime']?.moduleCache.size ?? 0).toBe(0)
    expect(runner['moduleHotContexts'].size).toBe(0)
  })
})

describe('sourcemaps of payloads', () => {
  it.override('runnerOptions', { sourcemapInterceptor: 'prepareStackTrace' })
  // the lines of `crash` and `main` stay the same in each version
  const crashes = (message: string) =>
    `function crash(message: string) {\n` +
    `  throw new Error(message)\n` +
    `}\n` +
    `\n` +
    `export function main(): void {\n` +
    `  crash('${message}')\n` +
    `}\n` +
    `import.meta.hot.accept()\n`
  it.override('files', {
    'main.js':
      `import './other.js'\n` +
      `export const load = () => import('./has-error-deep.ts')\n`,
    'other.js': `export const value = 1\nimport.meta.hot.accept()\n`,
    'has-error-deep.ts': crashes('crash'),
  })

  it('keeps the map of a payload while a module it installed is installed or cached', async ({
    server,
    runner,
    bundled,
  }) => {
    const entry = await runner.import('/main.js')
    const mod = await entry.load()
    const [lazyPayload] = bundled.payloads()
    const maps = runner.evaluatedModules
    const crashFrame = () => {
      try {
        mod.main()
      } catch (error) {
        return (error as Error).stack!.split('\n')[1]
      }
    }
    expect(crashFrame()).toContain(
      `${server.config.root}/has-error-deep.ts:2:9`,
    )

    // a later payload that installs other modules keeps the map
    await bundled.edit(
      'other.js',
      `export const value = 2\nimport.meta.hot.accept()\n`,
    )
    await bundled.settle()
    expect(bundled.payloads()).toHaveLength(2)
    expect(crashFrame()).toContain(
      `${server.config.root}/has-error-deep.ts:2:9`,
    )
    expect(maps.getModuleSourceMapById(lazyPayload.id)).not.toBeNull()

    // The update's payload replaces the payload's only factory. The update
    // stops after that payload ran, while the old module is still cached.
    const runtime = bundled.runtime()
    const deepId = [...runtime.moduleCache.keys()].find((id) =>
      id.endsWith('/has-error-deep.ts'),
    )!
    const oldFactory = runtime.factories.get(deepId)
    const updateRan = promiseWithResolvers<void>()
    const finishUpdate = promiseWithResolvers<void>()
    const runInlinedModule = runner.evaluator.runInlinedModule.bind(
      runner.evaluator,
    )
    vi.spyOn(runner.evaluator, 'runInlinedModule').mockImplementation(
      async (context, code, module) => {
        await runInlinedModule(context, code, module)
        if (module.url === bundled.payloads()[2]?.url) {
          updateRan.resolve()
          await finishUpdate.promise
        }
      },
    )
    const edited = bundled.edit('has-error-deep.ts', crashes('crash 2'))
    await updateRan.promise
    expect(runtime.factories.get(deepId)).not.toBe(oldFactory)
    expect(runtime.isExecuted(deepId)).toBe(true)
    expect(maps.getModuleSourceMapById(lazyPayload.id)).not.toBeNull()

    // the update runs the module again, so the old module leaves the cache
    finishUpdate.resolve()
    await edited
    await bundled.settle()
    expect(bundled.payloads()).toHaveLength(3)
    expect(maps.getModuleSourceMapById(lazyPayload.id)).toBeNull()
    expect(bundled.reloadNeeded()).toStrictEqual([])
  })
})

describe('the generation of a pull', () => {
  it.override('files', {
    'main.js': `import './dep.js'\n`,
    'dep.js': `export const value = 1\nimport.meta.hot.accept()\n`,
  })

  /** A query for the runner's current state, with and without `g` */
  const queries = (runtime: DevRuntime) => {
    const withGen = new URLSearchParams(
      runtime.encodeHave(new Set(), undefined, 1),
    )
    const withoutGen = new URLSearchParams(withGen)
    withoutGen.delete('g')
    return { withGen: withGen.toString(), withoutGen: withoutGen.toString() }
  }

  /**
   * Renders each query, as it is and through a token, and returns what the
   * dev engine got
   */
  const render = async (
    bundledDev: BundledDev,
    bundled: BundledDevControl,
    list: string[],
  ) => {
    const before = bundled.enginePulls().length
    for (const query of list) {
      for (const sent of [
        query,
        `t=${bundledDev.haveQueries.add(query)}&n=1`,
      ]) {
        const { payload } = await bundledDev.renderPatch(sent)
        expect(payload.code).not.toContain('reloadNeeded')
      }
    }
    return bundled.enginePulls().slice(before).map(String)
  }

  it('a query without one gets the generation of the output', async ({
    runner,
    environment,
    bundled,
  }) => {
    await runner.import('/main.js')
    const bundledDev = environment.bundledDev!
    // the runner got the generation of the output with its entry
    const outputGen = bundled.runtime().knownGen
    expect(outputGen).toBeGreaterThanOrEqual(0)
    const { withGen, withoutGen } = queries(bundled.runtime())
    expect(new URLSearchParams(withGen).get('g')).toBe(String(outputGen))

    const filledIn = `${withoutGen}&g=${outputGen}`
    expect(
      await render(bundledDev, bundled, [withoutGen, withGen]),
    ).toStrictEqual([filledIn, filledIn, withGen, withGen])
  })

  it('a later output gives its generation to a query without one, and a query with one keeps it', async ({
    runner,
    environment,
    bundled,
  }) => {
    await runner.import('/main.js')
    const bundledDev = environment.bundledDev!
    const oldGen = bundledDev.outputGeneration!
    const { withGen, withoutGen } = queries(bundled.runtime())

    await bundled.edit(
      'dep.js',
      `export const value = 2\nimport.meta.hot.accept()\n`,
    )
    await bundled.settle()
    const output = bundled.nextOutput()
    await bundledDev['devEngine'].ensureLatestBuildOutput()
    expect(await output).toBeUndefined()
    const newGen = bundledDev.outputGeneration!
    expect(newGen).toBeGreaterThan(oldGen)

    const filledIn = `${withoutGen}&g=${newGen}`
    expect(
      await render(bundledDev, bundled, [withoutGen, withGen]),
    ).toStrictEqual([filledIn, filledIn, withGen, withGen])
  })

  describe('before the first output', () => {
    it.override('files', { 'main.js': `export const = 1\n` })

    it('a query without one goes to the engine as it is', async ({
      environment,
      bundled,
    }) => {
      await environment.bundledDev!.renderPatch('s=0&n=1')
      expect(bundled.enginePulls().map(String)).toStrictEqual(['s=0&n=1'])
    })
  })
})

describe('requests and transforms of chunks', () => {
  // Not `vi.mock`: spec files share their modules (`isolate: false`), so
  // another one can load `fetchModule.ts` before the mock is registered.
  let transformSpy: MockInstance<typeof ssrTransformModule.ssrTransform>
  beforeEach(() => {
    transformSpy = vi.spyOn(ssrTransformModule, 'ssrTransform')
  })
  afterEach(() => {
    transformSpy.mockRestore()
  })

  /** `./shared-DxZ1a2b3.js` and `/dist/assets/shared-DxZ1a2b3.js` are `shared` */
  const chunkName = (file: string) =>
    path.posix.basename(file, '.js').replace(/-[\w-]{8}$/, '')

  /** The names of the files `ssrTransform` ran for since the last call */
  const takeTransformed = () => {
    const names = transformSpy.mock.calls.map(([, , file]) => chunkName(file))
    transformSpy.mockClear()
    return names.sort()
  }

  /** The names of the modules the runners requested since the last call */
  const takeRequested = (environment: DevEnvironment) => {
    const fetchModule = vi.mocked(environment.fetchModule)
    const names = fetchModule.mock.calls.map(([url]) => chunkName(url))
    fetchModule.mockClear()
    return names.sort()
  }

  const rebuild = async (
    bundledDev: BundledDev,
    bundled: BundledDevControl,
  ) => {
    const output = bundled.nextOutput()
    await bundledDev['devEngine'].ensureLatestBuildOutput()
    expect(await output).toBeUndefined()
  }

  /** The original position of `token` in the code of a fetched module */
  const originalPosition = (
    result: FetchResult,
    token: string,
    startOffset = 0,
  ) => {
    if (!('code' in result)) throw new Error('the module has no code')
    const { code } = result
    const map = code.slice(code.lastIndexOf('base64,') + 'base64,'.length)
    const { line, column } = numberToPos(code, code.indexOf(token))
    const original = originalPositionFor(
      new TraceMap(Buffer.from(map, 'base64').toString()),
      { line: line + startOffset, column },
    )
    return [original.line, original.column]
  }

  describe('chunks that entries share', () => {
    const a = (value: string) =>
      `import { base } from './base.js'\nimport { shared } from './shared.js'\n` +
      `export const a = \`${value} \${base} \${shared}\`\nimport.meta.hot.accept()\n`
    it.override('entries', ['./a.js', './b.js', './c.js'])
    it.override('files', {
      'a.js': a('a 1'),
      'b.js':
        `import { base } from './base.js'\nimport { shared } from './shared.js'\n` +
        `export const b = \`b \${base} \${shared}\`\n`,
      'c.js': `import { base } from './base.js'\nexport const c = \`c \${base}\`\n`,
      'shared.js': `import { base } from './base.js'\nexport const shared = \`shared(\${base})\`\n`,
      'base.js': `export const base = 'base'\n`,
    })
    const importAll = async (runner: ModuleRunner) => ({
      ...(await runner.import('/a.js')),
      ...(await runner.import('/b.js')),
      ...(await runner.import('/c.js')),
    })
    const values = {
      a: 'a 1 base shared(base)',
      b: 'b base shared(base)',
      c: 'c base',
    }
    const names = ['a', 'b', 'base', 'c', 'shared']

    it('a runner requests each chunk once', async ({
      runner,
      environment,
      bundled,
    }) => {
      expect(await importAll(runner)).toStrictEqual(values)
      expect(takeRequested(environment)).toStrictEqual(names)

      // a second runner has nothing loaded
      expect(await importAll(bundled.openRunner())).toStrictEqual(values)
      expect(takeRequested(environment)).toStrictEqual(names)
    })

    it('a second runner gets the same code without a new transform', async ({
      runner,
      environment,
      bundled,
    }) => {
      const fetchModule = vi.mocked(environment.fetchModule)
      const takeCode = async () => {
        const results = await Promise.all(
          fetchModule.mock.results.map(({ value }) => value),
        )
        fetchModule.mockClear()
        return new Map(results.map(({ url, code }) => [url, code]))
      }
      await importAll(runner)
      expect(takeTransformed()).toStrictEqual(names)
      const code = await takeCode()

      await importAll(bundled.openRunner())
      expect(takeTransformed()).toStrictEqual([])
      expect(await takeCode()).toStrictEqual(code)
    })

    it('a rebuild transforms only the chunks that changed', async ({
      runner,
      environment,
      bundled,
    }) => {
      const bundledDev = environment.bundledDev!
      await importAll(runner)
      const original = await environment.fetchModule('/a.js')

      const editAndRebuild = async (value: string) => {
        await bundled.edit('a.js', a(value))
        await bundled.settle()
        await rebuild(bundledDev, bundled)
        takeTransformed()
        expect(await importAll(bundled.openRunner())).toStrictEqual({
          ...values,
          a: `${value} base shared(base)`,
        })
        expect(takeTransformed()).toStrictEqual(['a'])
      }
      await editAndRebuild('a 22')
      await editAndRebuild('a 1')

      const { rolldownGeneration: _, ...reverted } =
        (await environment.fetchModule('/a.js')) as ViteFetchResult
      expect(original).toMatchObject(reverted)
    })

    it('a runner requests its chunks again after a full reload', async ({
      runner,
      environment,
      bundled: _,
    }) => {
      await importAll(runner)
      takeRequested(environment)

      await runner._resetBundledDevRuntime()

      expect(await importAll(runner)).toStrictEqual(values)
      expect(takeRequested(environment)).toStrictEqual(names)
    })
  })

  describe('chunks in two output directories', () => {
    it.override('files', {
      'one/index.js': `export { value } from './dep.js'\n`,
      'one/dep.js': `export const value = 'one'\n`,
      'two/index.js': `export { value } from './dep.js'\n`,
      'two/dep.js': `export const value = 'two'\n`,
    })
    it.override('config', ({ root }) => ({
      root,
      server: { hmr: true, watch: { usePolling: true, interval: 10 } },
      build: {
        rolldownOptions: {
          input: Object.fromEntries(
            ['one/index', 'one/dep', 'two/index', 'two/dep'].map((name) => [
              name,
              `./${name}.js`,
            ]),
          ),
        },
      },
    }))

    it('the same specifier loads the chunk next to its importer', async ({
      runner,
      environment,
      bundled: _,
    }) => {
      const [one, two] = await Promise.all([
        runner.import('/one/index.js'),
        runner.import('/two/index.js'),
      ])
      expect([one.value, two.value]).toStrictEqual(['one', 'two'])
      const urls = vi
        .mocked(environment.fetchModule)
        .mock.calls.map(([url]) => url)
      expect(urls.filter((url) => url === './dep.js')).toHaveLength(2)
    })
  })

  describe('a relative import that is not a chunk', () => {
    it.override('files', {
      'main.js': `import './missing.js'\n`,
    })
    it.override('config', ({ root }) => ({
      root,
      server: { hmr: true, watch: { usePolling: true, interval: 10 } },
      plugins: [
        {
          name: 'external-missing',
          resolveId: (id) =>
            id === './missing.js' ? { id, external: true } : undefined,
        },
      ],
    }))

    it('the error names the specifier and the importer', async ({
      runner,
      bundled: _,
    }) => {
      await expect(runner.import('/main.js')).rejects.toThrow(
        /'\.\.?\/missing\.js' .*imported from '.*main\.js'/,
      )
    })
  })

  describe('sourcemaps', () => {
    const crashes =
      `export function main() {\n` + `  throw new Error('crash')\n` + `}\n`
    const lazy =
      `export function lazy() {\n` +
      `  const message = 'lazy crash'\n` +
      `  throw new Error(message)\n` +
      `}\n`
    it.override('entries', ['./main.js', './other.js'])
    it.override('files', {
      'main.js': `${crashes}export const load = () => import('./lazy.js')\n`,
      'lazy.js': lazy,
      'other.js': `export const other = 1\nimport.meta.hot.accept()\n`,
    })

    it('an edit that changes only the map moves the stack trace', async ({
      root,
      runner,
      environment,
      bundled,
    }) => {
      const { memoryFiles } = environment.bundledDev!
      const crashFrame = async (of: ModuleRunner) => {
        const { main } = await of.import('/main.js')
        try {
          main()
        } catch (error) {
          return (error as Error).stack!.split('\n')[1]
        }
      }
      await runner.import('/other.js')
      const interceptor = { sourcemapInterceptor: 'prepareStackTrace' } as const
      const before = bundled.openRunner(interceptor)
      expect(await crashFrame(before)).toContain('main.js:2:9')
      // the maps of two runners would have the same ids
      await before.close()
      const { source } = memoryFiles.get('assets/main.js')!

      // a comment sends no push, so another edit makes the output stale
      const main = path.join(root, 'main.js')
      fs.writeFileSync(
        main,
        `// a comment\n// and another\n${fs.readFileSync(main, 'utf-8')}`,
      )
      await bundled.edit(
        'other.js',
        `export const other = 22\nimport.meta.hot.accept()\n`,
      )
      await bundled.settle()
      await rebuild(environment.bundledDev!, bundled)

      const after = bundled.openRunner(interceptor)
      expect(await crashFrame(after)).toContain('main.js:4:9')
      expect(memoryFiles.get('assets/main.js')!.source).toBe(source)
    })

    it('each `startOffset` gets its own map of a chunk', async ({
      environment,
      bundled: _,
    }) => {
      for (const startOffset of [undefined, 2, 5, 2]) {
        const result = await environment.fetchModule('/main.js', undefined, {
          startOffset,
        })
        expect(
          originalPosition(result, 'new Error', startOffset),
        ).toStrictEqual([2, 8])
      }
      expect(takeTransformed()).toStrictEqual(['main'])
    })

    it('each `startOffset` gets its own map of a payload', async ({
      runner,
      environment,
      bundled,
    }) => {
      await (await runner.import('/main.js')).load()
      const [{ url }] = bundled.payloads()
      for (const startOffset of [undefined, 2, 5, 2]) {
        const result = await environment.fetchModule(url, undefined, {
          startOffset,
        })
        expect(
          originalPosition(result, 'new Error', startOffset),
        ).toStrictEqual([3, 8])
      }
    })
  })

  describe('payloads', () => {
    const lazy = (value: string) =>
      `export const value = '${value}'\nimport.meta.hot?.accept()\n`
    it.override('files', {
      'main.js': `export const load = () => import('./lazy.js')\n`,
      'lazy.js': lazy('lazy 1'),
    })
    const payloadName = path.posix.basename(
      BUNDLED_DEV_HMR_PATCH_FILENAME,
      '.js',
    )

    it('the same payload is rendered for each request but transformed once', async ({
      runner,
      environment,
      bundled,
    }) => {
      await (await runner.import('/main.js')).load()
      const [{ url }] = bundled.payloads()

      const [first, second] = await Promise.all([
        environment.fetchModule(url),
        environment.fetchModule(url),
      ])
      expect(await environment.fetchModule(url)).toStrictEqual(first)
      expect(second).toStrictEqual(first)
      expect(takeTransformed()).toStrictEqual([payloadName, 'main'])
      expect(bundled.pulls()).toHaveLength(4)
    })

    it('a new runner gets the new code of a lazy module after an edit', async ({
      runner,
      bundled,
    }) => {
      expect((await (await runner.import('/main.js')).load()).value).toBe(
        'lazy 1',
      )
      await bundled.edit('lazy.js', lazy('lazy 22'))
      await bundled.settle()

      const late = bundled.openRunner()
      const { load } = await late.import('/main.js')
      expect((await load()).value).toBe('lazy 22')
    })

    it('runners in separate workers share the transform of a payload', async ({
      environment,
      bundled,
    }) => {
      const runInWorker = async () => {
        const worker = new Worker(
          new URL('./fixtures/worker.bundled.mjs', import.meta.url),
        )
        try {
          return await new Promise((resolve, reject) => {
            worker.on('error', reject)
            worker.on('message', async (message) => {
              if ('result' in message) return resolve(message.result)
              worker.postMessage({
                id: message.id,
                response: await environment.hot.handleInvoke(message.payload),
              })
            })
          })
        } finally {
          await worker.terminate()
        }
      }
      expect(await runInWorker()).toBe('lazy 1')
      expect(await runInWorker()).toBe('lazy 1')

      const [first, second] = bundled.payloads()
      expect(second.url).toBe(first.url)
      expect(takeTransformed()).toStrictEqual([payloadName, 'main'])
    })
  })
})
