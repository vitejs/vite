import bytes from './local-bytes.wasm' with { type: 'bytes' }
import { message as plainJsonMessage } from './local-configured.json'
import * as configuredJson from './local-configured.json' with { type: 'json' }
import jsonText from './local-configured.json' with { type: 'text' }
import * as json from './local-json.data' with { type: 'json' }
import module from './local-module.js'
import text from './local-module.js' with { type: 'text' }
import customType from './local-module.js' with { type: 'custom' }
import css from './local-style.css' with { type: 'text' }
import effectiveText from './local-text' with { type: 'json', kind: 'custom' }

export default {
  module,
  text,
  json: json.default,
  jsonExports: Object.keys(json),
  plainJsonMessage,
  configuredJson: Object.keys(configuredJson),
  jsonText,
  css,
  bytes: [...bytes],
  bytesType: bytes.constructor.name,
  effectiveText,
  customType,
}
