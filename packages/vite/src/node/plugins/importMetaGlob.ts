import { isAbsolute, posix } from 'node:path'
import MagicString from 'magic-string'
import colors from 'picocolors'
import picomatch from 'picomatch'
import type { CustomPluginOptions, RollupError } from 'rolldown'
import { viteImportGlobPlugin as nativeImportGlobPlugin } from 'rolldown/experimental'
import { parseAstAsync } from 'rolldown/parseAst'
import type { ESTree } from 'rolldown/utils'
import { stripLiteral } from 'strip-literal'
import { escapePath, glob } from 'tinyglobby'
import { stringifyQuery } from 'ufo'
import type { GeneralImportGlobOptions } from '#types/importGlob'
import { slash } from '../../shared/utils'
import type { ResolvedConfig } from '../config'
import type { Environment } from '../environment'
import type { Logger } from '../logger'
import type { Plugin } from '../plugin'
import type { EnvironmentModuleNode } from '../server/moduleGraph'
import { normalizePath, transformStableResult } from '../utils'

export interface ParsedImportGlob {
  index: number
  globs: string[]
  globsResolved: string[]
  isRelative: boolean
  options: ParsedGeneralImportGlobOptions
  start: number
  end: number
  onlyKeys: boolean
  onlyValues: boolean
}

interface ParsedGeneralImportGlobOptions extends GeneralImportGlobOptions {
  query?: string
}

export function importGlobPlugin(config: ResolvedConfig): Plugin {
  const importGlobMaps = new Map<
    Environment,
    Map<string, Array<(file: string) => boolean>>
  >()

  return {
    name: 'vite:import-glob',
    perEnvironmentStartEndDuringDev: true,
    applyToEnvironment(environment) {
      if (environment.config.isBundled) {
        return nativeImportGlobPlugin({
          root: environment.config.root,
          sourcemap:
            environment.config.command !== 'build' ||
            !!environment.config.build.sourcemap,
          restoreQueryExtension:
            environment.config.experimental.importGlobRestoreExtension,
        })
      }
      return true
    },
    buildStart() {
      importGlobMaps.delete(this.environment)
    },
    transform: {
      filter: { code: 'import.meta.glob' },
      async handler(code, id) {
        const result = await transformGlobImport(
          code,
          id,
          config.root,
          (im, _, options) =>
            this.resolve(im, id, options).then((i) => i?.id || im),
          config.experimental.importGlobRestoreExtension,
          config.logger,
        )
        if (result) {
          if (!importGlobMaps.has(this.environment)) {
            importGlobMaps.set(this.environment, new Map())
          }

          const globMatchers = result.matches.map((i) => {
            const affirmed: string[] = []
            const negated: string[] = []
            for (const glob of i.globsResolved) {
              if (glob[0] === '!') {
                negated.push(glob.slice(1))
              } else {
                affirmed.push(glob)
              }
            }
            const affirmedMatcher = picomatch(affirmed, {
              noextglob: true,
              dot: !!i.options.exhaustive,
              nocase: !(i.options.caseSensitive ?? true),
              ignore: i.options.exhaustive ? [] : ['**/node_modules/**'],
            })
            const negatedMatcher = picomatch(negated, {
              noextglob: true,
              dot: !!i.options.exhaustive,
              nocase: !(i.options.caseSensitive ?? true),
              ignore: i.options.exhaustive ? [] : ['**/node_modules/**'],
            })

            return (file: string) => {
              // (glob1 || glob2) && !(glob3 || glob4)...
              return (
                (affirmed.length === 0 || affirmedMatcher(file)) &&
                !(negated.length > 0 && negatedMatcher(file))
              )
            }
          })
          importGlobMaps.get(this.environment)!.set(id, globMatchers)

          return transformStableResult(result.s, id, config)
        }
      },
    },
    hotUpdate({ type, file, modules: oldModules }) {
      if (type === 'update') return

      const importGlobMap = importGlobMaps.get(this.environment)
      if (!importGlobMap) return

      const modules: EnvironmentModuleNode[] = []
      for (const [id, globMatchers] of importGlobMap) {
        if (globMatchers.some((matcher) => matcher(file))) {
          const mod = this.environment.moduleGraph.getModuleById(id)
          if (mod) modules.push(mod)
        }
      }
      return modules.length > 0 ? [...oldModules, ...modules] : undefined
    },
  }
}

const importGlobRE = /\bimport\.meta\.glob(?:<\w+>)?\s*\(/g
const objectKeysRE = /\bObject\.keys\(\s*$/
const objectValuesRE = /\bObject\.values\(\s*$/

const knownOptions = {
  as: ['string'],
  eager: ['boolean'],
  import: ['string'],
  with: ['object'],
  exhaustive: ['boolean'],
  query: ['object', 'string'],
  base: ['string'],
  caseSensitive: ['boolean'],
}

const forceDefaultAs = ['raw', 'url']

function err(e: string, pos: number) {
  const error = new Error(e) as RollupError
  error.pos = pos
  return error
}

function findObjectProperty(
  object: ESTree.ObjectExpression,
  key: string,
): ESTree.ObjectProperty | ESTree.ObjectMethodProperty | undefined {
  for (let i = object.properties.length - 1; i >= 0; i--) {
    const property = object.properties[i]
    if (property.type !== 'Property') continue
    const propertyKey =
      property.key.type === 'Identifier'
        ? property.key.name
        : property.key.type === 'Literal' &&
            (typeof property.key.value === 'string' ||
              typeof property.key.value === 'number')
          ? String(property.key.value)
          : undefined
    if (propertyKey === key) return property
  }
}

function parseGlobOptions(
  optsStartIndex: number,
  optionsNode: ESTree.ObjectExpression,
  logger?: Logger,
): ParsedGeneralImportGlobOptions {
  const nodePos = (node: ESTree.Node) =>
    optsStartIndex - optionsNode.start + node.start
  const notStaticErr = (node: ESTree.Node) =>
    err(
      'Vite is unable to parse the glob options as the value is not static',
      nodePos(node),
    )

  const evaluateStaticValue = (node: ESTree.Expression): unknown => {
    switch (node.type) {
      case 'Literal':
        return node.value
      case 'TemplateLiteral': {
        if (node.expressions.length !== 0 || node.quasis.length !== 1) {
          throw notStaticErr(node)
        }
        return node.quasis[0].value.cooked
      }
      case 'UnaryExpression': {
        const argument = evaluateStaticValue(node.argument)
        switch (node.operator) {
          case '-':
            return -(argument as number)
          case '+':
            return +(argument as number)
          case '!':
            return !argument
          case '~':
            return ~(argument as number)
          case 'void':
            return undefined
          default:
            throw notStaticErr(node)
        }
      }
      case 'ObjectExpression': {
        const object: Record<string, unknown> = {}
        for (const property of node.properties) {
          if (property.type === 'SpreadElement') {
            Object.assign(object, evaluateSpreadObject(property))
          } else {
            object[evaluatePropertyKey(property)] = evaluateStaticValue(
              property.value as ESTree.Expression,
            )
          }
        }
        return object
      }
      case 'ArrayExpression': {
        const array: unknown[] = []
        for (const element of node.elements) {
          if (!element) {
            array.push(undefined)
          } else if (element.type === 'SpreadElement') {
            const value = evaluateStaticValue(
              element.argument as ESTree.Expression,
            )
            if (!Array.isArray(value)) throw notStaticErr(element)
            array.push(...value)
          } else {
            array.push(evaluateStaticValue(element))
          }
        }
        return array
      }
      default:
        throw notStaticErr(node)
    }
  }
  const evaluateSpreadObject = (
    spread: ESTree.SpreadElement,
  ): Record<string, unknown> => {
    const value = evaluateStaticValue(spread.argument as ESTree.Expression)
    if (typeof value !== 'object' || value == null || Array.isArray(value)) {
      throw notStaticErr(spread)
    }
    return value as Record<string, unknown>
  }
  const evaluatePropertyKey = (
    property: ESTree.ObjectProperty | ESTree.ObjectMethodProperty,
  ): string => {
    const key = property.key
    if (!property.computed && key.type === 'Identifier') return key.name
    const value = evaluateStaticValue(key as ESTree.Expression)
    if (typeof value !== 'string' && typeof value !== 'number') {
      throw notStaticErr(key)
    }
    return String(value)
  }

  const opts: GeneralImportGlobOptions = {}
  const optionPositions = new Map<
    string,
    { keyPos: number; valuePos: number; valueNode?: ESTree.Expression }
  >()
  for (const property of optionsNode.properties) {
    if (property.type === 'SpreadElement') {
      const spread = evaluateSpreadObject(property)
      for (const key in spread) {
        ;(opts as Record<string, unknown>)[key] = spread[key]
        optionPositions.set(key, {
          keyPos: nodePos(property),
          valuePos: nodePos(property),
        })
      }
      continue
    }
    if (property.kind !== 'init' || property.method) {
      throw notStaticErr(property.value as ESTree.Expression)
    }
    const key = evaluatePropertyKey(property)
    const valueNode = property.value as ESTree.Expression
    ;(opts as Record<string, unknown>)[key] = evaluateStaticValue(valueNode)
    optionPositions.set(key, {
      keyPos: nodePos(property.key),
      valuePos: nodePos(valueNode),
      valueNode,
    })
  }
  const optionPos = (key: string, target: 'key' | 'value' = 'value') => {
    const positions = optionPositions.get(key)!
    return target === 'key' ? positions.keyPos : positions.valuePos
  }

  for (const key in opts) {
    if (!(key in knownOptions)) {
      throw err(`Unknown glob option "${key}"`, optionPos(key, 'key'))
    }
    const allowedTypes = knownOptions[key as keyof typeof knownOptions]
    const valueType = typeof opts[key as keyof GeneralImportGlobOptions]
    if (!allowedTypes.includes(valueType)) {
      throw err(
        `Expected glob option "${key}" to be of type ${allowedTypes.join(
          ' or ',
        )}, but got ${valueType}`,
        optionPos(key),
      )
    }
  }

  if (opts.base) {
    if (opts.base[0] === '!') {
      throw err('Option "base" cannot start with "!"', optionPos('base'))
    } else if (
      opts.base[0] !== '/' &&
      !opts.base.startsWith('./') &&
      !opts.base.startsWith('../')
    ) {
      throw err(
        `Option "base" must start with '/', './' or '../', but got "${opts.base}"`,
        optionPos('base'),
      )
    }
  }

  if (typeof opts.query === 'object') {
    const queryNode = optionPositions.get('query')!.valueNode
    for (const key in opts.query) {
      const value = opts.query[key]
      if (!['string', 'number', 'boolean'].includes(typeof value)) {
        let pos = optionPos('query')
        if (queryNode?.type === 'ObjectExpression') {
          const property = findObjectProperty(queryNode, key)
          if (property) pos = nodePos(property.value as ESTree.Expression)
        }
        throw err(
          `Expected glob option "query.${key}" to be of type string, number, or boolean, but got ${typeof value}`,
          pos,
        )
      }
    }
    // normalize query as string so it's easier to handle later
    opts.query = stringifyQuery(opts.query)
  }

  if (opts.with !== undefined) {
    if (opts.with == null || Array.isArray(opts.with)) {
      throw err('Expected glob option "with" to be an object', optsStartIndex)
    }
    for (const [key, value] of Object.entries(opts.with)) {
      if (typeof value !== 'string') {
        throw err(
          `Expected glob option "with.${key}" to be of type string, but got ${typeof value}`,
          optsStartIndex,
        )
      }
    }
  }

  if (opts.as && logger) {
    const importSuggestion = forceDefaultAs.includes(opts.as)
      ? `, import: 'default'`
      : ''
    logger.warn(
      colors.yellow(
        `The glob option "as" has been deprecated in favour of "query". Please update \`as: '${opts.as}'\` to \`query: '?${opts.as}'${importSuggestion}\`.`,
      ),
    )
  }

  // validate `import` option based on `as` option
  if (opts.as && forceDefaultAs.includes(opts.as)) {
    if (opts.import && opts.import !== 'default' && opts.import !== '*')
      throw err(
        `Option "import" can only be "default" or "*" when "as" is "${opts.as}", but got "${opts.import}"`,
        optionPos('import'),
      )
    opts.import = opts.import || 'default'
  }

  if (opts.as && opts.query)
    throw err(
      'Options "as" and "query" cannot be used together',
      optionPos('query', 'key'),
    )

  if (opts.as) opts.query = opts.as

  if (opts.query && opts.query[0] !== '?') opts.query = `?${opts.query}`

  return opts as ParsedGeneralImportGlobOptions
}

export async function parseImportGlob(
  code: string,
  importer: string | undefined,
  root: string,
  resolveId: IdResolver,
  logger?: Logger,
): Promise<ParsedImportGlob[]> {
  let cleanCode: string
  try {
    cleanCode = stripLiteral(code)
  } catch {
    // skip invalid js code
    return []
  }
  const matches = [...cleanCode.matchAll(importGlobRE)]

  const tasks = matches.map(async (match, index) => {
    const start = match.index!

    const err = (msg: string, pos: number = start) => {
      const e = new Error(`Invalid glob import syntax: ${msg}`)
      ;(e as any).pos = pos
      return e
    }

    const end =
      findCorrespondingCloseParenthesisPosition(
        cleanCode,
        start + match[0].length,
      ) + 1
    if (end <= 0) {
      throw err('Close parenthesis not found')
    }

    const statementCode = code.slice(start, end)

    const rootAst = (await parseAstAsync(statementCode)).body[0]
    if (rootAst.type !== 'ExpressionStatement') {
      throw err(`Expect CallExpression, got ${rootAst.type}`)
    }
    const ast = rootAst.expression
    if (ast.type !== 'CallExpression') {
      throw err(`Expect CallExpression, got ${ast.type}`)
    }
    if (ast.arguments.length < 1 || ast.arguments.length > 2)
      throw err(
        `Expected 1-2 arguments, but got ${ast.arguments.length}`,
        ast.arguments.length > 2 ? start + ast.arguments[2].start : start,
      )

    const arg1 = ast.arguments[0]
    const arg2 = ast.arguments[1]

    const globs: string[] = []
    const globsPos: number[] = []

    const validateLiteral = (
      element: ESTree.Expression | ESTree.SpreadElement | null,
    ) => {
      if (!element) return
      if (element.type === 'Literal') {
        if (typeof element.value !== 'string')
          throw err(
            `Expected glob to be a string, but got "${typeof element.value}"`,
            start + element.start,
          )
        globs.push(element.value)
        globsPos.push(start + element.start)
      } else if (element.type === 'TemplateLiteral') {
        if (element.expressions.length !== 0) {
          throw err(
            `Expected glob to be a string, but got dynamic template literal`,
            start + element.start,
          )
        }
        globs.push(element.quasis[0].value.raw)
        globsPos.push(start + element.start)
      } else {
        throw err('Could only use literals', start + element.start)
      }
    }

    if (arg1.type === 'ArrayExpression') {
      for (const element of arg1.elements) {
        validateLiteral(element)
      }
    } else {
      validateLiteral(arg1)
    }

    // arg2
    let options: ParsedGeneralImportGlobOptions = {}
    if (arg2) {
      if (arg2.type !== 'ObjectExpression')
        throw err(
          `Expected the second argument to be an object literal, but got "${arg2.type}"`,
          start + arg2.start,
        )

      options = parseGlobOptions(start + arg2.start, arg2, logger)
    }

    const globsResolved = await Promise.all(
      globs.map((glob, i) =>
        toAbsoluteGlob(glob, root, importer, resolveId, options.base).catch(
          (e: unknown) => {
            if (e instanceof Error) {
              ;(e as RollupError).pos ??= globsPos[i]
            }
            throw e
          },
        ),
      ),
    )
    const isRelative = globs.every((i) => '.!'.includes(i[0]))
    const sliceCode = cleanCode.slice(0, start)
    const onlyKeys = objectKeysRE.test(sliceCode)
    let onlyValues = false
    if (!onlyKeys) {
      onlyValues = objectValuesRE.test(sliceCode)
    }

    return {
      index,
      globs,
      globsResolved,
      isRelative,
      options,
      start,
      end,
      onlyKeys,
      onlyValues,
    }
  })

  return (await Promise.all(tasks)).filter(Boolean)
}

function findCorrespondingCloseParenthesisPosition(
  cleanCode: string,
  openPos: number,
) {
  const closePos = cleanCode.indexOf(')', openPos)
  if (closePos < 0) return -1

  if (!cleanCode.slice(openPos, closePos).includes('(')) return closePos

  let remainingParenthesisCount = 0
  const cleanCodeLen = cleanCode.length
  for (let pos = openPos; pos < cleanCodeLen; pos++) {
    switch (cleanCode[pos]) {
      case '(': {
        remainingParenthesisCount++
        break
      }
      case ')': {
        remainingParenthesisCount--
        if (remainingParenthesisCount <= 0) {
          return pos
        }
      }
    }
  }
  return -1
}

const importPrefix = '__vite_glob_'

const { basename, dirname, relative } = posix

export interface TransformGlobImportResult {
  s: MagicString
  matches: ParsedImportGlob[]
  files: Set<string>
}

/**
 * @param optimizeExport for dynamicImportVar plugin don't need to optimize export.
 */
export async function transformGlobImport(
  code: string,
  id: string,
  root: string,
  resolveId: IdResolver,
  restoreQueryExtension = false,
  logger?: Logger,
): Promise<TransformGlobImportResult | null> {
  id = slash(id)
  root = slash(root)
  const isVirtual = isVirtualModule(id)
  const dir = isVirtual ? undefined : dirname(id)
  const matches = await parseImportGlob(
    code,
    isVirtual ? undefined : id,
    root,
    resolveId,
    logger,
  )
  const matchedFiles = new Set<string>()

  if (!matches.length) return null

  const s = new MagicString(code)

  const staticImports = (
    await Promise.all(
      matches.map(
        async ({
          globsResolved,
          isRelative,
          options,
          index,
          start,
          end,
          onlyKeys,
          onlyValues,
        }) => {
          if (!dir && !options.base && isRelative) {
            const error = new Error(
              "In virtual modules, all globs must start with '/'",
            ) as RollupError
            error.pos = start
            throw error
          }

          const cwd = getCommonBase(globsResolved) ?? root
          const files = (
            await glob(globsResolved, {
              absolute: true,
              cwd,
              dot: !!options.exhaustive,
              expandDirectories: false,
              caseSensitiveMatch: options.caseSensitive ?? true,
              ignore: options.exhaustive ? [] : ['**/node_modules/**'],
              extglob: false,
            })
          )
            .filter((file) => file !== id)
            .sort()

          const objectProps: string[] = []
          const staticImports: string[] = []
          let importAttributes = ''
          if (!onlyKeys && options.with && Object.keys(options.with).length) {
            const attributes = JSON.stringify(options.with)
            importAttributes = options.eager
              ? ` with ${attributes}`
              : `, { with: ${attributes} }`
          }

          const resolvePaths = (file: string) => {
            if (!dir) {
              const importPath = `/${relative(root, file)}`
              let filePath = options.base
                ? `${relative(posix.join(root, options.base), file)}`
                : importPath
              if (
                options.base &&
                !filePath.startsWith('./') &&
                !filePath.startsWith('../')
              ) {
                filePath = `./${filePath}`
              }
              return { filePath, importPath }
            }

            let importPath = relative(dir, file)
            if (!importPath.startsWith('./') && !importPath.startsWith('../')) {
              importPath = `./${importPath}`
            }

            let filePath: string
            if (options.base) {
              const resolvedBasePath = options.base[0] === '/' ? root : dir
              filePath = relative(
                posix.join(resolvedBasePath, options.base),
                file,
              )
              if (!filePath.startsWith('./') && !filePath.startsWith('../')) {
                filePath = `./${filePath}`
              }
            } else if (isRelative) {
              filePath = importPath
            } else {
              filePath = relative(root, file)
              if (!filePath.startsWith('./') && !filePath.startsWith('../')) {
                filePath = `/${filePath}`
              }
            }

            return { filePath, importPath }
          }

          files.forEach((file, i) => {
            const paths = resolvePaths(file)
            const filePath = paths.filePath
            let importPath = paths.importPath
            let importQuery = options.query ?? ''

            if (onlyKeys) {
              objectProps.push(`${JSON.stringify(filePath)}: 0`)
              return
            }

            if (importQuery && importQuery !== '?raw') {
              const fileExtension = basename(file).split('.').slice(-1)[0]
              if (fileExtension && restoreQueryExtension)
                importQuery = `${importQuery}&lang.${fileExtension}`
            }

            importPath = `${importPath}${importQuery}`

            const importKey =
              options.import && options.import !== '*'
                ? options.import
                : undefined

            if (options.eager) {
              const variableName = `${importPrefix}${index}_${i}`
              const expression = importKey
                ? `{ ${importKey} as ${variableName} }`
                : `* as ${variableName}`
              staticImports.push(
                `import ${expression} from ${JSON.stringify(importPath)}${importAttributes}`,
              )
              objectProps.push(
                onlyValues
                  ? `${variableName}`
                  : `${JSON.stringify(filePath)}: ${variableName}`,
              )
            } else {
              let importStatement = `import(${JSON.stringify(importPath)}${importAttributes})`
              if (importKey)
                importStatement += `.then(m => m[${JSON.stringify(importKey)}])`
              objectProps.push(
                onlyValues
                  ? `() => ${importStatement}`
                  : `${JSON.stringify(filePath)}: () => ${importStatement}`,
              )
            }
          })

          files.forEach((i) => matchedFiles.add(i))

          const originalLineBreakCount =
            code.slice(start, end).match(/\n/g)?.length ?? 0
          const lineBreaks =
            originalLineBreakCount > 0
              ? '\n'.repeat(originalLineBreakCount)
              : ''
          let replacement = ''
          if (onlyKeys) {
            replacement = `{${objectProps.join(',')}${lineBreaks}}`
          } else if (onlyValues) {
            replacement = `[${objectProps.join(',')}${lineBreaks}]`
          } else {
            replacement = `/* #__PURE__ */ Object.assign({${objectProps.join(
              ',',
            )}${lineBreaks}})`
          }

          s.overwrite(start, end, replacement)

          return staticImports
        },
      ),
    )
  ).flat()

  if (staticImports.length) s.prepend(`${staticImports.join(';')};`)

  return {
    s,
    matches,
    files: matchedFiles,
  }
}

type IdResolver = (
  id: string,
  importer?: string,
  options?: {
    attributes?: Record<string, string>
    custom?: CustomPluginOptions
    isEntry?: boolean
    skipSelf?: boolean
  },
) => Promise<string | undefined> | string | undefined

function globSafePath(path: string) {
  // slash path to ensure \ is converted to / as \ could lead to a double escape scenario
  return escapePath(normalizePath(path))
}

function lastNthChar(str: string, n: number) {
  return str.charAt(str.length - 1 - n)
}

function globSafeResolvedPath(resolved: string, glob: string) {
  // we have to escape special glob characters in the resolved path, but keep the user specified globby suffix
  // walk back both strings until a character difference is found
  // then slice up the resolved path at that pos and escape the first part
  let numEqual = 0
  const maxEqual = Math.min(resolved.length, glob.length)
  while (
    numEqual < maxEqual &&
    lastNthChar(resolved, numEqual) === lastNthChar(glob, numEqual)
  ) {
    numEqual += 1
  }
  const staticPartEnd = resolved.length - numEqual
  const staticPart = resolved.slice(0, staticPartEnd)
  const dynamicPart = resolved.slice(staticPartEnd)
  return globSafePath(staticPart) + dynamicPart
}

export async function toAbsoluteGlob(
  glob: string,
  root: string,
  importer: string | undefined,
  resolveId: IdResolver,
  base?: string,
): Promise<string> {
  let pre = ''
  if (glob[0] === '!') {
    pre = '!'
    glob = glob.slice(1)
  }
  root = globSafePath(root)
  let dir
  if (base) {
    if (base[0] === '/') {
      dir = posix.join(root, base)
    } else {
      dir = posix.resolve(
        importer ? globSafePath(dirname(importer)) : root,
        base,
      )
    }
  } else {
    dir = importer ? globSafePath(dirname(importer)) : root
  }

  if (glob[0] === '/') return pre + posix.join(root, glob.slice(1))
  if (glob.startsWith('./')) return pre + posix.join(dir, glob.slice(2))
  if (glob.startsWith('../')) return pre + posix.join(dir, glob)
  if (glob.startsWith('**')) return pre + glob

  const isSubImportsPattern = glob[0] === '#' && glob.includes('*')

  const resolved = normalizePath(
    (await resolveId(glob, importer, {
      custom: { 'vite:import-glob': { isSubImportsPattern } },
    })) || glob,
  )
  if (isAbsolute(resolved)) {
    return pre + globSafeResolvedPath(resolved, glob)
  }

  throw new Error(
    `Invalid glob: "${glob}" (resolved: "${resolved}"). It must start with '/' or './'`,
  )
}

export function getCommonBase(globsResolved: string[]): null | string {
  const bases = globsResolved
    .filter((g) => g[0] !== '!')
    .map((glob) => {
      let { base } = picomatch.scan(glob)
      // `scan('a/foo.js')` returns `base: 'a/foo.js'`
      if (posix.basename(base).includes('.')) base = posix.dirname(base)

      return base
    })

  if (!bases.length) return null

  let commonAncestor = ''
  const dirS = bases[0].split('/')
  for (let i = 0; i < dirS.length; i++) {
    const candidate = dirS.slice(0, i + 1).join('/')
    if (
      bases.every(
        (base) => base === candidate || base.startsWith(`${candidate}/`),
      )
    )
      commonAncestor = candidate
    else break
  }
  if (!commonAncestor) commonAncestor = '/'

  return commonAncestor
}

export function isVirtualModule(id: string): boolean {
  // https://rolldown.rs/apis/plugin-api#virtual-modules
  return id.startsWith('virtual:') || id[0] === '\0' || !id.includes('/')
}
