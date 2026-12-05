import { Component, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { Check, CircleAlert, ExternalLink, Factory as FactoryIcon, GitBranch, KeyRound, LayoutGrid, MessagesSquare, Network, PanelLeftClose, PanelLeftOpen, RefreshCw, ShieldCheck, Terminal, X, Boxes } from 'lucide-react'
import { pipelineRunning } from '@agent-mesh/shared'
import { Accounts } from './accounts'
import { applyTheme, readTheme, storeTheme, watchTheme, type ThemeChoice } from './design/theme'
import { CdsButton, ThemeSwitch } from './design/widgets'
import { Factory, countActiveFactoryAccounts, hostOnline } from './factory'
import { Hosts } from './hosts'
import { Pipelines } from './pipelines'
import { Rooms } from './rooms'
import { Dialog, type Notify } from './ui'
import { useMesh } from './use-mesh'
import { Vms } from './vms'
import { Workers } from './workers'
import './style.css'

const pages = {
  factory: { label: '个人工厂', icon: FactoryIcon },
  rooms: { label: '讨论室', icon: MessagesSquare },
  pipelines: { label: '自由编排', icon: GitBranch },
  accounts: { label: '账号与授权', icon: KeyRound },
  hosts: { label: '局域网与主机', icon: Network },
  vms: { label: '虚拟主机', icon: Boxes },
  workers: { label: '单点派单', icon: Terminal },
}
type Page = keyof typeof pages
type Toast = { id: number; text: string; kind: 'error' | 'success' }
const tokenKey = 'agentmesh.adminToken'
const sidebarKey = 'agentmesh.sidebar'

function readToken() { try { return sessionStorage.getItem(tokenKey) ?? '' } catch { return '' } }
function readCollapsed() { try { return localStorage.getItem(sidebarKey) === 'collapsed' } catch { return false } }
function readPage(): Page {
  const page = location.hash.slice(1)
  return Object.hasOwn(pages, page) ? page as Page : 'factory'
}

class ErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  render() {
    if (!this.state.failed) return this.props.children
    return <main className="fatal"><Terminal size={30} /><h1>工作台暂时无法显示</h1><p>请刷新页面重新同步 Hub 数据。</p><CdsButton tone="primary" onClick={() => location.reload()}>重新加载</CdsButton></main>
  }
}

function TokenDialog({ token, save, close }: { token: string; save: (value: string) => void; close: () => void }) {
  const [value, setValue] = useState(token)
  return <Dialog title="Hub 连接设置" detail="通过局域网地址管理 Hub 时，填写 Hub 配置的管理员令牌。" onClose={close}>
    <form className="form-stack" onSubmit={event => { event.preventDefault(); save(value.trim()) }}>
      <label className="field">管理员令牌<input type="password" autoComplete="new-password" value={value} onChange={event => setValue(event.target.value)} placeholder="本机访问可以留空" /><small>令牌只保存在当前浏览器会话。</small></label>
      <div className="form-footer"><CdsButton tone="ghost" onClick={close}>取消</CdsButton><CdsButton tone="primary" type="submit">保存并连接</CdsButton></div>
    </form>
  </Dialog>
}

function MeshMark({ size = 20 }: { size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <circle cx="12" cy="4.6" r="2.1" />
    <circle cx="4.8" cy="17.2" r="2.1" />
    <circle cx="19.2" cy="17.2" r="2.1" />
    <path d="M10.7 6.4 6.1 15.3M13.3 6.4l4.6 8.9M7 17.2h10" />
  </svg>
}

type UpdateDownload = { state: 'idle' | 'downloading' | 'downloaded' | 'error'; receivedBytes: number; totalBytes?: number; savedPath?: string; sha256?: string; verified?: boolean; error?: string }
type UpdateSnapshot = { currentVersion: string; repo?: string; repoLocked: boolean; configured: boolean; checking: boolean; hasUpdate: boolean; latestVersion?: string; releaseName?: string; releaseUrl?: string; publishedAt?: string; notes?: string; assetName?: string; assetSize?: number; downloadUrl?: string; checksumUrl?: string; checkedAt?: string; error?: string; download: UpdateDownload }

function updateHeaders(token: string) {
  const headers: Record<string, string> = { accept: 'application/json' }
  if (token) {
    headers.authorization = `Bearer ${token}`
    headers['x-agent-mesh-token'] = token
  }
  return headers
}

function updateErrorMessage(payload: unknown, fallback: string) {
  if (payload && typeof payload === 'object' && 'error' in payload) {
    const value = (payload as { error?: unknown }).error
    if (typeof value === 'string' && value.trim()) return value
  }
  return fallback
}

async function callUpdateApi(token: string, path: string, body?: Record<string, unknown>, signal?: AbortSignal): Promise<UpdateSnapshot> {
  const headers = updateHeaders(token)
  if (body) headers['content-type'] = 'application/json'
  const init: RequestInit = { method: body ? 'POST' : 'GET', headers }
  if (body) init.body = JSON.stringify(body)
  if (signal) init.signal = signal
  const response = await fetch(path, init)
  const payload: unknown = await response.json().catch(() => undefined)
  if (!response.ok) throw new Error(updateErrorMessage(payload, `更新服务返回 HTTP ${response.status}。`))
  return payload as UpdateSnapshot
}

function formatMegabytes(bytes: number) {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function UpdateDialog({ status, token, close, update }: { status?: UpdateSnapshot; token: string; close: () => void; update: (next: UpdateSnapshot) => void }) {
  const [repo, setRepo] = useState(status?.repo ?? '')
  const [checking, setChecking] = useState(false)
  const [starting, setStarting] = useState(false)
  const [failure, setFailure] = useState<string>()
  const downloading = status?.download.state === 'downloading'
  useEffect(() => {
    if (!downloading) return
    let cancelled = false
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const poll = async () => {
      try {
        const next = await callUpdateApi(token, '/api/update/status', undefined, controller.signal)
        if (!cancelled) update(next)
      } catch { /* 轮询失败时保留上一次进度 */ }
      if (!cancelled) timer = setTimeout(() => { void poll() }, 1000)
    }
    timer = setTimeout(() => { void poll() }, 1000)
    return () => {
      cancelled = true
      controller.abort()
      if (timer) clearTimeout(timer)
    }
  }, [downloading, token, update])
  const runCheck = async () => {
    if (checking) return
    setChecking(true); setFailure(undefined)
    try {
      const trimmed = repo.trim()
      update(await callUpdateApi(token, '/api/update/check', trimmed ? { force: true, repo: trimmed } : { force: true }))
    } catch (error) {
      setFailure(error instanceof Error ? error.message : '检查更新失败，请稍后再试。')
    }
    setChecking(false)
  }
  const runDownload = async () => {
    if (starting || downloading) return
    setStarting(true); setFailure(undefined)
    try {
      update(await callUpdateApi(token, '/api/update/download', {}))
    } catch (error) {
      setFailure(error instanceof Error ? error.message : '下载失败，请稍后再试。')
    }
    setStarting(false)
  }
  const download = status?.download
  const total = download?.totalBytes
  const percent = download && total && total > 0 ? Math.min(100, Math.round((download.receivedBytes / total) * 100)) : undefined
  const message = failure ?? status?.error
  return <Dialog title="版本与更新" detail="自动比对官方 Releases 并校验安装包完整性。" onClose={close}>
    <div className="update-dialog">
      <div className="update-row"><span>当前版本</span><strong>v{status?.currentVersion ?? '0.1.0'}</strong></div>
      <div className="update-row"><span>最新版本</span><strong>{status?.latestVersion ? `v${status.latestVersion}` : '尚未检查'}</strong></div>
      <label className="field">更新仓库<input value={repo} onChange={event => setRepo(event.target.value)} placeholder="owner/repo" spellCheck={false} autoComplete="off" readOnly={status?.repoLocked} /><small>{status?.repoLocked ? '更新仓库已由管理员固定，无法修改。' : '填写 GitHub 仓库路径；留空则沿用已保存的配置。'}</small></label>
      <div className="form-footer"><CdsButton tone="secondary" onClick={() => void runCheck()}>{checking ? '正在检查…' : '检查更新'}</CdsButton></div>
      {message && <p className="update-note error" role="alert"><CircleAlert size={13} /><span>{message}</span></p>}
      {status?.hasUpdate && <div className="update-card">
        <strong>{status.releaseName ?? (status.latestVersion ? `v${status.latestVersion}` : '新版本')}</strong>
        {status.publishedAt && <small>发布于 {status.publishedAt}</small>}
        {status.notes && <pre className="update-notes">{status.notes}</pre>}
        {download && download.state === 'downloading' && <div className="update-progress">
          <div className="update-progress-bar" role="progressbar" aria-label="下载进度" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent ?? 0}><span style={{ width: `${percent ?? 8}%` }} /></div>
          <small>{formatMegabytes(download.receivedBytes)}{total ? ` / ${formatMegabytes(total)}` : ''}{percent === undefined ? '' : ` · ${percent}%`}</small>
        </div>}
        {download?.state === 'downloaded' && <p className="update-note ok"><ShieldCheck size={13} /><span>{download.verified ? 'SHA-256 已校验 · ' : ''}已保存到 {download.savedPath}</span></p>}
        {download?.state === 'error' && <p className="update-note error" role="alert"><CircleAlert size={13} /><span>{download.error}</span></p>}
        <div className="form-footer">
          <CdsButton tone="primary" onClick={() => void runDownload()}>{downloading ? '正在下载…' : '一键下载新版'}</CdsButton>
          {status.releaseUrl && <a className="update-link" href={status.releaseUrl} target="_blank" rel="noreferrer noopener"><ExternalLink size={13} />前往 GitHub Releases</a>}
        </div>
      </div>}
      <p className="update-note"><span>账号、房间与工厂数据保存在本地用户目录，替换为新版 .exe 不会丢失任何数据。</span></p>
    </div>
  </Dialog>
}

function App() {
  const [page, setPage] = useState(readPage)
  const [roomId, selectRoom] = useState<string>()
  const [pipelineId, selectPipeline] = useState<string>()
  const [focusHostId, setFocusHostId] = useState<string>()
  const [token, setToken] = useState(readToken)
  const [tokenDialog, setTokenDialog] = useState(false)
  const [theme, setTheme] = useState<ThemeChoice>(readTheme)
  const [collapsed, setCollapsed] = useState(readCollapsed)
  const [updateStatus, setUpdateStatus] = useState<UpdateSnapshot>()
  const [updateOpen, setUpdateOpen] = useState(false)
  const [toasts, setToasts] = useState<Toast[]>([])
  const toastLayer = useRef<HTMLDivElement>(null)
  const sequence = useRef(0)
  const timers = useRef(new Map<number, ReturnType<typeof setTimeout>>())
  const dismiss = useCallback((id: number) => {
    clearTimeout(timers.current.get(id)); timers.current.delete(id)
    setToasts(current => current.filter(entry => entry.id !== id))
  }, [])
  const notify: Notify = useCallback((text, kind = 'error') => {
    const id = ++sequence.current
    setToasts(current => [...current.slice(-3), { id, text, kind }])
    timers.current.set(id, setTimeout(() => dismiss(id), kind === 'error' ? 6500 : 3800))
  }, [dismiss])
  useEffect(() => { const current = timers.current; return () => { for (const timer of current.values()) clearTimeout(timer) } }, [])
  useEffect(() => {
    const layer = toastLayer.current
    if (!layer?.showPopover) return
    if (toasts.length && !layer.matches(':popover-open')) layer.showPopover()
    else if (!toasts.length && layer.matches(':popover-open')) layer.hidePopover()
  }, [toasts.length])
  useEffect(() => {
    const sync = () => {
      const next = readPage()
      setPage(next)
      if (next !== 'accounts') setFocusHostId(undefined)
    }
    window.addEventListener('hashchange', sync)
    return () => window.removeEventListener('hashchange', sync)
  }, [])
  useEffect(() => {
    applyTheme(theme)
    return watchTheme(() => { /* system appearance changes are applied imperatively */ })
  }, [theme])
  useEffect(() => {
    let cancelled = false
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const first = await callUpdateApi(token, '/api/update/status')
          if (cancelled) return
          setUpdateStatus(first)
          if (first.configured && !first.checkedAt) {
            const checked = await callUpdateApi(token, '/api/update/check', {})
            if (!cancelled) setUpdateStatus(checked)
          }
        } catch { /* 后台检查失败时保持静默，不打扰用户 */ }
      })()
    }, 6000)
    return () => { cancelled = true; clearTimeout(timer) }
  }, [token])
  const mesh = useMesh(token, roomId, notify)
  const { rooms, hosts, workers, accounts, pipelines } = mesh.state
  const activeRoom = rooms.some(room => room.id === roomId) ? roomId : rooms[0]?.id
  useEffect(() => { if (activeRoom !== roomId) selectRoom(activeRoom) }, [activeRoom, roomId])
  const connection = { online: '实时已连接', connecting: '正在连接', offline: '连接已断开' }[mesh.connection]
  const online = hosts.filter(host => hostOnline(host)).length
  const factoryWorking = useMemo(
    () => countActiveFactoryAccounts(mesh.state),
    [mesh.state.accounts, mesh.state.workers, mesh.state.pipelines, mesh.state.rooms, mesh.state.messages],
  )
  const counts = { factory: factoryWorking, rooms: rooms.length, accounts: accounts.length, hosts: online, workers: workers.filter(worker => worker.status === 'running' || worker.status === 'queued').length,
    pipelines: pipelines.filter(pipeline => pipelineRunning(pipeline.status) || pipeline.status === 'awaiting_approval').length,
    vms: Object.values(mesh.state.vmEnv).reduce((total, env) => total + env.vms.length, 0) }
  const navigate = (next: Page, focusHost?: string) => { location.hash = next; setPage(next); setFocusHostId(focusHost) }
  const ActiveIcon = pages[page].icon
  const toggleSidebar = () => setCollapsed(current => {
    const next = !current
    try { localStorage.setItem(sidebarKey, next ? 'collapsed' : 'open') } catch { /* Ignore. */ }
    return next
  })
  const changeTheme = (next: ThemeChoice) => { storeTheme(next); setTheme(next) }

  return <div className="app-shell" data-collapsed={collapsed}>
    <aside className="sidebar">
      <div className="brand">
        <span className="brand-mark"><MeshMark /></span>
        <div className="brand-text"><strong className="brand-name">AgentMesh</strong><span className="brand-sub">协调工作台</span></div>
      </div>
      <nav aria-label="主导航" className="nav">
        {(Object.keys(pages) as Page[]).map(key => {
          const { icon: Icon, label } = pages[key]
          return <a className={`nav-link${page === key ? ' active' : ''}`} aria-current={page === key ? 'page' : undefined} key={key} href={`#${key}`} onClick={() => navigate(key)} title={label}>
            <span className="nav-icon"><Icon size={17} strokeWidth={1.7} /></span>
            <span className="nav-label">{label}</span>
            <span className="nav-count">{counts[key]}</span>
          </a>
        })}
      </nav>
      <div className="sidebar-foot">
        <div className="hub-card" title={`Hub ${connection} · ${online} 台主机在线`}>
          <span className="cds-dot" data-kind={mesh.connection === 'online' ? 'clay' : mesh.connection === 'connecting' ? 'running' : 'idle'} />
          <div className="hub-copy"><strong>Hub 节点</strong><small>{online} 台主机在线</small></div>
          <span className="hub-tone" data-online={mesh.connection === 'online'}>{connection}</span>
        </div>
        <div className="theme-block"><span className="theme-caption">外观</span><ThemeSwitch value={theme} onChange={changeTheme} compact={collapsed} /></div>
      </div>
    </aside>

    <section className="main-shell">
      <header className="topbar">
        <div className="crumbs">
          <button className="icon-btn" type="button" onClick={toggleSidebar} aria-label={collapsed ? '展开侧边栏' : '折叠侧边栏'} title={collapsed ? '展开侧边栏' : '折叠侧边栏'}>{collapsed ? <PanelLeftOpen size={16} /> : <PanelLeftClose size={16} />}</button>
          <LayoutGrid size={14} />
          <span>工作台</span>
          <span className="crumb-sep">/</span>
          <ActiveIcon size={13} />
          <strong>{pages[page].label}</strong>
        </div>
        <div className="top-actions">
          <button className="update-pill" data-fresh={updateStatus?.hasUpdate ? 'true' : 'false'} type="button" onClick={() => setUpdateOpen(true)} title={updateStatus?.hasUpdate ? `发现新版 v${updateStatus.latestVersion ?? ''}` : `当前版本 v${updateStatus?.currentVersion ?? '0.1.0'}`} aria-label="版本与更新">
            <RefreshCw size={13} />
            <span>{updateStatus?.hasUpdate && updateStatus.latestVersion ? `发现新版 v${updateStatus.latestVersion}` : `v${updateStatus?.currentVersion ?? '0.1.0'}`}</span>
            {updateStatus?.hasUpdate && <span className="update-pulse" aria-hidden="true" />}
          </button>
          <span className="connection-pill" data-state={mesh.connection} role="status">
            <span className="cds-dot" data-kind={mesh.connection === 'online' ? 'clay' : mesh.connection === 'connecting' ? 'running' : 'idle'} />
            <span>{connection}</span>
          </span>
          <button className="icon-btn" type="button" onClick={() => setTokenDialog(true)} aria-label="Hub 连接设置" title="Hub 连接设置"><KeyRound size={15} /></button>
        </div>
      </header>

      <main className={`workpane${page === 'factory' || page === 'rooms' || page === 'workers' || page === 'pipelines' ? ' rooms-pane' : ''}`}>
        {mesh.needsToken && <div className="connection-banner" style={{ margin: '12px 16px 0' }}>
          <CircleAlert size={15} /><span>此地址需要 Hub 管理员令牌。</span>
          <CdsButton size="xs" tone="secondary" onClick={() => setTokenDialog(true)}>填写令牌</CdsButton>
        </div>}
        {page === 'factory' && <Factory mesh={mesh} notify={notify} openRoom={id => { selectRoom(id); navigate('rooms') }} openPipelines={id => { if (id) selectPipeline(id); navigate('pipelines') }} openWorkers={() => navigate('workers')} openAccounts={hostId => navigate('accounts', hostId)} />}
        {page === 'rooms' && <Rooms mesh={mesh} roomId={activeRoom} select={selectRoom} openAccounts={() => navigate('accounts')} notify={notify} />}
        {page === 'pipelines' && <Pipelines mesh={mesh} pipelineId={pipelineId} select={selectPipeline} openAccounts={() => navigate('accounts')} notify={notify} />}
        {page === 'accounts' && <Accounts mesh={mesh} notify={notify} focusHostId={focusHostId} />}
        {page === 'hosts' && <Hosts mesh={mesh} notify={notify} />}
        {page === 'vms' && <Vms mesh={mesh} notify={notify} openAccounts={hostId => navigate('accounts', hostId)} />}
        {page === 'workers' && <Workers mesh={mesh} notify={notify} />}
      </main>
    </section>

    <div ref={toastLayer} popover="manual" className="toast-stack">{toasts.map(toast => <div role={toast.kind === 'error' ? 'alert' : 'status'} className={`toast ${toast.kind}`} key={toast.id}>{toast.kind === 'error' ? <CircleAlert size={16} /> : <Check size={16} />}<span>{toast.text}</span><button type="button" className="icon-btn" aria-label="关闭通知" onClick={() => dismiss(toast.id)}><X size={13} /></button></div>)}</div>
    {tokenDialog && <TokenDialog token={token} close={() => setTokenDialog(false)} save={value => {
      try { if (value) sessionStorage.setItem(tokenKey, value); else sessionStorage.removeItem(tokenKey) } catch { /* Session storage may be disabled. */ }
      setToken(value); setTokenDialog(false)
    }} />}
    {updateOpen && <UpdateDialog token={token} status={updateStatus} close={() => setUpdateOpen(false)} update={setUpdateStatus} />}
  </div>
}

applyTheme(readTheme())
const root = document.getElementById('root')
if (root) createRoot(root).render(<ErrorBoundary><App /></ErrorBoundary>)
