import fs from 'node:fs'

// Both processes spawned by the "simultaneous start" test sleep until the same
// deadline (a timestamp written by the test) so that they reach the command
// lock check at (nearly) the same time.
const deadline = Number(
  fs.readFileSync(`${process.cwd()}/simultaneous-lock-deadline`, 'utf8'),
)
await new Promise((resolve) =>
  setTimeout(resolve, Math.max(0, deadline - Date.now())),
)

export default {}
