import { execFile } from 'node:child_process'
import { appendFileSync, existsSync, renameSync, statSync, unlinkSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { app, BrowserWindow, clipboard, Menu, nativeImage, shell, Tray } from 'electron'

const here = dirname(fileURLToPath(import.meta.url))
const APP_TITLE = 'AgentMesh — 多 Agent 协调工作台'
const HEADLESS = process.env.AGENT_MESH_SMOKE_HEADLESS === '1'
const TRANSIENT_ERROR_CODES = new Set(['ECONNRESET', 'EPIPE', 'ECANCELED', 'ECONNABORTED', 'ETIMEDOUT', 'ENETUNREACH', 'EHOSTUNREACH', 'ERR_SOCKET_DGRAM_NOT_RUNNING', 'EAI_AGAIN'])
let fatalExitStarted = false
let started = false

function errorCode(value: unknown) {
  if (typeof value === 'object' && value !== null && 'code' in value) {
    const code = (value as { code?: unknown }).code
    if (typeof code === 'string') return code
  }
  return undefined
}

function delay(ms: number) {
  return new Promise<void>(resolve => setTimeout(resolve, ms))
}

function beginFatalExit(label: string, value: unknown) {
  if (fatalExitStarted) return
  fatalExitStarted = true
  logDesktop('ERROR', label, value)
  void shutdownHubBounded().finally(() => app.exit(1))
}

function handleUnhandledRejection(reason: unknown) {
  const code = errorCode(reason)
  if (started && code && TRANSIENT_ERROR_CODES.has(code)) {
    logDesktop('WARN', `unhandledRejection transient ${code}`)
    return
  }
  beginFatalExit(started ? 'unhandledRejection' : 'unhandledRejection during startup', reason)
}

const MAX_LOG_BYTES = 512 * 1024
const MAX_LOG_ENTRY_BYTES = 2048
let lastRotationWarnAt = 0

function truncateUtf8(value: string, maxBytes: number) {
  return Buffer.from(value, 'utf8').subarray(0, Math.max(0, maxBytes)).toString('utf8').replace(/\uFFFD+$/u, '')
}

function formatError(value: unknown) {
  if (typeof value !== 'object' || value === null) return ''
  const record = value as Record<string, unknown>
  const fields: string[] = []
  for (const key of ['name', 'code', 'errno', 'syscall', 'status'] as const) {
    const field = record[key]
    if (typeof field === 'string' || typeof field === 'number') fields.push(`${key}=${String(field)}`)
  }
  return fields.join(' ')
}

function redactLog(value: string) {
  let result = value
  result = result.replace(/(Bearer\s+)[^\s"']+/giu, '$1***')
  result = result.replace(/([a-z][a-z0-9+.-]*:\/\/)(?:[^/\s@]*@)+/giu, '$1***@')
  result = result.replace(/([?&](?:token|key|api_key|apikey|secret|password|auth|code)=)[^&#\s"']+/giu, '$1***')
  result = result.replace(/\bsk-[A-Za-z0-9_-]+/gu, 'sk-***')
  result = result.replace(/\b((?:api[_-]?key|apikey|token|key|secret|password|auth|code)\s*[:=]\s*)[^\s,;&"']+/giu, '$1***')
  return result
}

function logDesktopConsoleFallback(level: 'INFO' | 'WARN' | 'ERROR', message: string, error?: unknown) {
  const detail = formatError(error)
  const raw = `${new Date().toISOString()} [${level}] ${redactLog(message)}${detail ? ` ${redactLog(detail)}` : ''}`
  console.error(truncateUtf8(raw, MAX_LOG_ENTRY_BYTES - 1))
}

function logDesktop(level: 'INFO' | 'WARN' | 'ERROR', message: string, error?: unknown) {
  try {
    const detail = formatError(error)
    const raw = `${new Date().toISOString()} [${level}] ${redactLog(message)}${detail ? ` ${redactLog(detail)}` : ''}`
    const entry = `${truncateUtf8(raw, MAX_LOG_ENTRY_BYTES - 1)}${String.fromCharCode(10)}`
    const entryBytes = Buffer.byteLength(entry, 'utf8')
    const file = join(app.getPath('userData'), 'desktop.log')
    let size = 0
    try {
      size = statSync(file).size
    } catch (statError) {
      if ((statError as NodeJS.ErrnoException)?.code !== 'ENOENT') return
      size = 0
    }
    if (size + entryBytes > MAX_LOG_BYTES) {
      try {
        try { unlinkSync(`${file}.old`) } catch { /* ignore stale rotation target */ }
        renameSync(file, `${file}.old`)
      } catch {
        const now = Date.now()
        if (now - lastRotationWarnAt >= 60_000) {
          lastRotationWarnAt = now
          try { logDesktopConsoleFallback('WARN', 'desktop log rotation failed') } catch { /* logging must never throw */ }
        }
        return
      }
    }
    appendFileSync(file, entry)
  } catch {
    try { logDesktopConsoleFallback(level, message, error) } catch { /* logging must never throw */ }
  }
}

interface HubHandle {
  url: string
  port: number
  close(): Promise<void>
}

type StartHub = (options: { port?: number; host?: string; dataDir?: string }) => Promise<HubHandle>

let hub: HubHandle | undefined
let hubUrl = ''
let mainWindow: BrowserWindow | undefined
let tray: Tray | undefined
let isQuitting = false
let shuttingDown: Promise<void> | undefined
let closeHintShown = false

function assetPath(name: string) {
  return app.isPackaged ? join(app.getAppPath(), 'assets', name) : resolve(here, '../assets', name)
}

function hubEntryPath() {
  return app.isPackaged
    ? join(app.getAppPath(), 'packages', 'hub-server', 'dist', 'server.js')
    : resolve(here, '../../hub-server/dist/server.js')
}

function isInternalUrl(url: string) {
  try { return new URL(url).origin === new URL(hubUrl).origin } catch { return false }
}

function openExternal(url: string) {
  try {
    const parsed = new URL(url)
    if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && !isInternalUrl(url)) {
        void shell.openExternal(url).catch(error => logDesktop('WARN', 'openExternal failed', error))
      }
  } catch { /* Ignore malformed or non-web URLs. */ }
}

async function isAgentMeshHub(port: number) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(900), redirect: 'manual' })
    if (!response.ok) return false
    const body = await response.json() as { status?: unknown; service?: unknown; ready?: unknown }
    return body.status === 'ok' && body.service === 'agent-mesh' && body.ready === true
  } catch { return false }
}

// WorkBuddy's desktop build ships the CLI inside its resources directory. Only
// the path is stored in the environment; API keys stay in the inherited user env.
const CLI_FILES = [
  'resources/app.asar.unpacked/cli/dist/codebuddy-lite-wb.mjs',
  'resources/app.asar.unpacked/cli/dist/codebuddy.mjs',
  'resources/app.asar.unpacked/cli/bin/codebuddy.mjs',
  'resources/cli/dist/codebuddy-lite-wb.mjs',
  'resources/cli/dist/codebuddy.mjs',
]

function cliIn(root: string) {
  for (const relative of CLI_FILES) {
    const candidate = join(root, ...relative.split('/'))
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

function directCliCandidates() {
  const roots = [
    process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Programs', 'WorkBuddy'),
    process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'WorkBuddy'),
    process.env.ProgramFiles && join(process.env.ProgramFiles, 'WorkBuddy'),
    process.env['ProgramFiles(x86)'] && join(process.env['ProgramFiles(x86)']!, 'WorkBuddy'),
    process.env.APPDATA && join(process.env.APPDATA, 'npm'),
  ].filter((root): root is string => typeof root === 'string')
  const candidates = roots.map(cliIn).filter((path): path is string => typeof path === 'string')
  for (const entry of (process.env.PATH ?? '').split(';')) {
    if (!entry.trim()) continue
    for (const name of ['codebuddy.cmd', 'codebuddy.exe', 'codebuddy', 'cbc.cmd']) {
      const candidate = join(entry, name)
      if (existsSync(candidate)) candidates.push(candidate)
    }
  }
  return candidates
}

// Scan non-system drives two levels deep so portable WorkBuddy folders are found
// without crawling the entire filesystem. Bounded by a time and directory budget.
async function scanDrivesForCli() {
  const deadline = Date.now() + 1_200
  const system = (process.env.SystemDrive ?? 'C:').toUpperCase()
  let visited = 0
  const skip = new Set(['windows', 'program files', 'program files (x86)', 'programdata', 'users', '$recycle.bin', 'system volume information', 'node_modules'])
  for (const letter of 'CDEFGHIJKLMNOPQRSTUVWXYZ') {
    const drive = `${letter}:\\`
    if (`${letter}:` === system || !existsSync(drive)) continue
    let top: string[]
    try {
      top = (await readdir(drive, { withFileTypes: true })).filter(entry => entry.isDirectory()).map(entry => entry.name)
    } catch { continue }
    for (const first of top) {
      if (Date.now() > deadline || visited++ > 3_000) return undefined
      const firstPath = join(drive, first)
      if (/workbuddy/iu.test(first)) {
        const found = cliIn(firstPath)
        if (found) return found
      }
      if (skip.has(first.toLowerCase())) continue
      let children: string[]
      try {
        children = (await readdir(firstPath, { withFileTypes: true })).filter(entry => entry.isDirectory()).map(entry => entry.name)
      } catch { continue }
      for (const second of children) {
        if (Date.now() > deadline || visited++ > 3_000) return undefined
        if (!/workbuddy/iu.test(second)) continue
        const found = cliIn(join(firstPath, second))
        if (found) return found
      }
    }
  }
  return undefined
}

async function ensureCodeBuddyCli() {
  if (process.env.CODEBUDDY_CLI_PATH?.trim()) return
  const direct = directCliCandidates()[0]
  if (direct) { process.env.CODEBUDDY_CLI_PATH = direct; return }
  void scanDrivesForCli().then(scanned => {
    if (scanned && !process.env.CODEBUDDY_CLI_PATH?.trim()) process.env.CODEBUDDY_CLI_PATH = scanned
  }).catch(() => {})
}

function expandUserValue(value: string) {
  return value.replace(/%([^%]+)%/gu, (match, name: string) => {
    const entry = Object.entries(process.env).find(([key]) => key.toLowerCase() === name.toLowerCase())
    return entry?.[1] ?? match
  })
}

function mergeUserPath(value: string) {
  const key = Object.keys(process.env).find(name => name.toLowerCase() === 'path') ?? 'Path'
  const current = process.env[key] ?? ''
  const seen = new Set(current.split(';').map(entry => entry.trim().toLowerCase()).filter(Boolean))
  const additions: string[] = []
  for (const entry of value.split(';')) {
    const item = entry.trim()
    if (!item || seen.has(item.toLowerCase())) continue
    seen.add(item.toLowerCase())
    additions.push(item)
  }
  if (additions.length) process.env[key] = [current, ...additions].filter(Boolean).join(';')
}

// Explorer-launched builds can inherit a stale environment block. Read the
// current user-level registry values into memory before the Hub starts. This
// must never print or persist values because the registry can hold API keys.
async function syncWindowsUserEnvironment() {
  if (process.platform !== 'win32') return
  const output = await new Promise<Buffer>((resolvePromise, reject) => {
    execFile('reg.exe', ['query', 'HKCU\\Environment'], { windowsHide: true, timeout: 3_000, encoding: 'buffer' }, (error, stdout) => {
      if (error) reject(error)
      else resolvePromise(stdout)
    })
  }).catch(() => undefined)
  if (!output?.length) return
  let text: string
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(output) }
  catch { text = new TextDecoder('gbk').decode(output) }
  for (const line of text.split(/\r?\n/u)) {
    const match = /^\s{4}(.+?)\s{4}(REG_[A-Z_]+)\s{4}(.*)$/u.exec(line.trimEnd())
    if (!match) continue
    const [, name, type, raw] = match
    if (!name || !type || raw === undefined || /[\u0000-\u001f]/u.test(name)) continue
    const value = type === 'REG_EXPAND_SZ' ? expandUserValue(raw) : raw
    if (name.toLowerCase() === 'path') mergeUserPath(value)
    else if (process.env[name] === undefined) process.env[name] = value
  }
}

async function startOrAttachHub() {
  const requested = Number(process.env.PORT ?? 3890)
  const port = Number.isInteger(requested) && requested >= 0 && requested <= 65535 ? requested : 3890
  const dataDir = process.env.AGENT_MESH_DATA_DIR || join(app.getPath('userData'), 'data')
  if (port > 0 && await isAgentMeshHub(port)) {
    hubUrl = `http://127.0.0.1:${port}`
    return
  }
  const { startHub } = await import(pathToFileURL(hubEntryPath()).href) as { startHub: StartHub }
  try {
    hub = await startHub({ port, host: '0.0.0.0', dataDir })
  } catch (error) {
    if (port > 0 && (error as NodeJS.ErrnoException).code === 'EADDRINUSE') {
      hub = await startHub({ port: 0, host: '0.0.0.0', dataDir })
    } else throw error
  }
  hubUrl = `http://127.0.0.1:${hub.port}`
}

function showMainWindow() {
  if (HEADLESS || !hubUrl || isQuitting) return
  if (!mainWindow || mainWindow.isDestroyed()) {
    createMainWindow()
    return
  }
  const window = mainWindow
  if (window.isMinimized()) window.restore()
  if (window.isDestroyed()) return
  window.show()
  if (window.isDestroyed()) return
  const wasOnTop = window.isAlwaysOnTop()
  try {
    if (!wasOnTop) window.setAlwaysOnTop(true)
    if (!window.isDestroyed()) window.focus()
  } finally {
    if (!window.isDestroyed() && !wasOnTop) window.setAlwaysOnTop(false)
  }
}

function createMainWindow() {
  const icon = assetPath('icon.png')
  const window = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 920,
    minHeight: 620,
    backgroundColor: '#151515',
    autoHideMenuBar: true,
    title: APP_TITLE,
    icon: existsSync(icon) ? icon : undefined,
    show: false,
    webPreferences: {
      preload: join(here, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })
  mainWindow = window
  let reloadTimer: ReturnType<typeof setTimeout> | undefined
  const crashTimestamps: number[] = []
  let loadRetries = 0
  let hasLoadedOnce = false
  let circuitBroken = false
  let failurePageShown = false
  const cancelReload = () => {
    if (reloadTimer) {
      clearTimeout(reloadTimer)
      reloadTimer = undefined
    }
  }
  const showFailurePage = () => {
    if (failurePageShown || window.isDestroyed()) return
    failurePageShown = true
    cancelReload()
    let port = ''
    try { port = new URL(hubUrl).port || '默认端口' } catch { port = '未知端口' }
    const html = `<!doctype html><meta charset="utf-8"><title>${APP_TITLE}</title><style>body{font-family:system-ui,-apple-system,'Segoe UI',sans-serif;background:#151515;color:#eee;padding:48px;line-height:1.7}h1{font-size:24px}p{max-width:720px}code{background:#262626;padding:2px 6px;border-radius:4px}</style><h1>AgentMesh 启动失败</h1><p>无法加载本地工作台（端口 <code>${port}</code>）。</p><p>请确认端口未被其他程序占用，然后完全退出并重新启动 AgentMesh。</p>`
    window.show()
    void window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`).catch(error => logDesktop('ERROR', 'failure page load failed', error))
  }
  const scheduleReload = (reason: string, delayMs = 800) => {
    if (isQuitting || circuitBroken || window.isDestroyed()) return
    cancelReload()
    reloadTimer = setTimeout(() => {
      reloadTimer = undefined
      if (isQuitting || circuitBroken || window.isDestroyed()) return
      void window.loadURL(hubUrl).catch(error => logDesktop('ERROR', `${reason} reload failed`, error))
    }, delayMs)
  }
  window.removeMenu()
  window.on('page-title-updated', event => { event.preventDefault(); window.setTitle(APP_TITLE) })
  window.once('ready-to-show', () => { if (!isQuitting) window.show() })
  window.on('close', event => {
    if (isQuitting) { cancelReload(); return }
    if (!tray || tray.isDestroyed()) return
    event.preventDefault()
    window.hide()
    if (!closeHintShown && process.platform === 'win32') {
      closeHintShown = true
      try { tray.displayBalloon?.({ title: 'AgentMesh', content: 'AgentMesh 已最小化到托盘，单击右下角图标即可重新打开' }) } catch { /* tray balloon is best-effort */ }
    }
  })
  window.on('closed', () => {
    cancelReload()
    if (mainWindow === window) mainWindow = undefined
  })
  window.webContents.setWindowOpenHandler(({ url }) => {
    openExternal(url)
    return { action: 'deny' }
  })
  window.webContents.on('will-navigate', (event, url) => {
    if (isInternalUrl(url)) return
    event.preventDefault()
    openExternal(url)
  })
  window.webContents.on('will-redirect', (event, url) => {
    if (isInternalUrl(url)) return
    event.preventDefault()
    openExternal(url)
  })
  window.webContents.on('did-finish-load', () => {
    if (!isInternalUrl(window.webContents.getURL())) return
    hasLoadedOnce = true
    loadRetries = 0
    cancelReload()
  })
  window.webContents.on('render-process-gone', (_event, details) => {
    logDesktop('ERROR', `render-process-gone reason=${details.reason} exitCode=${details.exitCode}`)
    if (isQuitting || window.isDestroyed() || details.reason === 'clean-exit') return
    const now = Date.now()
    while (crashTimestamps.length && now - crashTimestamps[0]! > 30_000) crashTimestamps.shift()
    crashTimestamps.push(now)
    if (crashTimestamps.length >= 3) {
      circuitBroken = true
      cancelReload()
      logDesktop('ERROR', 'render-process-gone suppressed: too many crashes in 30s')
      showFailurePage()
      return
    }
    scheduleReload('render-process-gone', 800)
  })
  window.webContents.on('did-fail-load', (_event, errorCode, _errorDescription, validatedURL, isMainFrame) => {
    logDesktop('WARN', `did-fail-load code=${errorCode}`)
    if (!isMainFrame || errorCode === -3 || isQuitting || circuitBroken || validatedURL.startsWith('data:')) return
    if (loadRetries >= 3) {
      circuitBroken = true
      cancelReload()
      if (!hasLoadedOnce) logDesktop('ERROR', 'load retries exhausted during startup')
      else logDesktop('ERROR', 'load retries exhausted after a successful load')
      showFailurePage()
      return
    }
    loadRetries++
    scheduleReload('did-fail-load', 1_500)
  })
  window.webContents.on('unresponsive', () => logDesktop('WARN', 'renderer unresponsive'))
  void window.loadURL(hubUrl).catch(error => {
    logDesktop('ERROR', 'initial load failed', error)
  })
}

async function copyLanHubAddress() {
  let address = hubUrl
  try {
    const response = await fetch(`${hubUrl}/api/network/info`, { signal: AbortSignal.timeout(1_500) })
    if (response.ok) {
      const body = await response.json() as { hubUrl?: unknown }
      if (typeof body.hubUrl === 'string') address = body.hubUrl
    }
  } catch { /* Fall back to the loopback address. */ }
  clipboard.writeText(address)
}

function createTray() {
  const icon = assetPath('icon.png')
  if (!existsSync(icon)) return
  const image = nativeImage.createFromPath(icon)
  if (image.isEmpty()) return
  tray = new Tray(image.resize({ width: 16, height: 16 }))
  tray.setToolTip('AgentMesh 协调工作台')
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '打开工作台', click: () => showMainWindow() },
    { label: '复制局域网 Hub 地址', click: () => { void copyLanHubAddress() } },
    { label: '用浏览器打开', click: () => { void shell.openExternal(hubUrl).catch(error => logDesktop('WARN', 'openExternal failed', error)) } },
    { type: 'separator' },
    { label: '退出 AgentMesh', click: () => { isQuitting = true; app.quit() } },
  ]))
  tray.on('double-click', () => showMainWindow())
  tray.on('click', () => showMainWindow())
}

function shutdownHub() {
  return shuttingDown ??= (async () => {
    tray?.destroy()
    tray = undefined
    try { await hub?.close() } catch (error) { logDesktop('ERROR', 'hub shutdown failed', error) } finally { hub = undefined }
  })()
}

function shutdownHubBounded() {
  return Promise.race([shutdownHub(), delay(3_000)]).catch(error => {
    logDesktop('ERROR', 'hub shutdown failed', error)
  })
}

async function start() {
  await syncWindowsUserEnvironment()
  await ensureCodeBuddyCli().catch(() => {})
  await startOrAttachHub()
  if (!HEADLESS) {
    createMainWindow()
    createTray()
  }
  started = true
}

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  process.on('uncaughtException', error => beginFatalExit('uncaughtException', error))
  process.on('unhandledRejection', reason => handleUnhandledRejection(reason))
  app.on('child-process-gone', (_event, details) => logDesktop('WARN', `child-process-gone type=${details.type} reason=${details.reason} exitCode=${details.exitCode}`))
  app.setName('AgentMesh')
  if (process.platform === 'win32') app.setAppUserModelId('com.agentmesh.desktop')
  app.on('second-instance', () => showMainWindow())
  app.on('before-quit', event => {
    isQuitting = true
    if (!hub || shuttingDown) return
    event.preventDefault()
    void shutdownHubBounded().finally(() => app.exit(0))
  })
  process.on('SIGTERM', () => { isQuitting = true; void shutdownHubBounded().finally(() => app.exit(0)) })
  process.on('SIGINT', () => { isQuitting = true; void shutdownHubBounded().finally(() => app.exit(0)) })
  void app.whenReady().then(start).catch(error => {
    beginFatalExit('startup failed', error)
  })
}
