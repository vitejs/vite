// @ts-check

import { parentPort } from 'node:worker_threads'
import { ESModulesEvaluator, ModuleRunner } from 'vite/module-runner'

if (!parentPort) {
  throw new Error('File "worker.bundled.mjs" must be run in a worker thread')
}

/** @type {import('worker_threads').MessagePort} */
const pPort = parentPort

/** @type {Map<number, (response: any) => void>} */
const pending = new Map()
let nextId = 0
pPort.on('message', ({ id, response }) => {
  pending.get(id)?.(response)
  pending.delete(id)
})

const runner = new ModuleRunner(
  {
    transport: {
      invoke(payload) {
        return new Promise((resolve) => {
          pending.set(nextId, resolve)
          pPort.postMessage({ id: nextId++, payload })
        })
      },
    },
    hmr: false,
    rolldownRuntime: true,
  },
  new ESModulesEvaluator(),
)

const { load } = await runner.import('/main.js')
pPort.postMessage({ result: (await load()).value })
