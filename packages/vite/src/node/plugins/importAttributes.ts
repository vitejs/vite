import fsp from 'node:fs/promises'
import { parseAst } from 'rolldown/parseAst'
import type { ESTree } from 'rolldown/utils'
import { cleanUrl } from '../../shared/utils'
import type { Plugin } from '../plugin'
import { stripBomTag } from '../utils'

export function getStaticPropertyName({
  computed,
  key,
  kind,
}: ESTree.ObjectProperty | ESTree.ObjectMethodProperty): string | undefined {
  if (computed || kind !== 'init') return
  if (key.type === 'Identifier') return key.name
  if (key.type === 'Literal' && typeof key.value === 'string') return key.value
}

// The es-module-lexer locates dynamic import options without parsing them.
export function parseDynamicImportOptions(
  source: string,
): ESTree.ObjectExpression | undefined {
  let ast: ESTree.Program
  try {
    ast = parseAst(source)
  } catch {
    return
  }
  const [statement] = ast.body
  if (
    statement?.type === 'ExpressionStatement' &&
    statement.expression.type === 'ImportExpression' &&
    statement.expression.options?.type === 'ObjectExpression'
  ) {
    return statement.expression.options
  }
}

export function parseImportAttributeObject(
  expression: ESTree.Expression,
): Record<string, string> | undefined {
  if (expression.type !== 'ObjectExpression') return

  const entries: [string, string][] = []
  for (const property of expression.properties) {
    if (property.type !== 'Property') return
    const name = getStaticPropertyName(property)
    const { value } = property
    // A non-computed __proto__ property sets the prototype of the object.
    if (
      name === undefined ||
      name === '__proto__' ||
      value.type !== 'Literal' ||
      typeof value.value !== 'string'
    ) {
      return
    }
    entries.push([name, value.value])
  }
  return Object.fromEntries(entries)
}

export function importAttributeLoadersPlugin(): Plugin {
  return {
    name: 'vite:import-attribute-loaders',
    applyToEnvironment(environment) {
      return !environment.config.isBundled
    },
    load: {
      order: 'post',
      filter: { id: { exclude: /^\0/ } },
      async handler(_id, { rawId, attributes }) {
        if (attributes.type !== 'text' && attributes.type !== 'bytes') return
        const asBytes = attributes.type === 'bytes'

        const file = cleanUrl(rawId)
        let value: string
        try {
          value = await fsp.readFile(file, asBytes ? 'base64' : 'utf-8')
        } catch (e) {
          if (e.code === 'ENOENT' || e.code === 'EISDIR') return
          throw e
        }
        this.addWatchFile(file)
        const literal = JSON.stringify(value)
        return {
          code: asBytes
            ? `export default Uint8Array.from(atob(${literal}), byte => byte.charCodeAt(0))`
            : `export default ${literal}`,
          map: { mappings: '' },
          moduleType: 'js',
        }
      },
    },
    transform(code, _id, { attributes, moduleType }) {
      // The native JSON plugin marks its output as JavaScript.
      if (attributes.type !== 'json' || moduleType === 'js') return

      const source = stripBomTag(code)
      JSON.parse(source) // error on transform time rather than runtime if JSON is invalid
      return {
        code: `export default /*#__PURE__*/ JSON.parse(${JSON.stringify(source)})`,
        map: { mappings: '' },
        moduleType: 'js',
      }
    },
  }
}
