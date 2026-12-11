import defer /* defer */ * as deferred from './dependency.js'
import defer from './evaluation-order.js'

defer.push('entry')
const value = deferred.value

export const result = [...defer, value].join(', ')
