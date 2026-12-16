import { spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs/promises'
import { describe, expect, onTestFinished, test } from 'vitest'
import {
  getProcessStartTime,
  parseProcessStartTimeComponents,
} from '../processStartTime'

async function startChild(title = 'vite-starttime') {
  const child = spawn(
    process.execPath,
    [
      '-e',
      `process.title = ${JSON.stringify(title)};
       setInterval(() => {}, 1000);
       process.send('ready');`,
    ],
    { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] },
  )
  const exited = once(child, 'exit')
  onTestFinished(async () => {
    if (child.exitCode == null && child.signalCode == null) child.kill()
    await exited
  })
  await once(child, 'message')
  const pid = child.pid
  if (pid === undefined) throw new Error('Child process did not start')
  return { child, pid, exited }
}

test('reads a stable start time for the current process', async () => {
  const startTime = await getProcessStartTime(process.pid)
  expect(startTime).toBeTypeOf('string')
  expect(await getProcessStartTime(process.pid)).toBe(startTime)
})

test('reads a child start time until the process exits', async () => {
  const { child, pid, exited } = await startChild()
  const startTime = await getProcessStartTime(pid)
  expect(startTime).toBeTypeOf('string')
  expect(await getProcessStartTime(pid)).toBe(startTime)

  child.kill()
  await exited
  expect(await getProcessStartTime(pid)).toBeUndefined()
})

test.runIf(process.platform === 'linux')(
  'reads Linux start time with parentheses and a newline in the process name',
  async () => {
    const title = 'node )\n(worker'
    const { pid } = await startChild(title)
    expect(await fs.readFile(`/proc/${pid}/comm`, 'utf8')).toBe(`${title}\n`)
    const startTime = await getProcessStartTime(pid)
    expect(startTime).toMatch(/^linux:\d+:\d+$/)
    expect(await getProcessStartTime(pid)).toBe(startTime)
  },
)

describe('parseProcessStartTimeComponents', () => {
  test('parses Linux start times that must not be compared as strings', () => {
    // ticks with a different number of digits would order wrongly as strings
    expect(parseProcessStartTimeComponents('linux:1000:9')).toStrictEqual([
      1000, 9,
    ])
    expect(parseProcessStartTimeComponents('linux:1000:10')).toStrictEqual([
      1000, 10,
    ])
    expect(parseProcessStartTimeComponents('linux:1001:2')).toStrictEqual([
      1001, 2,
    ])
  })

  test('parses Windows start times', () => {
    expect(
      parseProcessStartTimeComponents('win32:638682182910000000'),
    ).toStrictEqual([638682182910000000])
    expect(parseProcessStartTimeComponents('win32:9')).toStrictEqual([9])
  })

  test('parses ps start times with padded and full days', () => {
    expect(
      parseProcessStartTimeComponents('darwin:Mon Dec  1 04:44:51 2026'),
    ).toStrictEqual([2026, 11, 1, 4, 44, 51])
    expect(
      parseProcessStartTimeComponents('freebsd:Mon Dec 16 04:44:51 2026'),
    ).toStrictEqual([2026, 11, 16, 4, 44, 51])
    expect(
      parseProcessStartTimeComponents('darwin:Sat Feb  1 00:00:00 2027'),
    ).toStrictEqual([2027, 1, 1, 0, 0, 0])
  })

  test('returns undefined for values it cannot parse', () => {
    for (const value of [
      '',
      'current-start',
      'linux:1000',
      'linux:abc:1',
      'linux:1000:abc',
      'linux:',
      'win32:12x',
      'win32:',
      'sunos:Nonsense 1 2 3',
      'darwin:Mon Foo 16 04:44:51 2026',
      'darwin:Mon Dec 16 4:44:51 2026',
    ]) {
      expect(parseProcessStartTimeComponents(value)).toBeUndefined()
    }
  })
})
