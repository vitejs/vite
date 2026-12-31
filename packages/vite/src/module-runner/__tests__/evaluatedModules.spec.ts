import { describe, expect, it } from 'vitest'
import { EvaluatedModules } from '../evaluatedModules'

describe('EvaluatedModules.removeModule', () => {
  it('keeps other query variants in fileToModulesMap until the last one is removed', () => {
    const modules = new EvaluatedModules()
    const nodeA = modules.ensureModule('/root/comp.vue?a', '/comp.vue?a')
    const nodeB = modules.ensureModule('/root/comp.vue?b', '/comp.vue?b')

    modules.removeModule(nodeA)

    expect(modules.getModuleById(nodeA.id)).toBeUndefined()
    expect(modules.getModuleByUrl('/comp.vue?b')).toBe(nodeB)
    expect(modules.getModulesByFile('/root/comp.vue')).toStrictEqual(
      new Set([nodeB]),
    )

    modules.removeModule(nodeB)

    expect(modules.getModulesByFile('/root/comp.vue')).toBeUndefined()
  })

  it('removes all URL aliases mapped to the evicted node', () => {
    const modules = new EvaluatedModules()
    const node = modules.ensureModule('node:fs', 'fs')
    expect(modules.ensureModule('node:fs', 'node:fs')).toBe(node)

    modules.removeModule(node)

    expect(modules.getModuleByUrl('fs')).toBeUndefined()
    expect(modules.getModuleByUrl('node:fs')).toBeUndefined()
    expect(modules.urlToIdModuleMap.size).toBe(0)
  })
})
