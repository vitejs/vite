import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import type { ResolvedConfig } from './config'
import type { Plugin } from './plugin'
import type { PreviewServer } from './preview'
import { getProcessStartTime } from './processStartTime'
import type { ResolvedServerUrls, ViteDevServer } from './server'
import { getHash } from './utils'

type CommandLockType = 'dev' | 'preview' | 'build'

interface CommandLockUrls {
  local: string[]
  network: string[]
}

interface CommandLockRecord {
  command: CommandLockType
  root: string
  configFile: string | null | undefined
  mode: string
  pid: number
  startTime?: string
  urls: CommandLockUrls | null | undefined
}

export interface CommandLock {
  release(): void
}

function getCommandLockUrls(
  urls: ResolvedServerUrls | null,
): CommandLockUrls | null {
  return urls ? { local: [...urls.local], network: [...urls.network] } : null
}

// Lock files can be read by different Vite versions. Keep the schema additive:
// accept unknown fields and only validate the fields this version reads.
function isCommandLockRecord(value: unknown): value is CommandLockRecord {
  if (typeof value !== 'object' || value == null) return false
  const record = value as Partial<CommandLockRecord>
  return (
    (record.command === 'dev' ||
      record.command === 'preview' ||
      record.command === 'build') &&
    typeof record.root === 'string' &&
    (typeof record.configFile === 'string' || record.configFile == null) &&
    typeof record.mode === 'string' &&
    typeof record.pid === 'number' &&
    Number.isInteger(record.pid) &&
    record.pid > 0 &&
    (record.startTime === undefined ||
      (typeof record.startTime === 'string' && record.startTime.length > 0)) &&
    (record.urls == null ||
      (typeof record.urls === 'object' &&
        Array.isArray(record.urls?.local) &&
        record.urls.local.every((url) => typeof url === 'string') &&
        Array.isArray(record.urls.network) &&
        record.urls.network.every((url) => typeof url === 'string')))
  )
}

function isSameCommand(
  first: CommandLockRecord,
  second: CommandLockRecord,
): boolean {
  return (
    first.command === second.command &&
    first.root === second.root &&
    first.configFile === second.configFile &&
    first.mode === second.mode
  )
}

function getProcessLiveness(pid: number): 'alive' | 'dead' | 'eperm' {
  try {
    process.kill(pid, 0)
    return isZombieProcess(pid) ? 'dead' : 'alive'
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ESRCH') return 'dead'
    return code === 'EPERM' ? 'eperm' : 'alive'
  }
}

// `kill(pid, 0)` also succeeds for a zombie, a process that has exited but has
// not been reaped by its parent yet.
function isZombieProcess(pid: number): boolean {
  if (process.platform !== 'linux') return false
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8')
    // The state follows the parenthesized process name, which may contain spaces.
    const nameEnd = stat.lastIndexOf(')')
    if (nameEnd === -1) return false
    const state = stat[nameEnd + 2]
    return state === 'Z' || state === 'X'
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH'
  }
}

function removeFile(file: string): void {
  try {
    fs.unlinkSync(file)
  } catch {
    // Failure to remove a lock file must not affect the Vite command.
  }
}

async function scanCommandLocks(
  lockDir: string,
  currentRecord: CommandLockRecord,
): Promise<void> {
  let files: string[]
  try {
    files = fs.readdirSync(lockDir)
  } catch {
    return
  }

  for (const file of files) {
    if (!file.endsWith('.json')) continue
    const lockPath = path.resolve(lockDir, file)
    let record: CommandLockRecord
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(lockPath, 'utf8'))
      if (!isCommandLockRecord(parsed)) continue
      record = parsed
    } catch {
      continue
    }

    const liveness = getProcessLiveness(record.pid)
    if (liveness === 'dead') {
      removeFile(lockPath)
      continue
    }
    if (!isSameCommand(record, currentRecord)) continue

    if (liveness === 'eperm') {
      // An EPERM'd PID belongs to a process this user cannot access (e.g.
      // a privileged Windows process), so it cannot be this user's Vite
      // process. Discard the stale lock unless the recorded start time
      // still matches.
      const actualStartTime = record.startTime
        ? await getProcessStartTime(record.pid)
        : undefined
      if (!actualStartTime || actualStartTime !== record.startTime) {
        removeFile(lockPath)
        continue
      }
    } else if (record.startTime) {
      // A live PID may belong to another process after a crash or reboot.
      // Only discard the lock when both start times confirm that the PID was reused.
      const actualStartTime =
        record.pid === process.pid
          ? currentRecord.startTime
          : await getProcessStartTime(record.pid)
      if (actualStartTime && actualStartTime !== record.startTime) {
        removeFile(lockPath)
        continue
      }
    }
    if (record.pid === process.pid) continue

    const primaryUrl = record.urls?.local[0] ?? record.urls?.network[0]
    const location = primaryUrl ? ` at ${primaryUrl}` : ''
    throw new Error(
      `Found another Vite ${record.command} process for this project${location} (PID ${record.pid}).\n` +
        'Pass --bypass-lock to bypass this check.',
    )
  }
}

interface CommandLockController extends CommandLock {
  publish(
    config: ResolvedConfig,
    urls: ResolvedServerUrls | null,
  ): Promise<void>
  unpublish(): void
}

function createCommandLockController(
  command: CommandLockType,
): CommandLockController {
  const ownedPaths = new Set<string>()
  let currentPath: string | undefined
  let cleanupRegistered = false
  let checkDuplicates = true
  let released = false
  let generation = 0
  let processStartTime: Promise<string | undefined> | undefined

  function onExit(): void {
    release()
  }

  function onSigint(): void {
    releaseAndResendSignal('SIGINT')
  }

  function onSigterm(): void {
    releaseAndResendSignal('SIGTERM')
  }

  function releaseAndResendSignal(signal: 'SIGINT' | 'SIGTERM'): void {
    release()
    try {
      process.kill(process.pid, signal)
    } catch {
      process.exit(signal === 'SIGINT' ? 130 : 143)
    }
  }

  function registerCleanup(): void {
    if (cleanupRegistered) return
    cleanupRegistered = true
    process.once('exit', onExit)
    process.once('SIGINT', onSigint)
    if (command === 'build') {
      process.once('SIGTERM', onSigterm)
    }
  }

  function unregisterCleanup(): void {
    if (!cleanupRegistered) return
    cleanupRegistered = false
    process.off('exit', onExit)
    process.off('SIGINT', onSigint)
    if (command === 'build') {
      process.off('SIGTERM', onSigterm)
    }
  }

  function unpublish(): void {
    generation++
    unregisterCleanup()
    for (const lockPath of ownedPaths) {
      removeFile(lockPath)
    }
    ownedPaths.clear()
    currentPath = undefined
  }

  async function publish(
    config: ResolvedConfig,
    urls: ResolvedServerUrls | null,
  ): Promise<void> {
    if (released) return
    const publishGeneration = generation
    const startTime = await (processStartTime ??= getProcessStartTime(
      process.pid,
    ))

    const record: CommandLockRecord = {
      command,
      root: config.root,
      configFile: config.configFile ?? null,
      mode: config.mode,
      pid: process.pid,
      startTime,
      urls: getCommandLockUrls(urls),
    }
    const serialized = `${JSON.stringify(record, null, 2)}\n`
    const lockDir = path.resolve(config.cacheDir, 'lock')
    const lockPath = path.resolve(lockDir, `${getHash(serialized, 16)}.json`)
    if (lockPath === currentPath) return

    if (checkDuplicates) {
      await scanCommandLocks(lockDir, record)
      checkDuplicates = false
    }

    const tempPath = `${lockPath}.${process.pid}.${Math.random()
      .toString(16)
      .slice(2)}.tmp`

    try {
      await fsp.mkdir(lockDir, { recursive: true })
      await fsp.writeFile(tempPath, serialized, { flag: 'wx' })
      await fsp.rename(tempPath, lockPath)
    } catch {
      removeFile(tempPath)
      return
    }
    if (released || publishGeneration !== generation) {
      if (currentPath !== lockPath) removeFile(lockPath)
      return
    }

    const previousPath = currentPath
    currentPath = lockPath
    ownedPaths.add(lockPath)
    registerCleanup()

    if (previousPath && previousPath !== lockPath) {
      removeFile(previousPath)
      ownedPaths.delete(previousPath)
    }
  }

  function release(): void {
    if (released) return
    released = true
    unpublish()
  }

  return { publish, unpublish, release }
}

export async function createCommandLock(
  config: ResolvedConfig,
  command: Exclude<CommandLockType, 'dev'>,
  urls: ResolvedServerUrls | null,
): Promise<CommandLock> {
  const controller = createCommandLockController(command)
  await controller.publish(config, urls)
  return controller
}

export function commandLockPlugin(): Plugin {
  let controller: CommandLockController

  async function configureServer(
    server: ViteDevServer | PreviewServer,
  ): Promise<void> {
    await controller.publish(server.config, null)
    server.httpServer?.once('listening', () => {
      void controller.publish(server.config, server.resolvedUrls)
    })
  }

  return {
    name: 'vite:command-lock',
    apply: 'serve',
    config(_config, { isPreview }) {
      controller ??= createCommandLockController(isPreview ? 'preview' : 'dev')
    },
    configureServer,
    configurePreviewServer: configureServer,
    closeServer({ reason }) {
      if (reason === 'close') {
        controller.release()
      } else {
        controller.unpublish()
      }
    },
    closePreviewServer() {
      controller.release()
    },
  }
}
