import { useCallback, useEffect, useRef, useState } from 'react'
import { ArrowUp, CircleAlert, Folder, FolderOpen, FolderPlus, FolderTree, HardDrive, Home, Loader2, Monitor, RefreshCw, Search } from 'lucide-react'
import type { HostFsListResult, HostNode, WorkspaceDirResult } from '@agent-mesh/shared'
import { CdsButton } from './design/widgets'
import { hostOriginBadge, idPath } from './model'
import type { Mesh } from './use-mesh'
import { Dialog, useAction, type Notify } from './ui'

type EnsureDirBody = { path?: string; parentPath?: string; name?: string }
type EnsureDirResult = WorkspaceDirResult & { hostId: string }

const gb = (value: number) => Number.isFinite(value) ? value.toFixed(1) : '—'
const underPath = (path: string, root: string) => path.toLowerCase().startsWith(root.toLowerCase())

/** Browses a host's disks and folders, creates folders in place, and returns the chosen path. */
export function WorkspacePickerDialog({ mesh, hosts, allowedHostIds, initialHostId = '', initialPath = '', close, pick, notify }: {
  mesh: Mesh; hosts: HostNode[]; allowedHostIds: string[]; initialHostId?: string; initialPath?: string; close: () => void
  pick: (path: string, hostId: string) => void; notify: Notify
}) {
  const { api } = mesh
  // Only hosts that take part in the current orchestration can be browsed.
  const allowed = new Set(allowedHostIds)
  const candidates = hosts.filter(item => allowed.has(item.id))
  const online = candidates.filter(item => item.status === 'online')
  const [hostId, setHostId] = useState(() => online.some(item => item.id === initialHostId) ? initialHostId
    : (online.find(item => item.isLocal) ?? online[0] ?? candidates[0])?.id ?? '')
  const [currentPath, setCurrentPath] = useState(initialPath)
  const [listing, setListing] = useState<HostFsListResult>()
  const [loading, setLoading] = useState(true)
  // Set only by a successful load of the current host; only this exact path may be picked.
  const [verifiedPath, setVerifiedPath] = useState('')
  const [failure, setFailure] = useState<{ path?: string; message: string }>()
  const [filter, setFilter] = useState('')
  const [name, setName] = useState('')
  const mountedRef = useRef(true)
  const activeHostRef = useRef(hostId)
  const request = useRef(0)
  const browseControllerRef = useRef<AbortController | undefined>(undefined)
  const createControllerRef = useRef<AbortController | undefined>(undefined)
  const createSeqRef = useRef(0)
  const { busy: creating, run } = useAction(notify)

  const load = useCallback(async (target?: string) => {
    const sequence = ++request.current
    const controller = new AbortController()
    browseControllerRef.current?.abort()
    browseControllerRef.current = controller
    setLoading(true)
    setVerifiedPath('')
    try {
      const result = await api<HostFsListResult>(`/api/hosts/${idPath(hostId)}/fs${target ? `?path=${encodeURIComponent(target)}` : ''}`, { signal: controller.signal })
      if (sequence !== request.current) return
      setListing(result)
      setCurrentPath(result.ok && result.currentPath ? result.currentPath : '')
      setVerifiedPath(result.ok && result.currentPath ? result.currentPath : '')
      setFailure(undefined)
      setFilter('')
    } catch (error) {
      if (sequence !== request.current) return
      setFailure({ path: target, message: error instanceof Error ? error.message : '读取目录失败。' })
    } finally {
      if (sequence === request.current) setLoading(false)
    }
  }, [api, hostId])

  // Runs on open and on host switch (the switch handler clears `currentPath` in the same batch).
  useEffect(() => { void load(currentPath || undefined) }, [load])

  // A host switch or unmount aborts both in-flight requests and invalidates every late reply.
  const cancelPending = () => {
    request.current++
    createSeqRef.current++
    browseControllerRef.current?.abort()
    createControllerRef.current?.abort()
  }
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      cancelPending()
    }
  }, [])

  const host = hosts.find(item => item.id === hostId)
  const hostOnline = host?.status === 'online'
  const disks = listing?.disks ?? []
  const quickPaths = listing?.quickPaths ?? []
  const query = filter.trim().toLowerCase()
  const entries = (listing?.entries ?? []).filter(entry => !query || entry.name.toLowerCase().includes(query))

  const create = (body: EnsureDirBody) => void run(async () => {
    const targetHost = hostId
    const seq = ++createSeqRef.current
    const controller = new AbortController()
    createControllerRef.current?.abort()
    createControllerRef.current = controller
    // Any reply that outlives its host, its turn, or the dialog is dropped in silence.
    const stale = () => !mountedRef.current || activeHostRef.current !== targetHost || createSeqRef.current !== seq || controller.signal.aborted
    try {
      const result = await api<EnsureDirResult>(`/api/hosts/${idPath(targetHost)}/workspaces`, { method: 'POST', body, signal: controller.signal })
      if (stale()) return
      notify(result.detail || '已新建工作目录。', 'success')
      setName('')
      await load(result.path)
    } catch (error) {
      if (stale()) return
      throw error
    }
  })

  const emptyText = loading ? undefined
    : !listing ? '暂时无法读取该主机的目录。'
    : query ? '没有匹配的文件夹' : '此目录下没有子文件夹'

  return <Dialog title="选择工作目录" detail="浏览目标主机的磁盘与文件夹，或就地新建文件夹。" onClose={close} wide>
    <div className="picker">
      <div className="picker-bar">
        {allowedHostIds.length <= 1 ? <span className="picker-host" aria-label="目标主机"><Monitor size={13} />
            {host ? <>{hostOriginBadge(host, true)}{host.status !== 'online' ? ' · 离线' : ''}</> : '未知主机'}
          </span>
          : <select aria-label="目标主机" value={hostId} onChange={event => {
            cancelPending()
            activeHostRef.current = event.target.value
            setHostId(event.target.value); setCurrentPath(''); setListing(undefined); setFailure(undefined); setFilter(''); setVerifiedPath('')
          }}>
            {candidates.map(item => <option key={item.id} value={item.id} disabled={item.status !== 'online'}>
              {hostOriginBadge(item, true)}{item.status !== 'online' ? ' · 离线' : ''}
            </option>)}
          </select>}
        <CdsButton size="sm" tone="ghost" icon={loading ? <Loader2 size={14} className="spin" /> : <RefreshCw size={14} />}
          disabled={loading || !hostOnline} onClick={() => void load(currentPath || undefined)}>刷新磁盘</CdsButton>
      </div>
      {allowedHostIds.length > 1 && <p className="mute">跨主机接力时各参与主机需存在同一路径。</p>}

      <section className="picker-section">
        <div className="picker-section-title">
          <span><Monitor size={13} />磁盘容量 · 实时</span>
          <div className="picker-quick">
            {quickPaths.map((item, index) => <CdsButton key={item.path} size="xs" tone="ghost" title={item.path} disabled={loading || !hostOnline}
              icon={index === 0 ? <Home size={12} /> : <FolderTree size={12} />} onClick={() => void load(item.path)}>{item.name}</CdsButton>)}
          </div>
        </div>
        {disks.length > 0 && <div className="picker-disks">{disks.map(disk => {
          const usable = disk.totalGb > 0
          const usedPercent = usable ? Math.min(100, Math.max(0, (1 - disk.freeGb / disk.totalGb) * 100)) : 0
          return <button type="button" key={disk.path} className="picker-disk" data-active={currentPath && underPath(currentPath, disk.path) ? 'true' : undefined}
            title={`${disk.name} · 剩 ${gb(disk.freeGb)} GB，共 ${gb(disk.totalGb)} GB`} disabled={loading}
            onClick={() => void load(disk.path)}>
            <span className="picker-disk-head"><HardDrive size={13} /><strong>{disk.name}</strong>{usable && <small className="tnum">已用 {Math.round(usedPercent)}%</small>}</span>
            <span className="picker-disk-cap tnum">剩 {gb(disk.freeGb)} / {gb(disk.totalGb)} GB</span>
            <span className="picker-meter" data-low={usable && disk.freeGb / disk.totalGb < 0.1 ? 'true' : undefined}><span style={{ width: `${usedPercent}%` }} /></span>
          </button>
        })}</div>}
      </section>

      <section className="picker-browser">
        <div className="picker-toolbar">
          <CdsButton size="xs" tone="secondary" icon={<ArrowUp size={13} />} disabled={loading || !listing?.parentPath}
            onClick={() => { if (listing?.parentPath) void load(listing.parentPath) }}>返回上级</CdsButton>
          <div className="picker-filter"><Search size={13} /><input value={filter} maxLength={200} placeholder="过滤文件夹名…" aria-label="过滤文件夹名"
            onChange={event => setFilter(event.target.value)} /></div>
        </div>
        <div className="picker-list" data-empty={entries.length ? undefined : 'true'}>
          {loading ? <span className="picker-status"><Loader2 size={15} className="spin" />正在读取…</span>
            : entries.length ? entries.map(entry => <button type="button" key={entry.path} className="picker-entry" title={entry.path}
              onClick={() => void load(entry.path)}><Folder size={14} /><span>{entry.name}</span></button>)
            : <span className="picker-status">{emptyText}</span>}
        </div>
      </section>
      {!!listing?.truncated && <p className="mute">子目录过多，仅显示前 200 项。</p>}
      {failure && <div className="picker-notice" role="alert"><CircleAlert size={14} /><span>{failure.message}</span>
        {failure.path && <CdsButton size="xs" tone="ghost" icon={<FolderPlus size={13} />} disabled={creating || !hostOnline}
          onClick={() => create({ path: failure.path })}>创建并进入</CdsButton>}</div>}

      <form className="picker-create" onSubmit={event => {
        event.preventDefault()
        event.stopPropagation()
        const trimmed = name.trim()
        if (trimmed) create(currentPath ? { parentPath: currentPath, name: trimmed } : { name: trimmed })
      }}>
        <FolderPlus size={15} />
        <input value={name} maxLength={80} aria-label="新文件夹名" placeholder={currentPath ? '输入新文件夹名，在当前位置创建' : '输入项目名，在默认工作区创建'}
          onChange={event => setName(event.target.value)} />
        <CdsButton type="submit" size="sm" tone="secondary" disabled={creating || loading || !hostOnline || !name.trim()}>新建并进入</CdsButton>
      </form>

      <div className="picker-foot">
        <code>{currentPath || '尚未选择目录'}</code>
        <CdsButton tone="ghost" onClick={close}>取消</CdsButton>
        <CdsButton tone="primary" icon={<FolderOpen size={14} />}
          disabled={!verifiedPath || verifiedPath !== currentPath || loading || creating} onClick={() => pick(verifiedPath, hostId)}>选用此工作目录</CdsButton>
      </div>
    </div>
  </Dialog>
}
