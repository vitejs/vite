import fsp from 'node:fs/promises'
import { cleanUrl } from '../../shared/utils'
import type { Plugin } from '../plugin'
import { stripBomTag } from '../utils'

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
