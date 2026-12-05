import { contextBridge } from 'electron'

contextBridge.exposeInMainWorld('agentMeshDesktop', {
  isDesktop: true,
  platform: process.platform,
  version: process.versions.electron ?? '',
})
