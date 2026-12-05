import { startHub } from './server.js'

void startHub().then(hub => {
  process.stdout.write(`AgentMesh Hub listening at ${hub.url}\n`)
  const stop = () => { void hub.close().catch(error => { console.error(error); process.exitCode = 1 }) }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
}).catch(error => { console.error(error); process.exitCode = 1 })
