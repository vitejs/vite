import fs from 'node:fs'
import path from 'node:path'
import type { DevRuntime } from 'rolldown/experimental/runtime'
import { describe, expect, onTestFinished, vi } from 'vitest'
import { promiseWithResolvers } from '../../../../shared/utils'
import type { BundledDev } from '../../../server/bundledDev'
import { createServerModuleRunner } from '../serverModuleRunner'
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
      environment,
      bundled,
    }) => {
      await runner.import('/main.js')
      const missed = await bundled.edit('dep.js', selfAccepting('dep 2'))
      await bundled.settle()
      await runner.close()

      // this runner connects after the push of `dep.js`, and its entry is
      // still the output from before that edit, as when the rebuild failed
      vi.spyOn(
        environment.bundledDev!,
        'prepareOutputForRunnerEntry',
      ).mockResolvedValueOnce()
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

describe('a runner that starts after an edit', () => {
  it.override('files', {
    'main.js': `export { value } from './dep.js'\n`,
    'dep.js': `export const value = 'old'\n`,
  })

  it('runs the code of the edit', async ({ environment, root }) => {
    const bundledDev = environment.bundledDev!
    await bundledDev._waitForInitialBuildSuccess()
    const pushes = countPushes(bundledDev)
    fs.writeFileSync(path.join(root, 'dep.js'), `export const value = 'new'\n`)
    // no runner is registered, so the update reaches no one
    await vi.waitFor(() => expect(pushes()).toBe(1))

    const runner = createServerModuleRunner(environment)
    onTestFinished(() => runner.close())
    expect((await runner.import('/main.js')).value).toBe('new')
  })
})

describe('a second entry', () => {
  it.override('entries', ['./a.js', './b.js'])
  it.override('files', {
    'a.js': `export { shared } from './shared.js'\nimport.meta.hot.accept()\n`,
    'b.js': `export { shared } from './shared.js'\nexport { onlyB } from './only-b.js'\n`,
    'shared.js': `export const shared = 'old'\n`,
    'only-b.js': `export const onlyB = 'old'\n`,
  })

  function watchWarnings() {
    const warn = vi.spyOn(console, 'warn')
    onTestFinished(() => warn.mockRestore())
    return () => warn.mock.calls.map((args) => String(args[0]))
  }

  it('runs next to the first entry when nothing changed', async ({
    runner,
    environment,
    bundled,
  }) => {
    const resetClient = vi.spyOn(environment.bundledDev!, 'resetClient')
    const runtime = bundled.runtime()
    await runner.import('/a.js')
    const b = await runner.import('/b.js')

    expect(b.shared).toBe('old')
    expect(bundled.runtime()).toBe(runtime)
    expect(resetClient).not.toHaveBeenCalled()
  })

  it('runs the code of an edit of a module that only it imports', async ({
    runner,
    bundled,
  }) => {
    await runner.import('/a.js')
    await bundled.edit('only-b.js', `export const onlyB = 'new'\n`)
    await bundled.settle()

    expect((await runner.import('/b.js')).onlyB).toBe('new')
    expect(bundled.reloadNeeded()).toStrictEqual([])
  })

  it('runs a shared module that an update replaced only once', async ({
    runner,
    environment,
    bundled,
  }) => {
    const warnings = watchWarnings()
    await runner.import('/a.js')
    await bundled.edit('shared.js', `export const shared = 'new'\n`)
    await bundled.settle()
    expect((await runner.import('/a.js')).shared).toBe('new')

    const resetClient = vi.spyOn(environment.bundledDev!, 'resetClient')
    // two requests at once start the runtime again only once
    const [b1, b2] = await Promise.all([
      runner.import('/b.js'),
      runner.import('/b.js'),
    ])
    expect(b1.shared).toBe('new')
    expect(b2).toBe(b1)
    expect((await runner.import('/a.js')).shared).toBe('new')
    expect(resetClient).toHaveBeenCalledOnce()
    expect(warnings().filter((w) => w.includes('second time'))).toStrictEqual(
      [],
    )
    expect(bundled.reloadNeeded()).toStrictEqual([])
  })
})

describe('a full reload of a runner', () => {
  // main.js accepts itself, so an update of dep.js runs it again and
  // `runner.import('/main.js')` gives the current value
  const dep = (value: string) => `export const value = '${value}'\n`
  it.override('files', {
    'main.js': `export { value } from './dep.js'\nimport.meta.hot.accept()\n`,
    'dep.js': dep('dep 1'),
  })

  it('an import while the queued updates run waits for the new runtime', async ({
    runner,
    bundled,
  }) => {
    await runner.import('/main.js')
    const pull = bundled.holdPull(() => true, 'render-later')
    await bundled.edit('dep.js', dep('dep 2'))
    await pull.reached

    // the reset waits for the update, which waits for its pull
    const reset = runner._resetBundledDevRuntime()
    const imported = runner.import('/main.js')
    pull.release()
    await reset
    expect((await imported).value).toBe('dep 2')

    await bundled.edit('dep.js', dep('dep 3'))
    await bundled.settle()
    expect((await runner.import('/main.js')).value).toBe('dep 3')
    expect(bundled.reloadNeeded()).toStrictEqual([])
  })

  it('an import while the server replaces the runtime runs the rebuilt output', async ({
    runner,
    environment,
    bundled,
  }) => {
    await runner.import('/main.js')
    // the stored output stays from before this edit
    await bundled.edit('dep.js', dep('dep 2'))
    await bundled.settle()

    const resetClient = holdResetClient(environment.bundledDev!)
    const reset = runner._resetBundledDevRuntime()
    await resetClient.reached
    const imported = runner.import('/main.js')
    resetClient.release()
    await reset
    expect((await imported).value).toBe('dep 2')

    await bundled.edit('dep.js', dep('dep 3'))
    await bundled.settle()
    expect((await runner.import('/main.js')).value).toBe('dep 3')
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

/** Holds the server's `resetClient` until `release()` */
function holdResetClient(bundledDev: BundledDev) {
  const reached = promiseWithResolvers<void>()
  const released = promiseWithResolvers<void>()
  const resetClient = bundledDev.resetClient.bind(bundledDev)
  vi.spyOn(bundledDev, 'resetClient').mockImplementationOnce(
    async (...args) => {
      reached.resolve()
      await released.promise
      return resetClient(...args)
    },
  )
  return { reached: reached.promise, release: () => released.resolve() }
}

/** Counts the HMR updates the server sends to its clients */
function countPushes(bundledDev: BundledDev) {
  const target = bundledDev as unknown as {
    handleHmrUpdate: (...args: unknown[]) => void
  }
  const spy = vi.spyOn(target, 'handleHmrUpdate')
  return () => spy.mock.calls.length
}
