import { useCallback, useEffect, useState } from 'react'
import { Activity, Download, Eye, EyeOff, KeyRound, Laptop, Network, Pencil, Plus, Radar, Radio, RefreshCw, Router, Terminal, Trash2, X } from 'lucide-react'
import { CLI_SESSION_LOGOUT, type AgentAccount, type DetectedProvider, type HostNode, type LanPeerDevice, type ProviderId } from '@agent-mesh/shared'
import { InstallDialog, LoginDialog } from './accounts'
import { CdsButton, ToggleSwitch } from './design/widgets'
import { authStatuses, cliProviders, clockTime, dateTime, hostLabel, idPath, presetHostTags, providers, type HostOrigin } from './model'
import type { Mesh } from './use-mesh'
import { AccountDisplay, Badge, Confirm, CopyButton, Dialog, Empty, ProviderBadge, useAction, type Notify } from './ui'

interface NetworkInfo { ips: string[]; port: number; discoveryPort: number; hubUrl: string; pairToken: string; joinCommand: string; installCliCommand?: string }
interface PingResult { target: string; reachable: boolean; rttMs: number | null }
interface ScanResponse { scannedAt: string; peers: LanPeerDevice[] }

const authed = (status?: string) => status === 'logged_in' || status === 'api_key_ready'

function QuickActions({ detected, onInstall, onLogin }: { detected: DetectedProvider[]; onInstall: (provider: ProviderId) => void; onLogin: (provider: ProviderId, relogin?: boolean) => void }) {
  const [provider, setProvider] = useState<ProviderId>('codex')
  const info = detected.find(item => item.provider === provider)
  const auth = info?.installed && info.authStatus ? authStatuses[info.authStatus] : undefined
  return <>
    <select className="compact-select" aria-label="选择要操作的厂商" value={provider} onChange={event => setProvider(event.target.value as ProviderId)}>
      {cliProviders.map(id => <option key={id} value={id}>{providers[id].short}</option>)}
    </select>
    {info?.installed
      ? authed(info.authStatus)
        ? <><Badge tone={auth?.[1] ?? 'green'} dot>{auth?.[0] ?? '已授权'}</Badge>
          {info.authStatus === 'logged_in' && CLI_SESSION_LOGOUT.some(id => id === provider) &&
            <CdsButton size="xs" tone="secondary" icon={<KeyRound size={12} />} onClick={() => onLogin(provider, true)}>换号重登</CdsButton>}</>
        : <CdsButton size="xs" tone="secondary" icon={<KeyRound size={12} />} onClick={() => onLogin(provider)}>登录 {providers[provider].short}</CdsButton>
      : providers[provider].remoteInstallable
        ? <CdsButton size="xs" tone="secondary" icon={<Download size={12} />} onClick={() => onInstall(provider)}>安装 {providers[provider].short}</CdsButton>
        : <span className="mute">需在节点手动安装</span>}
  </>
}

/** Nine CLI families per LAN address, each with a live install/auth state. */
function CliGrid({ detected }: { detected: DetectedProvider[] }) {
  return <div className="cli-grid" aria-label="九类 CLI 实时状态">
    {cliProviders.map(id => {
      const info = detected.find(entry => entry.provider === id)
      const auth = info?.installed && info.authStatus ? authStatuses[info.authStatus] : undefined
      const state = !info ? 'unknown' : !info.installed ? 'off' : auth && auth[1] === 'green' ? 'auth' : 'on'
      return <span className="cli-pill" data-state={state} key={id} title={`${providers[id].name} · ${!info ? '未探测' : !info.installed ? '未安装' : auth ? auth[0] : info.version || '已安装'}${info?.accountLabel ? ` · ${info.accountLabel}` : ''}`}>
        {info?.installed && <span className="cds-dot" data-kind={auth && auth[1] === 'green' ? 'ready' : 'running'} />}
        {providers[id].short}
        {info?.installed ? (auth ? ` · ${auth[0]}` : ' · 已装') : info ? ' · 未装' : ' · 未探测'}
      </span>
    })}
  </div>
}

/** Detected public account identities for one radar row. */
function PeerIdentities({ detected, host, accounts }: { detected: DetectedProvider[]; host: HostOrigin; accounts: AgentAccount[] }) {
  const labelled = detected.filter(info => info.installed && info.accountLabel)
  if (!labelled.length) return null
  return <div className="peer-identities" aria-label="检测到的账号">{labelled.map(info => {
    const account = accounts.find(value => value.hostId === host.id && value.provider === info.provider && value.useDefaultHome)
    return <AccountDisplay key={info.provider} host={host} account={{ ...account, provider: info.provider, accountLabel: info.accountLabel }} />
  })}</div>
}

function HostCard({ host, onRescan, onInstall, onLogin, onEdit, remove }: {
  host: HostNode
  onRescan: () => void
  onInstall: (provider: ProviderId) => void
  onLogin: (provider: ProviderId, relogin?: boolean) => void
  onEdit: () => void
  remove: () => void
}) {
  const online = host.status === 'online'
  const installed = host.detectedProviders.filter(info => info.installed && providers[info.provider].install)
  return <article className="panel host-card">
    <header className="host-head">
      <span className="context-icon">{host.isLocal ? <Laptop size={17} /> : <Router size={17} />}</span>
      <div className="host-head-copy"><h3>{hostLabel(host)}</h3><p>{host.label ? `${host.name} · ` : ''}{host.hostname}{host.isLocal ? ' · Hub 本机' : ''}</p></div>
      <Badge tone={online ? 'green' : 'neutral'} dot>{online ? '在线' : '离线'}</Badge>
    </header>
    {!!host.tags?.length && <div className="tag-row host-tags" aria-label="主机标签">{host.tags.map(tag => <span className="identity-tag" key={tag}>{tag}</span>)}</div>}
    <dl className="host-details">
      <div><dt>操作系统</dt><dd className="mono">{host.platform || '—'}</dd></div>
      <div><dt>实时延迟</dt><dd className="mono tnum">{online && host.rttMs !== null ? <>{host.rttMs} <span className="mute">ms</span></> : '—'}</dd></div>
      <div className="wide-detail"><dt>局域网 IPv4</dt><dd className="host-ips">{(host.ips.length ? host.ips : host.primaryIp ? [host.primaryIp] : []).map(ip => <code key={ip}>{ip}</code>)}{!host.ips.length && !host.primaryIp && '—'}</dd></div>
      <div className="wide-detail"><dt>CLI 实时状态</dt><dd><CliGrid detected={host.detectedProviders} /></dd></div>
      <div className="wide-detail"><dt>最近在线</dt><dd className="tnum">{dateTime(host.lastSeenAt)}</dd></div>
    </dl>
    <footer className="host-foot">
      <div className="tag-row">{installed.length ? installed.map(info => <span key={info.provider} title={info.version ?? providers[info.provider].name}><ProviderBadge provider={info.provider} /></span>) : <span className="mute">尚未探测到厂商 CLI</span>}</div>
      <div className="tag-row">
        <CdsButton size="xs" tone="ghost" icon={<Pencil size={12} />} onClick={onEdit} title="为主机设置备注名和标签">编辑标记</CdsButton>
        {online && <CdsButton size="xs" tone="ghost" icon={<RefreshCw size={12} />} onClick={onRescan} title="立即重新检测本机 CLI 与登录态">重检</CdsButton>}
        {online && <QuickActions detected={host.detectedProviders} onInstall={onInstall} onLogin={onLogin} />}
        {!online && !host.isLocal && <button className="icon-btn danger" type="button" onClick={remove} aria-label={`移除 ${host.name}`} title="移除离线主机"><Trash2 size={14} /></button>}
      </div>
    </footer>
  </article>
}

function HostLabelDialog({ host, mesh, notify, onClose }: { host: HostNode; mesh: Mesh; notify: Notify; onClose: () => void }) {
  const [label, setLabel] = useState(host.label ?? '')
  const [tags, setTags] = useState<string[]>(host.tags ?? [])
  const [custom, setCustom] = useState('')
  const { busy, run } = useAction(notify)
  const toggle = (tag: string) => setTags(current => current.includes(tag)
    ? current.filter(item => item !== tag)
    : current.length >= 12 ? current : [...current, tag])
  const addCustom = () => {
    const tag = custom.trim()
    if (!tag) return
    if (tag.length > 32) { notify('单个标签最多 32 个字符。', 'error'); return }
    if (tags.includes(tag)) { setCustom(''); return }
    if (tags.length >= 12) { notify('最多只能设置 12 个标签。', 'error'); return }
    setTags(current => [...current, tag])
    setCustom('')
  }
  const save = () => void run(async () => {
    const updated = await mesh.api<HostNode>(`/api/hosts/${idPath(host.id)}`, { method: 'PATCH', body: { label: label.trim() || null, tags } })
    mesh.putHost(updated)
    onClose()
    notify('主机标记已保存。', 'success')
  })
  return <Dialog title="主机备注与标签" detail={`${host.name} · ${host.hostname}`} onClose={onClose}>
    <form className="form-stack" onSubmit={event => { event.preventDefault(); save() }}>
      <label className="field">备注名<input value={label} maxLength={80} onChange={event => setLabel(event.target.value)} placeholder={`默认显示：${host.name}`} />
        <small>备注名会替代机器名出现在主机卡片、局域网雷达、账号授权与讨论室消息头中。</small></label>
      <fieldset><legend>快捷标签</legend><div className="tag-row">{presetHostTags.map(tag => <button key={tag} type="button" className={`btn btn-xs tag-button${tags.includes(tag) ? ' selected' : ''}`} onClick={() => toggle(tag)}>{tag}</button>)}</div></fieldset>
      <label className="field">自定义标签<div className="inline-add"><input value={custom} maxLength={32} onChange={event => setCustom(event.target.value)} placeholder="例如：客厅主机" onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); addCustom() } }} /><CdsButton size="xs" tone="secondary" icon={<Plus size={12} />} disabled={!custom.trim()} onClick={addCustom}>添加</CdsButton></div></label>
      <div className="tag-row editor-tags" aria-label="已选标签">{tags.length ? tags.map(tag => <span className="identity-tag" key={tag}>{tag}<button type="button" className="tag-remove" onClick={() => toggle(tag)} aria-label={`移除标签 ${tag}`}><X size={10} /></button></span>) : <span className="mute">尚未设置标签</span>}</div>
      <div className="form-footer"><CdsButton tone="ghost" onClick={onClose}>取消</CdsButton><CdsButton tone="primary" type="submit" disabled={busy}>{busy ? '保存中…' : '保存标记'}</CdsButton></div>
    </form>
  </Dialog>
}

export function Hosts({ mesh, notify }: { mesh: Mesh; notify: Notify }) {
  const [info, setInfo] = useState<NetworkInfo>()
  const [visible, setVisible] = useState(false)
  const [rotating, setRotating] = useState(false)
  const [removing, setRemoving] = useState<HostNode>()
  const [target, setTarget] = useState('')
  const [result, setResult] = useState<PingResult>()
  const [peers, setPeers] = useState<LanPeerDevice[]>([])
  const [scannedAt, setScannedAt] = useState<string>()
  const [liveDetect, setLiveDetect] = useState(true)
  const [installing, setInstalling] = useState<{ host: HostNode; provider: ProviderId }>()
  const [login, setLogin] = useState<{ id: string; relogin: boolean }>()
  const [marking, setMarking] = useState<HostNode>()
  const ping = useAction(notify)
  const read = useAction(notify)
  const scan = useAction(notify)
  const { api, connection } = mesh

  useEffect(() => {
    if (connection !== 'online') return
    const controller = new AbortController()
    void api<NetworkInfo>('/api/network/info', { signal: controller.signal }).then(setInfo).catch(error => {
      if (!controller.signal.aborted) notify(error instanceof Error ? error.message : '读取局域网配置失败。', 'error')
    })
    return () => controller.abort()
  }, [api, notify, connection])

  const runRadar = useCallback(async (silent = false) => {
    try {
      const response = await api<ScanResponse>('/api/network/scan', { method: 'POST', body: {} })
      setPeers(response.peers)
      setScannedAt(response.scannedAt)
    } catch (error) {
      if (!silent) notify(error instanceof Error ? error.message : '局域网雷达扫描失败。', 'error')
    }
  }, [api, notify])

  useEffect(() => {
    if (connection !== 'online') return
    void runRadar(true)
    if (!liveDetect) return
    const timer = setInterval(() => { void runRadar(true) }, 12_000)
    return () => clearInterval(timer)
  }, [connection, liveDetect, runRadar])

  const quickLoginProvider = async (host: HostNode, provider: ProviderId, relogin = false) => {
    try {
      let account = mesh.state.accounts.find(item => item.hostId === host.id && item.provider === provider && item.useDefaultHome)
      if (!account) {
        const base = `${host.isLocal ? 'local' : host.name.slice(0, 24)}-${provider}`
        let name = base
        for (let index = 2; mesh.state.accounts.some(item => item.hostId === host.id && item.name.toLowerCase() === name.toLowerCase()); index++) {
          name = `${base}-${index}`
        }
        account = await api<AgentAccount>('/api/accounts', {
          method: 'POST',
          body: { hostId: host.id, provider, name, useDefaultHome: true, sandboxMode: 'read-only' },
        })
        mesh.putAccount(account)
      }
      setLogin({ id: account.id, relogin })
    } catch (error) {
      notify(error instanceof Error ? error.message : '准备登录账号失败。', 'error')
    }
  }

  const rescanHost = async (host: HostNode) => {
    try {
      await api(`/api/hosts/${idPath(host.id)}/rescan`, { method: 'POST', body: {} })
      notify(`已向「${host.name}」发送实时重检指令。`, 'success')
    } catch (error) {
      notify(error instanceof Error ? error.message : '触发重检失败。', 'error')
    }
  }

  const online = mesh.state.hosts.filter(host => host.status === 'online').length
  return <div className="page lan-page">
    <header className="page-head page-heading">
      <div className="page-head-copy">
        <span className="page-eyebrow">LAN radar</span>
        <h1>局域网雷达与主机</h1>
        <p>发现同网段的电脑和虚拟机，查看 CLI 安装与登录状态，并选择在哪台电脑打开授权。</p>
      </div>
      <div className="page-actions"><Badge dot tone={online ? 'green' : 'neutral'}>{online}/{mesh.state.hosts.length} 台主机在线</Badge></div>
    </header>

    <section className="panel radar-panel">
      <header className="radar-head radar-header">
        <div className="section-heading"><span className="context-icon"><Radar size={18} /></span><div><h2>局域网雷达发现</h2><p>UDP 广播 + ARP 活跃 IP 探测，自动发现局域网电脑与 Win11 虚拟机；每个地址逐行列出 Codex / Antigravity / OpenCode / CodeBuddy / Gemini / Qwen / Kimi / Copilot / Cursor 的实时状态。</p></div></div>
        <div className="radar-controls">
          <ToggleSwitch checked={liveDetect} onChange={setLiveDetect} label="实时自动检测" hint="12 秒" />
          <CdsButton tone="primary" icon={<Radar size={14} />} disabled={scan.busy} onClick={() => void scan.run(() => runRadar(false))}>{scan.busy ? '扫描中…' : '立即扫描'}</CdsButton>
        </div>
      </header>
      <div className="radar-body">
        <div className="radar-visual" aria-hidden="true">
          <span className="radar-ring" /><span className="radar-ring r2" /><span className="radar-ring r3" />
          <span className="radar-sweep" />
          <span className="radar-blip b1" /><span className="radar-blip b2" /><span className="radar-blip b3" />
          <span className="radar-core"><Radar size={18} /></span>
        </div>
        <div className="radar-stats">
          <div className="radar-stat-row"><strong>{peers.length}</strong><span>台局域网设备</span><span>·</span><span>{peers.filter(peer => peer.paired).length} 台已接入 AgentMesh</span></div>
          <div className="radar-stat-row"><span>最近扫描</span><code>{scannedAt ? clockTime(scannedAt) : '等待首次扫描'}</code><span>·</span><span>{liveDetect ? '自动重检已开启' : '自动重检已暂停'}</span></div>
          <div className="radar-legend">
            <span><span className="cds-dot" data-kind="ready" />已授权</span>
            <span><span className="cds-dot" data-kind="running" />已安装未授权</span>
            <span><span className="cds-dot" data-kind="idle" />未安装 / 未探测</span>
          </div>
        </div>
      </div>
      <div className="peer-list">
        {peers.length ? peers.map(peer => {
          const pairedHost = peer.hostId ? mesh.state.hosts.find(item => item.id === peer.hostId) : undefined
          const detected = pairedHost?.detectedProviders ?? peer.detectedProviders ?? []
          const displayName = peer.label || peer.name
          return <div className="peer-row radar-row" key={`${peer.source}-${peer.ip}`}>
            <div className="peer-main">
              <div className="peer-id">
                <strong className="peer-ip">{peer.ip}</strong>
                {displayName && <span className="peer-name">{displayName}</span>}
                {peer.label && peer.name && peer.name !== peer.label && <span className="peer-name mute">({peer.name})</span>}
                {peer.hostname && peer.hostname !== peer.name && peer.hostname !== displayName && <span className="peer-name mute">({peer.hostname})</span>}
                {peer.tags?.map(tag => <span className="identity-tag" key={tag}>{tag}</span>)}
                <Badge tone={peer.paired && peer.reachable ? 'green' : peer.source === 'udp' ? 'blue' : peer.reachable ? 'amber' : 'neutral'} dot>
                  {peer.paired ? (peer.reachable ? '已接入在线' : '已接入离线') : peer.source === 'udp' ? '局域网发现' : '在线 IP'}
                </Badge>
                {peer.rttMs !== null && <span className="peer-rtt">{peer.rttMs} ms</span>}
              </div>
              <div className="peer-actions radar-actions">
                {pairedHost && pairedHost.status === 'online' ? <>
                  <CdsButton size="xs" tone="ghost" icon={<RefreshCw size={12} />} onClick={() => void rescanHost(pairedHost)}>实时重检</CdsButton>
                  <QuickActions detected={pairedHost.detectedProviders} onInstall={provider => setInstalling({ host: pairedHost, provider })} onLogin={(provider, relogin) => void quickLoginProvider(pairedHost, provider, relogin)} />
                </> : <>
                  {info?.joinCommand && <CopyButton value={info.joinCommand} label="复制接入命令" notify={notify} className="btn btn-xs btn-secondary" />}
                  {info?.installCliCommand && <CopyButton value={info.installCliCommand} label="复制装 CLI 命令" notify={notify} className="btn btn-xs btn-ghost" />}
                </>}
              </div>
            </div>
            {detected.length ? <>
              <CliGrid detected={detected} />
              <PeerIdentities detected={detected} accounts={mesh.state.accounts}
                host={pairedHost ?? { id: peer.hostId, label: peer.label, name: peer.name || peer.hostname, primaryIp: peer.ip }} />
            </> : <p className="peer-note">{peer.paired ? '已接入，但尚未探测到厂商 CLI。' : '未运行 AgentMesh 节点；运行接入命令后可实时检测 CLI 与登录态。'}</p>}
          </div>
        }) : <p className="peer-note">点击「立即扫描」探测同局域网在线主机与已开启的 AgentMesh 节点。</p>}
      </div>
    </section>

    <div className="network-grid">
      <section className="panel network-panel">
        <header className="section-heading"><span className="context-icon"><Network size={17} /></span><div><h2>接入远程电脑 & 一键装 CLI</h2><p>在远程 Windows 11 主机的 PowerShell 中运行命令，即可一键装 Codex CLI 并接入 Hub。</p></div></header>
        {info ? <>
          <dl className="network-details">
            <div><dt>Hub 地址</dt><dd className="mono">{info.hubUrl}</dd></div>
            <div><dt>控制端口 / UDP 发现</dt><dd className="mono tnum">{info.port} / {info.discoveryPort}</dd></div>
            <div><dt>局域网 IPv4</dt><dd className="host-ips">{info.ips.length ? info.ips.map(ip => <code key={ip}>{ip}</code>) : '—'}</dd></div>
          </dl>
          <div className="token-box"><div><span>配对令牌</span><code>{visible ? info.pairToken : '•••• •••• •••• ••••'}</code></div><button className="icon-btn" type="button" onClick={() => setVisible(current => !current)} aria-label={visible ? '隐藏配对令牌' : '显示配对令牌'} title={visible ? '隐藏配对令牌' : '显示配对令牌'}>{visible ? <EyeOff size={15} /> : <Eye size={15} />}</button></div>
          {visible && <pre className="join-command" tabIndex={0}>{info.joinCommand}</pre>}
          <div className="tag-row">
            <CopyButton value={info.joinCommand} label="复制 Win11 接入命令" notify={notify} className="btn btn-sm btn-secondary" />
            {info.installCliCommand && <CopyButton value={info.installCliCommand} label="复制装 CLI 命令" notify={notify} className="btn btn-sm btn-secondary" />}
            <CdsButton size="sm" tone="ghost" icon={<RefreshCw size={13} />} onClick={() => setRotating(true)}>刷新令牌</CdsButton>
          </div>
        </> : <div className="network-placeholder"><p className="mute">{connection === 'online' ? '正在读取配对信息，或可手动重试。' : '等待 Hub 连接以读取配对信息。'}</p><CdsButton size="sm" tone="secondary" icon={<RefreshCw size={13} />} disabled={read.busy} onClick={() => void read.run(async () => setInfo(await api<NetworkInfo>('/api/network/info')))}>读取配对信息</CdsButton></div>}
      </section>

      <section className="panel network-panel">
        <header className="section-heading"><span className="context-icon"><Activity size={17} /></span><div><h2>定向 Ping 测速</h2><p>从 Hub 向指定局域网 IP 或主机名发起一次 Ping。</p></div></header>
        <form className="form-stack" onSubmit={event => {
          event.preventDefault()
          const value = target.trim()
          if (!value) return
          void ping.run(async () => {
            setResult(undefined)
            setResult(await api<PingResult>('/api/network/ping', { method: 'POST', body: { target: value } }))
          })
        }}>
          <label className="field">目标 IP 或主机名<input maxLength={253} required value={target} placeholder="例如：192.168.1.12" onChange={event => setTarget(event.target.value)} /></label>
          <CdsButton tone="secondary" type="submit" icon={<Radio size={14} />} disabled={ping.busy || !target.trim()} >{ping.busy ? '测速中…' : '开始测速'}</CdsButton>
        </form>
        {result && <div className="ping-result"><div><span className="mute">{result.target}</span><Badge tone={result.reachable ? 'green' : 'red'} dot>{result.reachable ? '可达' : '不可达'}</Badge></div><strong>{result.rttMs !== null ? <>{result.rttMs}<span> ms</span></> : '—'}</strong></div>}
      </section>
    </div>

    <div className="section-title"><h2>已接入节点</h2><span>{mesh.state.hosts.length} 台主机</span></div>
    {mesh.state.hosts.length ? <div className="host-grid">{[...mesh.state.hosts].sort((a, b) => Number(b.isLocal) - Number(a.isLocal)).map(host => <HostCard key={host.id} host={host} onRescan={() => void rescanHost(host)} onInstall={provider => setInstalling({ host, provider })} onLogin={(provider, relogin) => void quickLoginProvider(host, provider, relogin)} onEdit={() => setMarking(host)} remove={() => setRemoving(host)} />)}</div>
      : <section className="panel"><Empty icon={<Terminal size={24} />} title="还没有接入的主机" detail="启动 Hub 本机节点，或使用 PowerShell 命令接入远程电脑。" /></section>}

    {marking && <HostLabelDialog host={marking} mesh={mesh} notify={notify} onClose={() => setMarking(undefined)} />}
    {installing && <InstallDialog mesh={mesh} host={installing.host} provider={installing.provider} onClose={() => setInstalling(undefined)} notify={notify} onInstalled={() => void runRadar(true)} />}
    {login && <LoginDialog mesh={mesh} id={login.id} initialRelogin={login.relogin} onClose={() => setLogin(undefined)} notify={notify} />}
    {rotating && <Confirm title="刷新配对令牌" detail="此前复制的接入命令将失效。已配对的节点可以继续使用已有身份连接。" label="刷新令牌" onClose={() => setRotating(false)} notify={notify} action={async () => {
      await api('/api/pair/rotate', { method: 'POST' }); setVisible(false); setInfo(undefined); setRotating(false)
      setInfo(await api<NetworkInfo>('/api/network/info')); notify('配对令牌已刷新。', 'success')
    }} />}
    {removing && <Confirm title="移除离线主机" detail={`移除「${removing.name}」及其配对身份。该主机可以重新配对。`} label="移除主机" onClose={() => setRemoving(undefined)} notify={notify} action={async () => {
      await api(`/api/hosts/${idPath(removing.id)}`, { method: 'DELETE' }); mesh.dropHost(removing.id); setRemoving(undefined); notify('离线主机已移除。', 'success')
    }} />}
  </div>
}
