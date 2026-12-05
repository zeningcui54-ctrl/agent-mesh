import { execFile } from 'node:child_process'
import { parseBrowserUrl, type OpenUrlResult } from '@agent-mesh/shared'

export function openSystemBrowser(value: string, launch = execFile, platform = process.platform): Promise<OpenUrlResult> {
  const url = parseBrowserUrl(value, true)
  if (!url) return Promise.resolve({ ok: false, detail: '不允许打开此浏览器地址。' })

  const command = platform === 'win32' ? 'rundll32.exe' : platform === 'darwin' ? 'open' : 'xdg-open'
  const args = platform === 'win32' ? ['url.dll,FileProtocolHandler', url.href] : [url.href]
  return new Promise(resolve => {
    const failure = { ok: false, detail: '目标主机未能打开默认浏览器，请确认节点运行在可交互的桌面会话。' }
    try {
      launch(command, args, { windowsHide: true, timeout: 6_500 }, error => resolve(error ? failure : { ok: true }))
    } catch {
      resolve(failure)
    }
  })
}
