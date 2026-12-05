import { fileURLToPath } from 'node:url'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

const hub = 'http://127.0.0.1:3890'

export default defineConfig({
  plugins: [react()],
  resolve: { alias: { '@agent-mesh/shared': fileURLToPath(new URL('../shared/src/index.ts', import.meta.url)) } },
  server: {
    host: '127.0.0.1',
    proxy: {
      '/api': { target: hub },
      '/bootstrap': { target: hub },
      '/ws': { target: hub, ws: true },
    },
  },
})
