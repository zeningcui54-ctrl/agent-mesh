#!/usr/bin/env node
import('./dist/cli.js').catch(error => {
  console.error(error.code === 'ERR_MODULE_NOT_FOUND' ? 'Run npm run build before launching amesh-node.' : error.message)
  process.exitCode = 1
})
