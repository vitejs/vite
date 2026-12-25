import type { ModuleType } from 'rolldown'
import { isCSSRequest } from '../utils'

export function isModuleTypeOverride(
  type: string | undefined,
): type is 'json' | 'text' | 'bytes' {
  return type === 'json' || type === 'text' || type === 'bytes'
}

export type OxcLang = 'js' | 'jsx' | 'ts' | 'tsx'

export function isOxcModuleType(
  moduleType: string | undefined,
): moduleType is 'jsx' | 'ts' | 'tsx' {
  return moduleType === 'jsx' || moduleType === 'ts' || moduleType === 'tsx'
}

export function isJsModuleType(
  moduleType: string | undefined,
): moduleType is OxcLang {
  return moduleType === 'js' || isOxcModuleType(moduleType)
}

// https://github.com/rolldown/rolldown/blob/cc66f4b7189dfb3a248608d02f5962edb09b11f8/crates/rolldown/src/utils/normalize_options.rs#L95-L111
const defaultModuleTypes: Record<string, ModuleType | undefined> = {
  js: 'js',
  mjs: 'js',
  cjs: 'js',
  jsx: 'jsx',
  ts: 'ts',
  mts: 'ts',
  cts: 'ts',
  tsx: 'tsx',
  json: 'json',
  txt: 'text',
  css: 'css',
}

// https://github.com/rolldown/rolldown/blob/bf53a100edf1780d5a5aa41f0bc0459c5696543e/crates/rolldown/src/utils/load_source.rs#L53-L89
export function getModuleTypeFromId(
  id: string,
  attributes?: Record<string, string>,
): ModuleType | undefined {
  if (isModuleTypeOverride(attributes?.type)) return attributes.type
  if (attributes && isCSSRequest(id)) return 'css'

  const dot = id.lastIndexOf('.')
  if (dot === -1) return
  const ext = id.slice(dot + 1)
  if (Object.hasOwn(defaultModuleTypes, ext)) return defaultModuleTypes[ext]
}
