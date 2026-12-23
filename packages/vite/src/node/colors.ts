import util from 'node:util'

type ColorName = Extract<Parameters<typeof util.styleText>[0], string>
type ColorFunc = (text: string | number | null | undefined) => string

export function createColors(): Record<ColorName, ColorFunc> {
  return new Proxy({} as Record<ColorName, ColorFunc>, {
    get(_, prop: ColorName) {
      return (text: string | number | null | undefined): string =>
        // eslint-disable-next-line n/no-unsupported-features/node-builtins -- our supported nodejs range supports `styleText` but in experimental state, which is fine
        util.styleText(prop, String(text))
    },
  })
}

export const colors: Record<ColorName, ColorFunc> = createColors()
