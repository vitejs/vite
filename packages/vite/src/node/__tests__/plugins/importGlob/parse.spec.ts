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
