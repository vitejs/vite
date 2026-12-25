import { describe, expect, it } from 'vitest'
import { parseImportGlob } from '../../../plugins/importMetaGlob'

async function run(input: string) {
  const items = await parseImportGlob(
    input,
    process.cwd(),
    process.cwd(),
    (id) => id,
  )
  return items.map((i) => ({
    globs: i.globs,
    options: i.options,
    start: i.start,
  }))
}

async function runError(input: string) {
  try {
    await run(input)
  } catch (e) {
    return e
  }
}

describe('parse positives', async () => {
  it('basic', async () => {
    expect(
      await run(`
    import.meta.glob('./modules/*.ts')
    `),
    ).toMatchInlineSnapshot(`
      [
        {
          "globs": [
            "./modules/*.ts",
          ],
          "options": {},
          "start": 5,
        },
      ]
    `)
  })

  it('array', async () => {
    expect(
      await run(`
    import.meta.glob(['./modules/*.ts', './dir/*.{js,ts}'])
    `),
    ).toMatchInlineSnapshot(`
      [
        {
          "globs": [
            "./modules/*.ts",
            "./dir/*.{js,ts}",
          ],
          "options": {},
          "start": 5,
        },
      ]
    `)
  })

  it('options with multilines', async () => {
    expect(
      await run(`
    import.meta.glob([
      './modules/*.ts',
      "!./dir/*.{js,ts}"
    ], {
      eager: true,
      import: 'named'
    })
    `),
    ).toMatchInlineSnapshot(`
      [
        {
          "globs": [
            "./modules/*.ts",
            "!./dir/*.{js,ts}",
          ],
          "options": {
            "eager": true,
            "import": "named",
          },
          "start": 5,
        },
      ]
    `)
  })

  it('options with multilines', async () => {
    expect(
      await run(`
    const modules = import.meta.glob(
      '/dir/**'
      // for test: annotation contain ")"
      /*
       * for test: annotation contain ")"
       * */
    )
    `),
    ).toMatchInlineSnapshot(`
      [
        {
          "globs": [
            "/dir/**",
          ],
          "options": {},
          "start": 21,
        },
      ]
    `)
  })

  it('options query', async () => {
    expect(
      await run(`
    const modules = import.meta.glob(
      '/dir/**',
      {
        query: {
          foo: 'bar',
          raw: true,
        }
      }
    )
    `),
    ).toMatchInlineSnapshot(`
      [
        {
          "globs": [
            "/dir/**",
          ],
          "options": {
            "query": "?foo=bar&raw=true",
          },
          "start": 21,
        },
      ]
    `)
  })

  it('options with base', async () => {
    expect(
      await run(`
    import.meta.glob('./**/dir/*.md', {
      base: './path/to/base'
    })
    `),
    ).toMatchInlineSnapshot(`
      [
        {
          "globs": [
            "./**/dir/*.md",
          ],
          "options": {
            "base": "./path/to/base",
          },
          "start": 5,
        },
      ]
    `)
  })

  it('options with unary expression', async () => {
    expect(await run(`import.meta.glob('./dir/*.js', { eager: !false })`))
      .toMatchInlineSnapshot(`
      [
        {
          "globs": [
            "./dir/*.js",
          ],
          "options": {
            "eager": true,
          },
          "start": 0,
        },
      ]
    `)
  })

  it('options with template literal', async () => {
    expect(await run("import.meta.glob('./dir/*.js', { import: `default` })"))
      .toMatchInlineSnapshot(`
      [
        {
          "globs": [
            "./dir/*.js",
          ],
          "options": {
            "import": "default",
          },
          "start": 0,
        },
      ]
    `)
  })

  it('options with static spread and computed key', async () => {
    expect(
      await run(
        `import.meta.glob('./dir/*.js', { ...{ eager: true }, ['import']: 'default' })`,
      ),
    ).toMatchInlineSnapshot(`
      [
        {
          "globs": [
            "./dir/*.js",
          ],
          "options": {
            "eager": true,
            "import": "default",
          },
          "start": 0,
        },
      ]
    `)
  })

  it('options query with static spread', async () => {
    expect(
      await run(
        `import.meta.glob('./dir/*.js', { query: { ...{ foo: 'bar' } } })`,
      ),
    ).toMatchInlineSnapshot(`
      [
        {
          "globs": [
            "./dir/*.js",
          ],
          "options": {
            "query": "?foo=bar",
          },
          "start": 0,
        },
      ]
    `)
  })

  it('object properties - 1', async () => {
    expect(
      await run(`
    export const pageFiles = {
      '.page': import.meta.glob('/**/*.page.*([a-zA-Z0-9])')
};`),
    ).toMatchInlineSnapshot(`
  [
    {
      "globs": [
        "/**/*.page.*([a-zA-Z0-9])",
      ],
      "options": {},
      "start": 47,
    },
  ]
`)
  })

  it('object properties - 2', async () => {
    expect(
      await run(`
    export const pageFiles = {
      '.page': import.meta.glob('/**/*.page.*([a-zA-Z0-9])'),
};`),
    ).toMatchInlineSnapshot(`
  [
    {
      "globs": [
        "/**/*.page.*([a-zA-Z0-9])",
      ],
      "options": {},
      "start": 47,
    },
  ]
`)
  })

  it('object properties - 3', async () => {
    expect(
      await run(`
    export const pageFiles = {
      '.page.client': import.meta.glob('/**/*.page.client.*([a-zA-Z0-9])'),
      '.page.server': import.meta.glob('/**/*.page.server.*([a-zA-Z0-9])'),
};`),
    ).toMatchInlineSnapshot(`
  [
    {
      "globs": [
        "/**/*.page.client.*([a-zA-Z0-9])",
      ],
      "options": {},
      "start": 54,
    },
    {
      "globs": [
        "/**/*.page.server.*([a-zA-Z0-9])",
      ],
      "options": {},
      "start": 130,
    },
  ]
`)
  })

  it('array item', async () => {
    expect(
      await run(`
    export const pageFiles = [
      import.meta.glob('/**/*.page.client.*([a-zA-Z0-9])'),
      import.meta.glob('/**/*.page.server.*([a-zA-Z0-9])'),
    ]`),
    ).toMatchInlineSnapshot(`
      [
        {
          "globs": [
            "/**/*.page.client.*([a-zA-Z0-9])",
          ],
          "options": {},
          "start": 38,
        },
        {
          "globs": [
            "/**/*.page.server.*([a-zA-Z0-9])",
          ],
          "options": {},
          "start": 98,
        },
      ]
    `)
  })
})

describe('parse negatives', async () => {
  it('syntax error', async () => {
    const error = (await runError('import.meta.glob(')) as Error & {
      pos: number
    }
    expect(error).toMatchInlineSnapshot(
      '[Error: Invalid glob import syntax: Close parenthesis not found]',
    )
    expect(error.pos).toBe(0)
  })

  it('empty', async () => {
    const error = (await runError('import.meta.glob()')) as Error & {
      pos: number
    }
    expect(error).toMatchInlineSnapshot(
      '[Error: Invalid glob import syntax: Expected 1-2 arguments, but got 0]',
    )
    expect(error.pos).toBe(0)
  })

  it('3 args', async () => {
    const error = (await runError('import.meta.glob("", {}, {})')) as Error & {
      pos: number
    }
    expect(error).toMatchInlineSnapshot(
      '[Error: Invalid glob import syntax: Expected 1-2 arguments, but got 3]',
    )
    expect(error.pos).toBe(25)
  })

  it('in string', async () => {
    expect(await runError('"import.meta.glob()"')).toBeUndefined()
  })

  it('variable', async () => {
    const error = (await runError('import.meta.glob(hey)')) as Error & {
      pos: number
    }
    expect(error).toMatchInlineSnapshot(
      '[Error: Invalid glob import syntax: Could only use literals]',
    )
    expect(error.pos).toBe(17)
  })

  it('template', async () => {
    const error = (await runError('import.meta.glob(`hi ${hey}`)')) as Error & {
      pos: number
    }
    expect(error).toMatchInlineSnapshot(
      '[Error: Invalid glob import syntax: Expected glob to be a string, but got dynamic template literal]',
    )
    expect(error.pos).toBe(17)
  })

  it('template with unicode', async () => {
    expect(await run('import.meta.glob(`/\u0068\u0065\u006c\u006c\u006f`)'))
      .toMatchInlineSnapshot(`
      [
        {
          "globs": [
            "/hello",
          ],
          "options": {},
          "start": 0,
        },
      ]
    `)
  })

  it('template without expressions', async () => {
    expect(await run('import.meta.glob(`/**/*.page.client.*([a-zA-Z0-9])`)'))
      .toMatchInlineSnapshot(`
      [
        {
          "globs": [
            "/**/*.page.client.*([a-zA-Z0-9])",
          ],
          "options": {},
          "start": 0,
        },
      ]
    `)
  })

  it('be string', async () => {
    const error = (await runError('import.meta.glob(1)')) as Error & {
      pos: number
    }
    expect(error).toMatchInlineSnapshot(
      '[Error: Invalid glob import syntax: Expected glob to be a string, but got "number"]',
    )
    expect(error.pos).toBe(17)
  })

  it('be array variable', async () => {
    const arrayError = (await runError('import.meta.glob([hey])')) as Error & {
      pos: number
    }
    expect(arrayError).toMatchInlineSnapshot(
      '[Error: Invalid glob import syntax: Could only use literals]',
    )
    expect(arrayError.pos).toBe(18)
    const secondItemError = (await runError(
      'import.meta.glob(["1", hey])',
    )) as Error & {
      pos: number
    }
    expect(secondItemError).toMatchInlineSnapshot(
      '[Error: Invalid glob import syntax: Could only use literals]',
    )
    expect(secondItemError.pos).toBe(23)
  })

  it('options', async () => {
    const identifierError = (await runError(
      'import.meta.glob("hey", hey)',
    )) as Error & { pos: number }
    expect(identifierError).toMatchInlineSnapshot(
      '[Error: Invalid glob import syntax: Expected the second argument to be an object literal, but got "Identifier"]',
    )
    expect(identifierError.pos).toBe(24)
    const arrayError = (await runError(
      'import.meta.glob("hey", [])',
    )) as Error & { pos: number }
    expect(arrayError).toMatchInlineSnapshot(
      '[Error: Invalid glob import syntax: Expected the second argument to be an object literal, but got "ArrayExpression"]',
    )
    expect(arrayError.pos).toBe(24)
  })

  it('options props', async () => {
    const unknownOptionCode = 'import.meta.glob("hey", { hey: 1 })'
    const unknownOptionError = (await runError(unknownOptionCode)) as Error & {
      pos: number
    }
    expect(unknownOptionError).toMatchInlineSnapshot(
      '[Error: Unknown glob option "hey"]',
    )
    expect(unknownOptionError.pos).toBe(
      unknownOptionCode.indexOf('hey', unknownOptionCode.indexOf('{')),
    )
    expect(
      await runError('import.meta.glob("hey", { import: hey })'),
    ).toMatchInlineSnapshot(
      '[Error: Vite is unable to parse the glob options as the value is not static]',
    )
    const invalidOptionCode = 'import.meta.glob("hey", { eager: 123 })'
    const invalidOptionError = (await runError(invalidOptionCode)) as Error & {
      pos: number
    }
    expect(invalidOptionError).toMatchInlineSnapshot(
      '[Error: Expected glob option "eager" to be of type boolean, but got number]',
    )
    expect(invalidOptionError.pos).toBe(invalidOptionCode.indexOf('123'))
  })

  it('options with', async () => {
    expect(
      await runError('import.meta.glob("./*.js", { with: null })'),
    ).toHaveProperty('message', 'Expected glob option "with" to be an object')
    expect(
      await runError('import.meta.glob("./*.js", { with: [] })'),
    ).toHaveProperty('message', 'Expected glob option "with" to be an object')
    expect(
      await runError('import.meta.glob("./*.js", { with: { type: 1 } })'),
    ).toHaveProperty(
      'message',
      'Expected glob option "with.type" to be of type string, but got number',
    )
  })

  it('options query', async () => {
    expect(
      await runError('import.meta.glob("./*.js", { as: "raw", query: "hi" })'),
    ).toMatchInlineSnapshot(
      '[Error: Options "as" and "query" cannot be used together]',
    )
    expect(
      await runError('import.meta.glob("./*.js", { query: 123 })'),
    ).toMatchInlineSnapshot(
      '[Error: Expected glob option "query" to be of type object or string, but got number]',
    )
    const invalidQueryCode =
      'import.meta.glob("./*.js", { query: { foo: {} } })'
    const invalidQueryError = (await runError(invalidQueryCode)) as Error & {
      pos: number
    }
    expect(invalidQueryError).toMatchInlineSnapshot(
      '[Error: Expected glob option "query.foo" to be of type string, number, or boolean, but got object]',
    )
    expect(invalidQueryError.pos).toBe(invalidQueryCode.indexOf('{}'))
    expect(
      await runError('import.meta.glob("./*.js", { query: { foo: hey } })'),
    ).toMatchInlineSnapshot(
      '[Error: Vite is unable to parse the glob options as the value is not static]',
    )
    expect(
      await runError(
        'import.meta.glob("./*.js", { query: { foo: 123, ...a } })',
      ),
    ).toMatchInlineSnapshot(
      '[Error: Vite is unable to parse the glob options as the value is not static]',
    )
  })

  it('options non-static values', async () => {
    // shorthand property
    const shorthandCode = 'import.meta.glob("./a.js", { eager })'
    const shorthandError = (await runError(shorthandCode)) as Error & {
      pos: number
    }
    expect(shorthandError).toMatchInlineSnapshot(
      '[Error: Vite is unable to parse the glob options as the value is not static]',
    )
    expect(shorthandError.pos).toBe(
      shorthandCode.indexOf('eager', shorthandCode.indexOf('{')),
    )
    // binary expressions are not statically evaluated
    const binaryCode = `import.meta.glob("./a.js", { import: 'de' + 'fault' })`
    const binaryError = (await runError(binaryCode)) as Error & {
      pos: number
    }
    expect(binaryError).toMatchInlineSnapshot(
      '[Error: Vite is unable to parse the glob options as the value is not static]',
    )
    expect(binaryError.pos).toBe(binaryCode.indexOf(`'de'`))
    // dynamic template literal
    const templateCode = 'import.meta.glob("./a.js", { import: `de${x}fault` })'
    const templateError = (await runError(templateCode)) as Error & {
      pos: number
    }
    expect(templateError).toMatchInlineSnapshot(
      '[Error: Vite is unable to parse the glob options as the value is not static]',
    )
    expect(templateError.pos).toBe(templateCode.indexOf('`'))
    // dynamic computed key
    const computedKeyCode = 'import.meta.glob("./a.js", { [hey]: 1 })'
    const computedKeyError = (await runError(computedKeyCode)) as Error & {
      pos: number
    }
    expect(computedKeyError).toMatchInlineSnapshot(
      '[Error: Vite is unable to parse the glob options as the value is not static]',
    )
    expect(computedKeyError.pos).toBe(computedKeyCode.indexOf('hey'))
  })

  it('options numeric key', async () => {
    const numericKeyCode = 'import.meta.glob("./a.js", { 0: "x" })'
    const numericKeyError = (await runError(numericKeyCode)) as Error & {
      pos: number
    }
    expect(numericKeyError).toMatchInlineSnapshot(
      `[Error: Unknown glob option "0"]`,
    )
    expect(numericKeyError.pos).toBe(numericKeyCode.indexOf('0'))
  })

  it('options duplicate key, last one wins', async () => {
    const duplicateCode =
      'import.meta.glob("./a.js", { eager: true, eager: 1 })'
    const duplicateError = (await runError(duplicateCode)) as Error & {
      pos: number
    }
    expect(duplicateError).toMatchInlineSnapshot(
      '[Error: Expected glob option "eager" to be of type boolean, but got number]',
    )
    expect(duplicateError.pos).toBe(duplicateCode.lastIndexOf('1'))
  })

  it('options base', async () => {
    expect(
      await runError('import.meta.glob("./*.js", { base: 1 })'),
    ).toMatchInlineSnapshot(
      '[Error: Expected glob option "base" to be of type string, but got number]',
    )
    expect(
      await runError('import.meta.glob("./*.js", { base: "foo" })'),
    ).toMatchInlineSnapshot(
      "[Error: Option \"base\" must start with '/', './' or '../', but got \"foo\"]",
    )
    expect(
      await runError('import.meta.glob("./*.js", { base: "!/foo" })'),
    ).toMatchInlineSnapshot('[Error: Option "base" cannot start with "!"]')
  })

  it('invalid glob', async () => {
    const code = 'import.meta.glob("foo")'
    const error = (await runError(code)) as Error & { pos: number }
    expect(error).toMatchInlineSnapshot(
      `[Error: Invalid glob: "foo" (resolved: "foo"). It must start with '/' or './']`,
    )
    expect(error.pos).toBe(code.indexOf('"foo"'))

    const arrayCode = 'import.meta.glob(["/a/*", "foo"])'
    const arrayError = (await runError(arrayCode)) as Error & { pos: number }
    expect(arrayError).toMatchInlineSnapshot(
      `[Error: Invalid glob: "foo" (resolved: "foo"). It must start with '/' or './']`,
    )
    expect(arrayError.pos).toBe(arrayCode.indexOf('"foo"'))
  })
})
