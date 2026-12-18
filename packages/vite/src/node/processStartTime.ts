import fs from 'node:fs/promises'
import { x } from 'tinyexec'
import { createDebugger } from './utils'

const debug = createDebugger('vite:command-lock')

export async function getProcessStartTime(
  pid: number,
): Promise<string | undefined> {
  try {
    if (process.platform === 'linux') {
      const [stat, systemStat] = await Promise.all([
        fs.readFile(`/proc/${pid}/stat`, 'utf8'),
        fs.readFile('/proc/stat', 'utf8'),
      ])
      // The parenthesized process name may contain spaces and closing parentheses.
      const fields = stat
        .slice(stat.lastIndexOf(')') + 1)
        .trim()
        .split(/\s+/)
      const ticks = fields[22 - 3] // Field 22; the fields above start at field 3.
      const bootTime = /^btime (\d+)$/m.exec(systemStat)?.[1]
      if (!bootTime || !ticks || !/^\d+$/.test(ticks)) return
      // Include the boot epoch so tick values cannot match across reboots.
      return `linux:${bootTime}:${ticks}`
    }

    const isWindows = process.platform === 'win32'
    if (isWindows) {
      try {
        const { getProcessStartTime } =
          await import('napi-windows-process-start-time')
        const startTime = getProcessStartTime(pid)
        if (startTime != null) return startTime
        // null also covers processes inaccessible to OpenProcess (e.g.
        // svchost.exe); the WMI query below can still read them.
      } catch (error) {
        // The optional native addon may be missing or unsupported.
        debug?.(
          `napi-windows-process-start-time is not available, falling back to powershell:\n${error}`,
        )
      }
    }
    const { stdout } = await x(
      isWindows ? 'powershell.exe' : 'ps',
      isWindows
        ? [
            '-NoLogo',
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            `(Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}").CreationDate.ToUniversalTime().Ticks`,
          ]
        : ['-p', String(pid), '-o', 'lstart='],
      {
        timeout: 5000,
        throwOnError: true,
        nodeOptions: {
          windowsHide: true,
          env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
        },
      },
    )
    const startTime = stdout.trim()
    if (!startTime || (isWindows && !/^\d+$/.test(startTime))) return
    return `${process.platform}:${startTime}`
  } catch {
    // Missing processes or unavailable OS utilities must not block startup.
    return
  }
}

// Orderable components of a start time returned by getProcessStartTime. The
// meaning of each component depends on the platform, but start times
// recorded on the same machine always use the same format, so two start
// times can be compared component by component.
export type ProcessStartTimeComponents = number[]

const PROCESS_START_MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
]

function isUnsignedInteger(value: string | undefined): boolean {
  return value !== undefined && /^\d+$/.test(value)
}

// Parses a start time produced by getProcessStartTime into components that
// are ordered chronologically. Returns undefined for unknown formats so
// callers can fall back to their safest behavior.
export function parseProcessStartTimeComponents(
  startTime: string,
): ProcessStartTimeComponents | undefined {
  const platformEnd = startTime.indexOf(':')
  if (platformEnd === -1) return
  const platform = startTime.slice(0, platformEnd)
  const value = startTime.slice(platformEnd + 1)

  if (platform === 'linux') {
    // linux:<boot epoch seconds>:<clock ticks since boot>
    const [bootTime, ticks] = value.split(':')
    if (!isUnsignedInteger(bootTime) || !isUnsignedInteger(ticks)) return
    return [Number(bootTime), Number(ticks)]
  }
  if (platform === 'win32') {
    // win32:<.NET ticks>
    if (!isUnsignedInteger(value)) return
    return [Number(value)]
  }
  // <platform>:<`ps -o lstart=` output> e.g. "Mon Dec  1 04:44:51 2026"
  const match =
    /^\w{3} (\w{3}) +(\d{1,2}) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/.exec(value)
  if (!match) return
  const month = PROCESS_START_MONTHS.indexOf(match[1])
  if (month === -1) return
  return [
    Number(match[6]),
    month,
    Number(match[2]),
    Number(match[3]),
    Number(match[4]),
    Number(match[5]),
  ]
}
