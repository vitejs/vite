import { getCompatibleVersions } from 'baseline-browser-mapping'

const baselineToEsbuildTargetMap: Record<string, string> = {
  chrome: 'chrome',
  edge: 'edge',
  firefox: 'firefox',
  safari: 'safari',
  safari_ios: 'ios',
}

export function resolveBaselineTarget(target: string): string[] {
  const [, year, date] =
    /^baseline (?:(\d{4})|widely available on (\d{4}-\d{2}-\d{2}))$/i.exec(
      target,
    ) ?? []

  if (
    year
      ? Number(year) < 2015
      : !date || new Date(date).toJSON()?.slice(0, 10) !== date
  ) {
    throw new Error(
      `Invalid Baseline build.target "${target}". Expected "baseline YYYY" (2015 or later) or "baseline widely available on YYYY-MM-DD".`,
    )
  }

  const versions = getCompatibleVersions(
    year ? { targetYear: Number(year) } : { widelyAvailableOnDate: date },
  )
  // Dates before the first Baseline return placeholder versions.
  if (!versions.length || versions.some(({ version }) => version === '0')) {
    throw new Error(`No Baseline data for build.target "${target}".`)
  }
  return versions.flatMap(({ browser, version }) => {
    const name = baselineToEsbuildTargetMap[browser]
    return name ? [`${name}${version}`] : []
  })
}
