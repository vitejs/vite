import { resolveBaselineTarget } from '../src/node/baseline'

// Update on each major release
const targetDate = '2026-01-01'

const esbuildTargets = resolveBaselineTarget(
  `baseline widely available on ${targetDate}`,
)

console.log('ESBuild Targets:', esbuildTargets)
