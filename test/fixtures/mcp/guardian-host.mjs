import { fork } from 'node:child_process'
const worker = fork(process.argv[2], [], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } })
worker.on('message', message => {
  if (message.kind === 'started') process.send?.({ worker: worker.pid, server: message.pid })
})
worker.send({ kind: 'start', key: 'synthetic', spec: { command: process.execPath,
  args: [process.argv[3], process.argv[4], '--spawn-grandchild'], cwd: process.argv[5], env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } } })
