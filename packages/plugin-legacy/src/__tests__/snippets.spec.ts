import type { ecmaVersion } from 'acorn'
import { parse } from 'acorn'
import { describe, expect, test } from 'vitest'
import {
  createModernChunkLegacyGuard,
  detectModernBrowserCode,
  detectModernBrowserDetector,
  dynamicFallbackInlineCode,
  safari10NoModuleFix,
  suppressModernBrowserDetectErrors,
  systemJSInlineCode,
} from '../snippets'

const shouldFailVersions: ecmaVersion[] = []
for (let v = 2015; v <= 2019; v++) {
  shouldFailVersions.push(v as ecmaVersion)
}

const shouldPassVersions: ecmaVersion[] = []
for (let v = 2020; v <= 2024; v++) {
  shouldPassVersions.push(v as ecmaVersion)
}

for (const version of shouldFailVersions) {
  test(`detect code should not be able to be parsed with ES${version}`, () => {
    expect(() => {
      parse(detectModernBrowserDetector, {
        ecmaVersion: version,
        sourceType: 'module',
      })
    }).toThrow('Unexpected token')
  })
}

for (const version of shouldPassVersions) {
  test(`detect code should be able to be parsed with ES${version}`, () => {
    expect(() => {
      parse(detectModernBrowserDetector, {
        ecmaVersion: version,
        sourceType: 'module',
      })
    }).not.toThrow()
  })
}

describe('snippets are valid', () => {
  const codes = {
    safari10NoModuleFix,
    systemJSInlineCode,
    detectModernBrowserCode,
    dynamicFallbackInlineCode,
    suppressModernBrowserDetectErrors,
  }

  for (const [name, value] of Object.entries(codes)) {
    test(`${name} is valid JS`, () => {
      expect(() => {
        parse(value, {
          ecmaVersion: 'latest',
          sourceType: 'module',
        })
      }).not.toThrow()
    })
  }
})

describe('createModernChunkLegacyGuard', () => {
  // https://github.com/vitejs/vite/issues/22008
  test('generates unique data URLs for different chunk filenames', () => {
    const guard1 = createModernChunkLegacyGuard('assets/index-abc123.js')
    const guard2 = createModernChunkLegacyGuard('assets/chunk-def456.js')
    expect(guard1).not.toBe(guard2)
  })

  test('is valid JS', () => {
    const guard = createModernChunkLegacyGuard('assets/index-abc123.js')
    expect(() => {
      parse(guard, {
        ecmaVersion: 'latest',
        sourceType: 'module',
      })
    }).not.toThrow()
  })

  test('throws an identifiable feature-detection error', () => {
    const guard = createModernChunkLegacyGuard('assets/index-abc123.js')
    expect(guard).toContain('import.meta.resolve not supported')
    expect(guard).toContain('ViteLegacyFeatureDetectError')
  })

  test('uses a unique data URL per chunk for the feature-detection error', () => {
    const guard1 = createModernChunkLegacyGuard('assets/chunk-a.js')
    const guard2 = createModernChunkLegacyGuard('assets/chunk-b.js')
    expect(guard1).toContain('data:text/javascript,"assets/chunk-a.js";')
    expect(guard2).toContain('data:text/javascript,"assets/chunk-b.js";')
  })
})

describe('suppressModernBrowserDetectErrors', () => {
  const installHandler = () => {
    let listener: ((event: any) => void) | undefined
    let capture: boolean | undefined
    const fakeWindow = {
      addEventListener(type: string, cb: (event: any) => void, c?: boolean) {
        if (type === 'error') {
          listener = cb
          capture = c
        }
      },
    }
    new Function('window', suppressModernBrowserDetectErrors)(fakeWindow)
    expect(listener).toBeTypeOf('function')
    expect(capture).toBe(true)
    return listener!
  }

  const createEvent = (props: Record<string, unknown>) => {
    let prevented = false
    let stopped = false
    return {
      ...props,
      preventDefault() {
        prevented = true
      },
      stopImmediatePropagation() {
        stopped = true
      },
      isPrevented: () => prevented,
      isStopped: () => stopped,
    }
  }

  const detectError = () =>
    Object.assign(new Error('import.meta.resolve not supported'), {
      name: 'ViteLegacyFeatureDetectError',
    })

  test('silences the intentional feature-detection error', () => {
    const listener = installHandler()
    const event = createEvent({
      error: detectError(),
      message:
        'Uncaught ViteLegacyFeatureDetectError: import.meta.resolve not supported',
      filename:
        'data:text/javascript,if(!import.meta.resolve)throw Object.assign(Error("import.meta.resolve not supported"),{name:"ViteLegacyFeatureDetectError"})',
    })
    listener(event)
    expect(event.isPrevented()).toBe(true)
    expect(event.isStopped()).toBe(true)
  })

  test('silences the detector error when the browser reports the parent script filename', () => {
    const listener = installHandler()
    const event = createEvent({
      error: detectError(),
      message:
        'Uncaught ViteLegacyFeatureDetectError: import.meta.resolve not supported',
      filename: 'https://example.com/assets/index-abc123.js',
    })
    listener(event)
    expect(event.isPrevented()).toBe(true)
    expect(event.isStopped()).toBe(true)
  })

  test('silences the detector error even if its custom name is lost', () => {
    const listener = installHandler()
    const event = createEvent({
      error: null,
      message: 'Uncaught Error: import.meta.resolve not supported',
      filename:
        'data:text/javascript,"assets/index-abc123.js";if(!import.meta.resolve)throw Error("import.meta.resolve not supported")',
    })
    listener(event)
    expect(event.isPrevented()).toBe(true)
    expect(event.isStopped()).toBe(true)
  })

  test('silences the detector error when the browser hides the error object', () => {
    const listener = installHandler()
    const event = createEvent({
      error: null,
      message: 'Uncaught Error: import.meta.resolve not supported',
      filename:
        'data:text/javascript,"assets/index-abc123.js";if(!import.meta.resolve)throw Error("import.meta.resolve not supported")',
    })
    listener(event)
    expect(event.isPrevented()).toBe(true)
    expect(event.isStopped()).toBe(true)
  })

  test('does not hide a real error with the same message from application code', () => {
    const listener = installHandler()
    const event = createEvent({
      error: Object.assign(new Error('import.meta.resolve not supported'), {
        name: 'Error',
      }),
      message: 'Uncaught Error: import.meta.resolve not supported',
      filename: 'https://example.com/assets/index.js',
    })
    listener(event)
    expect(event.isPrevented()).toBe(false)
    expect(event.isStopped()).toBe(false)
  })

  test('does not hide a real error from a data URL with a different message', () => {
    const listener = installHandler()
    const event = createEvent({
      error: new Error('application data module failed'),
      message: 'Uncaught Error: application data module failed',
      filename:
        'data:text/javascript,export const value = 1;throw Error("application data module failed")',
    })
    listener(event)
    expect(event.isPrevented()).toBe(false)
    expect(event.isStopped()).toBe(false)
  })

  test('does not hide a real error from a data URL with the same message', () => {
    const listener = installHandler()
    const event = createEvent({
      error: new Error('import.meta.resolve not supported'),
      message: 'Uncaught Error: import.meta.resolve not supported',
      filename:
        'data:text/javascript,export const value = 1;throw Error("import.meta.resolve not supported")',
    })
    listener(event)
    expect(event.isPrevented()).toBe(false)
    expect(event.isStopped()).toBe(false)
  })

  test('does not hide an unrelated application error', () => {
    const listener = installHandler()
    const event = createEvent({
      error: new TypeError('Cannot read properties of undefined'),
      message: 'Uncaught TypeError: Cannot read properties of undefined',
      filename: 'https://example.com/assets/index.js',
    })
    listener(event)
    expect(event.isPrevented()).toBe(false)
    expect(event.isStopped()).toBe(false)
  })
})
