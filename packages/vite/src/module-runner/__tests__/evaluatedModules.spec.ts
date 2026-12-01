import { describe, expect, it } from 'vitest'
import { EvaluatedModules } from '../evaluatedModules'

describe('EvaluatedModules', () => {
  it('removeModule only removes the specified module from fileToModulesMap', () => {
    const evaluatedModules = new EvaluatedModules()
    const file = '/src/Foo.vue'
    const scriptNode = evaluatedModules.ensureModule(
      `${file}?vue&type=script`,
      `${file}?vue&type=script`,
    )
    const styleNode = evaluatedModules.ensureModule(
      `${file}?vue&type=style`,
      `${file}?vue&type=style`,
    )

    expect(evaluatedModules.getModulesByFile(file)).toStrictEqual(
      new Set([scriptNode, styleNode]),
    )

    evaluatedModules.removeModule(scriptNode)

    expect(evaluatedModules.getModuleById(scriptNode.id)).toBeUndefined()
    expect(evaluatedModules.getModuleById(styleNode.id)).toBe(styleNode)
    expect(evaluatedModules.getModulesByFile(file)).toStrictEqual(
      new Set([styleNode]),
    )

    evaluatedModules.removeModule(styleNode)

    expect(evaluatedModules.getModulesByFile(file)).toBeUndefined()
  })
})
