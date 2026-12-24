import { stripVTControlCharacters } from 'node:util'
import type { RollupError } from 'rolldown'
import { expect, test } from 'vitest'
import { buildErrorMessage } from '../error'

test('buildErrorMessage prints 1-based column (loc.column is 0-based)', () => {
  const err = {
    message: 'some error',
    plugin: 'test-plugin',
    id: '/foo.ts',
    loc: { file: '/foo.ts', line: 8, column: 43 },
  } as RollupError
  const msg = stripVTControlCharacters(buildErrorMessage(err, [], false))
  expect(msg).toContain('  Plugin: test-plugin')
  expect(msg).toContain('  File: /foo.ts:8:44')
})

test('buildErrorMessage omits line and column when loc is missing', () => {
  const err = {
    message: 'some error',
    id: '/foo.ts',
  } as RollupError
  const msg = stripVTControlCharacters(buildErrorMessage(err, [], false))
  expect(msg.trim()).toBe('  File: /foo.ts'.trim())
})
