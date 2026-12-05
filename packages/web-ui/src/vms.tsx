import { useEffect, useMemo, useRef, useState } from 'react'
import { Boxes, CircleAlert, Cpu, Globe, HardDrive, KeyRound, Layers, Play, Plus, RefreshCw, Server, ShieldCheck, Square, Terminal, Trash2 } from 'lucide-react'
import { VM_PACKS, type AgentAccount, type VmEnvHealthReport, type VmEnvStatus, type VmInstance, type VmIsolationProfile, type VmPackId } from '@agent-mesh/shared'
import { CdsButton } from './design/widgets'
import { hostLabel, idPath } from './model'
import type { Mesh, VmActivity } from './use-mesh'
import { Badge, CopyButton, Dialog, Empty, useAction, type Notify } from './ui'

interface NetworkInfo { hubUrl: string; joinLinuxCommand?: string; installWslCommand?: string }
type HostTarget = { hostId: string; hostLabel: string }
type DeleteTarget = HostTarget & { vmName: string }
type IsolationTarget = HostTarget & { vm: VmInstance }
const healthTone = (overall: VmEnvHealthReport['overall']) => overall === 'ready' ? 'green' : overall === 'warning' ? 'amber' : 'red'
const healthText = (overall: VmEnvHealthReport['overall']) => overall === 'ready' ? '环境就绪' : overall === 'warning' ? '需注意' : '存在泄露风险'

const namePattern = /^[a-z0-9][a-z0-9-]{0,31}$/u
const packLabels: Record<VmPackId, string> = { codex: '预装 Codex CLI（独立多号登录）', 'lvs-haproxy': '预装 LVS / HAProxy / Nginx 运维套件' }
const packChips: Record<VmPackId, string> = { codex: 'Codex CLI', 'lvs-haproxy': 'LVS / HAProxy' }
const supportsVm = (host?: Mesh['state']['hosts'][number]) => !!host?.vmEngines?.includes('wsl2')
const codexLoggedIn = (status: AgentAccount['authStatus']) => status === 'logged_in' || status === 'api_key_ready'

function hostOptionLabel(host: Mesh['state']['hosts'][number]) {
  const origin = host.isLocal ? '[本机]' : `[${host.primaryIp || host.ips[0] || '远程'}]`
  return `${origin} ${hostLabel(host)}`
}

function hostTarget(host: Mesh['state']['hosts'][number]): HostTarget {
  return { hostId: host.id, hostLabel: `${hostLabel(host)}（${host.primaryIp || host.ips[0] || '地址未知'}）` }
}

function VmCard({ vm, busy, pending, guestOnline, codexStatus, onStart, onStop, onReconnect, onInstallLvs, onHealthCheck, onIsolation, onBrowser, onDelete, onAccounts, notify }: {
  vm: VmInstance
  busy: boolean
  pending: boolean
  guestOnline: boolean
  codexStatus?: AgentAccount['authStatus']
  onStart: () => void
  onStop: () => void
  onReconnect: () => void
  onInstallLvs: () => void
  onHealthCheck: () => void
  onIsolation: () => void
  onBrowser: () => void
  onDelete: () => void
  onAccounts: () => void
  notify: Notify
}) {
  return <article className="panel vm-card" data-state={vm.state}>
    <header className="vm-card-head">
      <span className="context-icon"><Server size={16} /></span>
      <div className="vm-card-copy"><h3>{vm.label}</h3><p className="mono">{vm.name}</p></div>
      <Badge tone={vm.state === 'running' ? 'green' : 'neutral'} dot>{vm.state === 'running' ? '运行中' : '已停止'}</Badge>
    </header>
    <div className="vm-meta">
      <span className="vm-chip"><Layers size={11} />WSL2</span>
      {vm.diskMb !== undefined && <span className="vm-chip"><HardDrive size={11} />{vm.diskMb} MB</span>}
      <span className="vm-chip"><Cpu size={11} />v{vm.version}</span>
      {vm.packs?.map(pack => <span className="vm-chip pack" key={pack}>{packChips[pack]}</span>)}
      {vm.isolation?.timezone && <span className="vm-chip"><Globe size={11} />{vm.isolation.timezone === 'auto' ? '自动时区' : vm.isolation.timezone}</span>}
      {vm.lastHealth && <Badge tone={healthTone(vm.lastHealth.overall)} dot>{healthText(vm.lastHealth.overall)}</Badge>}
      {codexStatus && <Badge tone={codexLoggedIn(codexStatus) ? 'green' : codexStatus === 'not_logged_in' ? 'amber' : 'neutral'} dot>
        {codexLoggedIn(codexStatus) ? 'Codex 已登录' : codexStatus === 'not_logged_in' ? 'Codex 未登录' : 'Codex 待检查'}
      </Badge>}
    </div>
    <div className="vm-connection" data-online={guestOnline ? 'true' : 'false'}>
      <span className="cds-dot" data-kind={guestOnline ? 'ready' : 'idle'} />
      <span>{guestOnline ? '已连入 AgentMesh' : vm.pairedHostId ? '已配对，来宾主机未在线' : '尚未连入 AgentMesh'}</span>
      {vm.pairedHostId && <code>{vm.pairedHostId}</code>}
    </div>
    {vm.lastHealth && <div className="vm-health-summary">
      <span>{vm.lastHealth.exitIp ?? '出口未知'}</span>
      <span>{vm.lastHealth.exitCountry ?? '国家未知'}</span>
      {vm.lastHealth.latencyAvgMs !== undefined && <span>{vm.lastHealth.latencyAvgMs} ms</span>}
    </div>}
    <footer className="vm-foot">
      {vm.state === 'running'
        ? <CdsButton size="xs" tone="secondary" icon={<Square size={12} />} disabled={busy} onClick={onStop}>停止释放内存</CdsButton>
        : <CdsButton size="xs" tone="secondary" icon={<Play size={12} />} disabled={busy} onClick={onStart}>启动并接入</CdsButton>}
      {vm.state === 'running' && !guestOnline && <CdsButton size="xs" tone="ghost" icon={<RefreshCw size={12} />} disabled={busy} onClick={onReconnect}>重新接入 Hub</CdsButton>}
      {!vm.packs?.includes('lvs-haproxy') && <CdsButton size="xs" tone="ghost" icon={<Plus size={12} />} disabled={busy} onClick={onInstallLvs}>装 LVS 套件</CdsButton>}
      {vm.pairedHostId && guestOnline && <CdsButton size="xs" tone="ghost" icon={<KeyRound size={12} />} disabled={busy} onClick={onAccounts}>去登录 Codex</CdsButton>}
      <CdsButton size="xs" tone="ghost" icon={<ShieldCheck size={12} />} disabled={busy} onClick={onHealthCheck}>环境体检</CdsButton>
      <CdsButton size="xs" tone="ghost" icon={<Globe size={12} />} disabled={busy} onClick={onIsolation}>净化与时区</CdsButton>
      <CdsButton size="xs" tone="ghost" icon={<Globe size={12} />} disabled={busy} onClick={onBrowser}>洁净浏览器</CdsButton>
      {(busy || pending) && <span className="vm-task-hint">{pending ? '任务执行中…' : '提交中…'}</span>}
      <CopyButton value={`wsl.exe -d ${vm.name}`} label="复制 WSL 命令" notify={notify} className="btn btn-xs btn-ghost" />
      <button className="icon-btn danger" type="button" aria-label={`删除 ${vm.name}`} title="删除虚拟主机" onClick={onDelete}><Trash2 size={14} /></button>
    </footer>
  </article>
}

function VmLog({ entries, onWatch }: { entries: Array<[string, VmActivity]>; onWatch: (id: string) => void }) {
  if (!entries.length) return null
  return <section className="panel vm-log-panel">
    <header className="section-heading">
      <span className="context-icon"><Terminal size={16} /></span>
      <div><h2>操作实时日志</h2><p>克隆、解包、预装与自动接入 Hub 的全过程会实时显示在这里。</p></div>
    </header>
    <div className="vm-ops">
      {entries.map(([id, activity]) => <details className="vm-op" key={id} open={!activity.result}>
        <summary>
          <span className="cds-dot" data-kind={activity.result ? (activity.result.ok ? 'ready' : 'error') : 'running'} />
          <strong>{activity.result?.vm?.label ?? (activity.result?.ok ? '任务已完成' : activity.result ? '任务失败' : '执行中…')}</strong>
          {activity.result?.detail && <span className="vm-op-detail">{activity.result.detail}</span>}
          <span className="vm-op-tools">
            <span className="vm-op-count">{(activity.logs ?? []).length} 行</span>
            <button className="btn btn-xs btn-ghost" type="button" onClick={event => {
              event.preventDefault()
              event.stopPropagation()
              onWatch(id)
            }}>放大查看</button>
          </span>
        </summary>
        <pre className="vm-op-log" tabIndex={0}>{(activity.logs ?? []).join('\n') || '正在等待目标主机输出…'}</pre>
      </details>)}
    </div>
  </section>
}

function VmLogDialog({ ids, mesh, onClose }: { ids: string[]; mesh: Mesh; onClose: () => void }) {
  const entries = ids.map(id => ({ id, activity: mesh.state.vmOps[id] })).filter((entry): entry is { id: string; activity: VmActivity } => !!entry.activity)
  const total = entries.reduce((sum, entry) => sum + (entry.activity.logs ?? []).length, 0)
  const logRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const element = logRef.current
    if (element) element.scrollTop = element.scrollHeight
  }, [total])
  const running = entries.some(entry => !entry.activity.result)
  return <Dialog title="虚拟主机任务进度" detail="克隆、解包、预装与自动接入 Hub 的实时过程。" onClose={onClose} wide>
    <div className="vm-ops" ref={logRef}>
      {entries.length ? entries.map(({ id, activity }) => <div className="vm-op-live" key={id}>
        <header>
          <span className="cds-dot" data-kind={activity.result ? (activity.result.ok ? 'ready' : 'error') : 'running'} />
          <strong>{activity.result?.vm?.label ?? id.slice(0, 8)}</strong>
          <span className="vm-op-detail">{activity.result ? (activity.result.ok ? '已完成' : '失败') : '执行中…'}</span>
          {activity.result?.detail && <span className="vm-op-detail">{activity.result.detail}</span>}
        </header>
        <pre className="vm-op-log" tabIndex={0}>{(activity.logs ?? []).join('\n') || '正在等待目标主机输出…'}</pre>
      </div>) : <p className="mute">等待目标主机响应…</p>}
    </div>
    <div className="form-footer">
      <span className="mute">{running ? '任务仍在执行，可关闭窗口稍后查看下方日志。' : '全部任务已完成。'}</span>
      <CdsButton tone="primary" onClick={onClose}>关闭</CdsButton>
    </div>
  </Dialog>
}

function CreateVmDialog({ mesh, target, env, notify, onClose, onSubmitted }: {
  mesh: Mesh
  target: HostTarget
  env?: VmEnvStatus
  notify: Notify
  onClose: () => void
  onSubmitted: (requestIds: string[]) => void
}) {
  const templates = env?.templateDistros ?? []
  const [name, setName] = useState('linux-lab')
  const [count, setCount] = useState(1)
  const [template, setTemplate] = useState(templates[0] ?? '')
  const [packs, setPacks] = useState<VmPackId[]>(['codex'])
  const [proxyUrl, setProxyUrl] = useState('')
  const { busy, run } = useAction(notify)
  const host = mesh.state.hosts.find(item => item.id === target.hostId)
  const online = host?.status === 'online'
  const slug = name.trim().toLowerCase().replace(/^amesh-/u, '')
  const valid = namePattern.test(slug) && !!template
  const toggle = (pack: VmPackId) => setPacks(current => current.includes(pack) ? current.filter(item => item !== pack) : [...current, pack])
  const submit = () => void run(async () => {
    if (!online) throw new Error('目标宿主机已离线，无法提交创建任务。')
    if (!valid) throw new Error('名称只允许小写字母、数字和短横线，且需要选择基础模板。')
    const names = count > 1 ? Array.from({ length: count }, (_, index) => `${slug}-${index + 1}`) : [slug]
    if (names.some(value => !namePattern.test(value))) throw new Error(`批量命名后名称过长，请缩短为 30 个字符以内。`)
    const requestIds: string[] = []
    for (const item of names) {
      const response = await mesh.api<{ requestId: string }>(`/api/hosts/${idPath(target.hostId)}/vms`, {
        method: 'POST',
        body: { name: item, templateDistro: template, packs, ...(proxyUrl.trim() ? { proxyUrl: proxyUrl.trim() } : {}), autoStart: true },
      })
      mesh.trackVmOp(target.hostId, response.requestId)
      requestIds.push(response.requestId)
    }
    notify(`已提交 ${names.length} 台虚拟主机的创建任务。`, 'success')
    onSubmitted(requestIds)
  })
  return <Dialog title="新建无头 Linux 虚拟主机" detail={`目标宿主机：${target.hostLabel} · 从 WSL2 母镜像克隆并自动接入 Hub`} onClose={onClose} wide>
    <form className="form-stack" onSubmit={event => { event.preventDefault(); submit() }}>
      {!online && <div className="notice error-notice"><CircleAlert size={14} /><span>目标宿主机已离线，暂时无法提交创建任务。</span></div>}
      <div className="form-grid">
        <label className="field">名称<input value={name} maxLength={32} autoFocus placeholder="例如：codex-lab"
          onChange={event => setName(event.target.value)} /><small>只允许小写字母、数字与短横线；批量创建时自动追加 -1…-N。</small></label>
        <label className="field">创建数量
          <select value={count} onChange={event => setCount(Number(event.target.value))}>
            {[1, 2, 3, 4, 5].map(value => <option key={value} value={value}>{value} 台</option>)}
          </select>
          <small>批量创建会逐台顺序克隆，避免同时写坏同一份母镜像。</small>
        </label>
      </div>
      <label className="field">基础模板
        <select value={template} required onChange={event => setTemplate(event.target.value)}>
          {templates.length
            ? templates.map(item => <option key={item} value={item}>{item}</option>)
            : <option value="">暂无可用 WSL 发行版，请先初始化 WSL2 环境</option>}
        </select>
      </label>
      <fieldset className="boxed-fieldset">
        <legend>预装套件</legend>
        <div className="form-stack">
          {VM_PACKS.map(pack => <label className="inline-check" key={pack}>
            <input type="checkbox" checked={packs.includes(pack)} onChange={() => toggle(pack)} />{packLabels[pack]}
          </label>)}
        </div>
      </fieldset>
      <label className="field">自定义代理地址（可选）
        <input value={proxyUrl} maxLength={300} placeholder="例如：http://192.168.0.108:7890" onChange={event => setProxyUrl(event.target.value)} />
        <small>留空则自动适配宿主机系统代理，并把 127.0.0.1 自动换算为 WSL2 网关地址。</small>
      </label>
      <div className="form-footer">
        <CdsButton tone="ghost" onClick={onClose}>取消</CdsButton>
        <CdsButton tone="primary" type="submit" icon={<Plus size={13} />} disabled={busy || !valid || !online}>{busy ? '提交中…' : online ? '开始创建' : '目标宿主机已离线'}</CdsButton>
      </div>
    </form>
  </Dialog>
}

function DeleteVmDialog({ mesh, target, hostOnline, notify, onClose, onSubmitted }: {
  mesh: Mesh
  target: DeleteTarget
  hostOnline: boolean
  notify: Notify
  onClose: () => void
  onSubmitted: (requestId: string) => void
}) {
  const { busy, run } = useAction(notify)
  return <Dialog title="删除虚拟主机" detail={`目标宿主机：${target.hostLabel} · 虚拟主机：${target.vmName}`} onClose={onClose}>
    {!hostOnline && <div className="notice error-notice"><CircleAlert size={14} /><span>目标宿主机已离线，无法提交删除任务。</span></div>}
    <p className="mute">将注销 <code>{target.vmName}</code> 并删除其受管磁盘目录，操作不可恢复。</p>
    <div className="form-footer">
      <CdsButton tone="ghost" onClick={onClose}>取消</CdsButton>
      <CdsButton tone="danger" disabled={busy || !hostOnline} onClick={() => void run(async () => {
        const vm = mesh.state.vmEnv[target.hostId]?.vms.find(item => item.name === target.vmName)
        const response = await mesh.api<{ requestId: string }>(`/api/hosts/${idPath(target.hostId)}/vms/${idPath(target.vmName)}${vm?.pairedHostId ? '?cleanup=1' : ''}`, { method: 'DELETE' })
        if (!response?.requestId) throw new Error('删除请求未被目标主机接受。')
        mesh.trackVmOp(target.hostId, response.requestId)
        onClose()
        notify('已提交删除任务，请查看实时日志确认结果。', 'success')
        onSubmitted(response.requestId)
      })}>{hostOnline ? '删除并释放磁盘' : '目标宿主机已离线'}</CdsButton>
    </div>
  </Dialog>
}

function HealthDialog({ mesh, target, notify, onClose, onIsolation }: {
  mesh: Mesh
  target: IsolationTarget
  notify: Notify
  onClose: () => void
  onIsolation: (baselineIp?: string) => void
}) {
  const { busy, run } = useAction(notify)
  const [report, setReport] = useState<VmEnvHealthReport | undefined>(target.vm.lastHealth)
  const liveReport = mesh.state.vmEnv[target.hostId]?.vms.find(vm => vm.name === target.vm.name)?.lastHealth
  useEffect(() => {
    setReport(liveReport)
  }, [liveReport])
  const check = () => void run(async () => {
    const next = await mesh.api<VmEnvHealthReport>(`/api/hosts/${idPath(target.hostId)}/vms/${idPath(target.vm.name)}/health-check`, { method: 'POST' })
    setReport(next)
    notify('环境体检完成。', 'success')
  })
  const statusTone = (status: string) => status === 'pass' ? 'green' : status === 'warn' ? 'amber' : 'red'
  return <Dialog title="环境体检详情" detail={`目标虚拟主机：${target.vm.label} · ${target.hostLabel}`} onClose={onClose} wide>
    <div className="isolation-stack">
      {report ? <>
        <div className="health-summary">
          <Badge tone={healthTone(report.overall)} dot>{healthText(report.overall)}</Badge>
          <span>{report.exitIp ?? '出口未知'}</span>
          <span>{[report.exitCountry, report.exitCity].filter(Boolean).join(' · ') || '归属地未知'}</span>
          {report.latencyAvgMs !== undefined && <span>{report.latencyAvgMs} ms</span>}
          {report.lossPercent !== undefined && <span>丢包 {report.lossPercent}%</span>}
        </div>
        <div className="health-check-list">
          {report.checks.map(item => <div className="health-check" data-status={item.status} key={item.id}>
            <Badge tone={statusTone(item.status)} dot>{item.label}</Badge>
            <span>{item.detail}</span>
          </div>)}
        </div>
      </> : <p className="mute">尚未获取体检结果，请点击「立即体检」。</p>}
      <div className="form-footer">
        <CdsButton tone="ghost" onClick={onClose}>关闭</CdsButton>
        <CdsButton tone="secondary" icon={<ShieldCheck size={13} />} disabled={busy} onClick={check}>{busy ? '体检中…' : '立即体检'}</CdsButton>
        <CdsButton tone="primary" disabled={busy || !report?.exitIp} onClick={() => onIsolation(report?.exitIp)}>锁定当前出口 IP 为基准</CdsButton>
        <CdsButton tone="primary" disabled={busy} onClick={() => onIsolation(undefined)}>去净化对齐</CdsButton>
      </div>
    </div>
  </Dialog>
}

function IsolationDialog({ mesh, target, notify, baselineIp, onClose, onSubmitted }: {
  mesh: Mesh
  target: IsolationTarget
  notify: Notify
  baselineIp?: string
  onClose: () => void
  onSubmitted: (requestId: string) => void
}) {
  const { busy, run } = useAction(notify)
  const existing = target.vm.isolation
  const [proxyUrl, setProxyUrl] = useState('')
  const [clearProxy, setClearProxy] = useState(false)
  const [timezone, setTimezone] = useState(existing?.timezone ?? 'auto')
  const [customTimezone, setCustomTimezone] = useState(existing?.timezone && existing.timezone !== 'auto' ? existing.timezone : '')
  const [locale, setLocale] = useState(existing?.locale ?? 'en_US.UTF-8')
  const [strictProxy, setStrictProxy] = useState(existing?.strictProxy ?? true)
  const [expectedExitIp, setExpectedExitIp] = useState(baselineIp ?? existing?.expectedExitIp ?? '')
  const [expectedCountry, setExpectedCountry] = useState(existing === undefined ? 'US' : (existing.expectedCountry ?? ''))
  const submit = () => void run(async () => {
    const profile: VmIsolationProfile = {
      proxyUrl: clearProxy ? '' : proxyUrl.trim() ? proxyUrl.trim() : undefined,
      timezone: timezone === 'custom' ? customTimezone.trim() : timezone,
      locale: locale.trim(),
      strictProxy,
      expectedExitIp: expectedExitIp.trim(),
      expectedCountry: expectedCountry.trim().toUpperCase(),
    }
    const response = await mesh.api<{ requestId: string }>(`/api/hosts/${idPath(target.hostId)}/vms/${idPath(target.vm.name)}/isolation`, { method: 'POST', body: profile })
    mesh.trackVmOp(target.hostId, response.requestId)
    notify('已提交环境净化任务，正在打开实时日志。', 'success')
    onSubmitted(response.requestId)
  })
  return <Dialog title="环境隔离配置" detail={`目标虚拟主机：${target.vm.label} · 应用后自动复检`} onClose={onClose} wide>
    <form className="form-stack" onSubmit={event => { event.preventDefault(); submit() }}>
      <label className="field">固定代理地址<input value={proxyUrl} maxLength={300} placeholder="留空保留原值或自动解析" onChange={event => setProxyUrl(event.target.value)} />
        <small>支持 http://、https://、socks5://；留空不会清除已保存的代理凭据。当前已保存：{existing?.proxyUrl ?? '自动解析'}</small>
        <label className="inline-check"><input type="checkbox" checked={clearProxy} onChange={event => setClearProxy(event.target.checked)} />清除已保存的固定代理（恢复自动解析）</label></label>
      <div className="form-grid">
        <label className="field">目标时区
          <select value={timezone} onChange={event => setTimezone(event.target.value)}>
            <option value="auto">跟随出口 IP 自动对齐 (auto)</option>
            <option value="America/Los_Angeles">America/Los_Angeles (美西)</option>
            <option value="America/New_York">America/New_York (美东)</option>
            <option value="Asia/Tokyo">Asia/Tokyo (东京)</option>
            <option value="Asia/Singapore">Asia/Singapore (新加坡)</option>
            <option value="Europe/London">Europe/London (伦敦)</option>
            <option value="custom">自定义 IANA 时区</option>
          </select>
        </label>
        <label className="field">自定义时区<input value={timezone === 'custom' ? customTimezone : ''} disabled={timezone !== 'custom'} onChange={event => setCustomTimezone(event.target.value)} />
          <small>例如 America/Chicago；会先校验再写入来宾系统。</small></label>
        <label className="field">语言区域<input value={locale} maxLength={14} onChange={event => setLocale(event.target.value)} /><small>默认 en_US.UTF-8，保持纯英文环境。</small></label>
        <label className="field">期望出口国家<input value={expectedCountry} maxLength={2} onChange={event => setExpectedCountry(event.target.value)} /><small>ISO-2，例如 US、JP、SG；不允许 CN。</small></label>
        <label className="field">锁定基准出口 IPv4<input value={expectedExitIp} maxLength={15} onChange={event => setExpectedExitIp(event.target.value)} /><small>留空将清除已保存的基准 IP；从体检弹窗锁定优先于此值。</small></label>
        <label className="inline-check"><input type="checkbox" checked={strictProxy} onChange={event => setStrictProxy(event.target.checked)} />严格单出口防泄露 (Fail-Closed)</label>
      </div>
      <div className="form-footer">
        <CdsButton tone="ghost" onClick={onClose}>取消</CdsButton>
        <CdsButton tone="primary" type="submit" disabled={busy}>{busy ? '提交中…' : '应用净化并复检'}</CdsButton>
      </div>
    </form>
  </Dialog>
}

function BrowserDialog({ mesh, target, notify, onClose }: { mesh: Mesh; target: IsolationTarget; notify: Notify; onClose: () => void }) {
  const { busy, run } = useAction(notify)
  const [url, setUrl] = useState('https://browserleaks.com/ip')
  const submit = () => void run(async () => {
    const result = await mesh.api<{ browser: string; profileDir: string; timezone: string; locale: string; proxyRedacted?: string; url: string }>(`/api/hosts/${idPath(target.hostId)}/vms/${idPath(target.vm.name)}/browser`, { method: 'POST', body: { url: url.trim() } })
    notify(`洁净浏览器已启动：${result.timezone} · ${result.locale} · ${result.proxyRedacted ?? '自动代理'}`, 'success')
    onClose()
  })
  return <Dialog title="启动洁净浏览器" detail={`目标虚拟主机：${target.vm.label} · 独立配置目录与单出口策略`} onClose={onClose}>
    <form className="form-stack" onSubmit={event => { event.preventDefault(); submit() }}>
      <label className="field">检测页面<input value={url} maxLength={500} onChange={event => setUrl(event.target.value)} /><small>仅允许 HTTPS 或本机 HTTP 地址，禁止 file/javascript/data。</small></label>
      <div className="form-footer">
        <CdsButton tone="ghost" onClick={onClose}>取消</CdsButton>
        <CdsButton tone="primary" type="submit" icon={<Globe size={13} />} disabled={busy}>{busy ? '启动中…' : '启动隔离浏览器'}</CdsButton>
      </div>
    </form>
  </Dialog>
}

export function Vms({ mesh, notify, openAccounts }: { mesh: Mesh; notify: Notify; openAccounts: (hostId?: string) => void }) {
  const online = useMemo(() => mesh.state.hosts.filter(host => host.status === 'online'), [mesh.state.hosts])
  const [selected, setSelected] = useState<string>()
  const [creating, setCreating] = useState<HostTarget>()
  const [removing, setRemoving] = useState<DeleteTarget>()
  const [healthTarget, setHealthTarget] = useState<IsolationTarget>()
  const [isolationTarget, setIsolationTarget] = useState<{ target: IsolationTarget; baselineIp?: string }>()
  const [browserTarget, setBrowserTarget] = useState<IsolationTarget>()
  const [watching, setWatching] = useState<string[]>()
  const [afterDelete, setAfterDelete] = useState<{ hostId: string; requestId: string }>()
  const [network, setNetwork] = useState<NetworkInfo>()
  const [envBusy, setEnvBusy] = useState(false)
  const seqRef = useRef(new Map<string, number>())
  const loadedRef = useRef(new Set<string>())
  const controllersRef = useRef(new Map<string, AbortController>())
  const activeIdRef = useRef<string | undefined>(undefined)
  const connectionRef = useRef(mesh.connection)
  const { api, connection } = mesh
  const activeHost = online.find(host => host.id === selected) ?? online.find(host => host.isLocal) ?? online[0]
  const activeId = activeHost?.id
  activeIdRef.current = activeId
  const vmCapable = supportsVm(activeHost)
  const env = activeId ? mesh.state.vmEnv[activeId] : undefined

  const refresh = (hostId: string) => {
    const seq = (seqRef.current.get(hostId) ?? 0) + 1
    seqRef.current.set(hostId, seq)
    // Capture the live-env generation before the request. If a `vm.complete`
    // lands while this inspect is in flight, putVmEnv drops this stale snapshot.
    const version = mesh.vmEnvVersion(hostId)
    // Each host owns its own controller, so refreshing A never cancels B.
    controllersRef.current.get(hostId)?.abort()
    const controller = new AbortController()
    controllersRef.current.set(hostId, controller)
    if (hostId === activeIdRef.current) setEnvBusy(true)
    void api<VmEnvStatus>(`/api/hosts/${idPath(hostId)}/vms`, { signal: controller.signal }).then(next => {
      if (seqRef.current.get(hostId) !== seq || controller.signal.aborted) return
      mesh.putVmEnv(hostId, next, version)
      loadedRef.current.add(hostId)
    }).catch(reason => {
      if (seqRef.current.get(hostId) !== seq || controller.signal.aborted) return
      notify(reason instanceof Error ? reason.message : '读取 WSL2 环境失败。', 'error')
    }).finally(() => {
      if (controllersRef.current.get(hostId) === controller) controllersRef.current.delete(hostId)
      if (seqRef.current.get(hostId) === seq && hostId === activeIdRef.current) setEnvBusy(false)
    })
  }
  const refreshRef = useRef(refresh)
  refreshRef.current = refresh

  useEffect(() => {
    const reconnected = connection === 'online' && connectionRef.current !== 'online'
    connectionRef.current = connection
    if (!activeId || connection !== 'online' || !vmCapable) {
      if (activeId) {
        controllersRef.current.get(activeId)?.abort()
        seqRef.current.set(activeId, (seqRef.current.get(activeId) ?? 0) + 1)
      }
      setEnvBusy(false)
      return
    }
    if (!reconnected && loadedRef.current.has(activeId)) return
    refreshRef.current(activeId)
  }, [activeId, connection, vmCapable])

  useEffect(() => () => {
    for (const controller of controllersRef.current.values()) controller.abort()
    controllersRef.current.clear()
  }, [])

  const hostSignal = mesh.state.hosts.map(host => `${host.id}:${host.status}`).sort().join('|')
  const hostSignalRef = useRef(hostSignal)
  useEffect(() => {
    if (hostSignal === hostSignalRef.current) return
    hostSignalRef.current = hostSignal
    if (!activeId || connection !== 'online' || !vmCapable || !loadedRef.current.has(activeId)) return
    refreshRef.current(activeId)
  }, [hostSignal, activeId, connection, vmCapable])

  useEffect(() => {
    if (!afterDelete || !mesh.state.vmOps[afterDelete.requestId]?.result) return
    const host = mesh.state.hosts.find(item => item.id === afterDelete.hostId)
    setAfterDelete(undefined)
    if (host?.status === 'online' && supportsVm(host)) refreshRef.current(afterDelete.hostId)
  }, [afterDelete, mesh.state.vmOps, mesh.state.hosts])

  // HTTP recovery only records the result; a real inspect must provide the
  // live environment so an older recovered snapshot never wins.
  const refreshSeqRef = useRef(new Map<string, number>())
  useEffect(() => {
    if (!activeId) return
    const seq = mesh.state.vmEnvRefreshSeq[activeId] ?? 0
    if (seq <= (refreshSeqRef.current.get(activeId) ?? 0)) return
    refreshSeqRef.current.set(activeId, seq)
    if (connection !== 'online' || !vmCapable) return
    refreshRef.current(activeId)
  }, [activeId, connection, vmCapable, mesh.state.vmEnvRefreshSeq])

  useEffect(() => {
    if (connection !== 'online') return
    const controller = new AbortController()
    void api<NetworkInfo>('/api/network/info', { signal: controller.signal }).then(setNetwork).catch(() => undefined)
    return () => controller.abort()
  }, [api, connection])

  const operate = useAction(notify)
  const startVm = (vm: VmInstance, packs = vm.packs, action = '启动并接入') => void operate.run(async () => {
    if (!activeId) return
    const response = await api<{ requestId?: string }>(`/api/hosts/${idPath(activeId)}/vms/${idPath(vm.name)}/start`, { method: 'POST', body: { ...(packs?.length ? { packs } : {}) } })
    if (response?.requestId) {
      mesh.trackVmOp(activeId, response.requestId)
      setWatching([response.requestId])
    }
    notify(`已提交「${vm.label}」${action}任务。`, 'success')
  })
  const stopVm = (vm: VmInstance) => void operate.run(async () => {
    if (!activeId) return
    const response = await api<{ requestId?: string }>(`/api/hosts/${idPath(activeId)}/vms/${idPath(vm.name)}/stop`, { method: 'POST', body: {} })
    if (response?.requestId) {
      mesh.trackVmOp(activeId, response.requestId)
      setWatching([response.requestId])
    }
    notify(`已提交「${vm.label}」停止任务。`, 'success')
  })
  const healthTargetFrom = (vm: VmInstance) => activeHost ? { ...hostTarget(activeHost), vm } : undefined
  const setup = () => void operate.run(async () => {
    if (!activeId) return
    const response = await api<{ requestId: string }>(`/api/hosts/${idPath(activeId)}/vms/setup`, { method: 'POST', body: {} })
    mesh.trackVmOp(activeId, response.requestId)
    setWatching([response.requestId])
    notify('已开始初始化 WSL2 环境，实时日志已弹出。', 'success')
  })

  const hostOps = Object.entries(mesh.state.vmOps).filter(([, activity]) => activity.hostId === activeId)
  const vmPending = hostOps.some(([, activity]) => !activity.result)
  const ops = hostOps.slice(-4).reverse()
  const vms = env?.vms ?? []
  const running = vms.filter(vm => vm.state === 'running').length
  const ready = !!env && env.wslInstalled && env.templateDistros.length > 0

  return <div className="page vms-page">
    <header className="page-head page-heading">
      <div className="page-head-copy">
        <span className="page-eyebrow">Virtual hosts</span>
        <h1>虚拟主机</h1>
        <p>在任意 Windows 主机上克隆轻量 WSL2 无头 Linux 虚拟主机，预装 Codex CLI 与运维套件，并自动接入 AgentMesh。</p>
      </div>
      <div className="page-actions">
        <label className="field vm-host-picker">目标宿主机
          <select className="compact-select" value={activeId ?? ''} onChange={event => {
            if (activeId) {
              controllersRef.current.get(activeId)?.abort()
              seqRef.current.set(activeId, (seqRef.current.get(activeId) ?? 0) + 1)
            }
            setSelected(event.target.value)
            setEnvBusy(false)
          }} disabled={!online.length}>
            {online.length ? online.map(host => <option key={host.id} value={host.id}>{hostOptionLabel(host)}</option>) : <option value="">暂无在线主机</option>}
          </select>
        </label>
        <CdsButton tone="primary" icon={<Plus size={14} />} disabled={!activeHost || !vmCapable || !ready} onClick={() => activeHost && setCreating(hostTarget(activeHost))}>新建无头 Linux 虚拟主机</CdsButton>
      </div>
    </header>

    {!activeHost
      ? <section className="panel"><Empty icon={<Server size={24} />} title="还没有在线的宿主机" detail="先在「局域网与主机」接入一台 Windows 电脑，或在 Hub 本机启动节点。" /></section>
      : !vmCapable
        ? <section className="panel"><Empty icon={<CircleAlert size={24} />} title="该宿主机需要升级节点" detail="当前节点未声明 WSL2 虚拟主机能力（vmEngines 不含 wsl2），请升级并重启该主机上的 AgentMesh 节点后再使用虚拟主机。升级前不会发起环境检测请求。" /></section>
        : <>
          <section className="panel vm-env-card">
            <header className="vm-env-head">
              <div className="section-heading">
                <span className="context-icon"><Boxes size={17} /></span>
                <div><h2>WSL2 环境体检</h2><p>{hostOptionLabel(activeHost)} · 虚拟主机管理随节点下发，可通吃本机与局域网 Windows 电脑。</p></div>
              </div>
              <div className="vm-env-actions">
                <Badge tone={ready ? 'green' : 'amber'} dot>{ready ? '环境已就绪' : '需要初始化'}</Badge>
                <CdsButton size="xs" tone="ghost" icon={<RefreshCw size={12} />} disabled={envBusy} onClick={() => activeId && refresh(activeId)}>{envBusy ? '检测中…' : '重新检测'}</CdsButton>
              </div>
            </header>
            {env ? <>
              <dl className="vm-env-details">
                <div><dt>WSL2 安装态</dt><dd><Badge tone={env.wslInstalled ? 'green' : 'amber'} dot>{env.wslInstalled ? '已安装' : '未安装'}</Badge></dd></div>
                <div><dt>默认版本</dt><dd className="mono tnum">WSL {env.defaultVersion ?? '—'}</dd></div>
                <div><dt>母镜像缓存</dt><dd><Badge tone={env.baseImageCached ? 'green' : 'neutral'}>{env.baseImageCached ? '已缓存' : '未缓存'}</Badge></dd></div>
                {env.hyperv && <div><dt>Hyper-V 硬件虚拟化</dt><dd><Badge tone={env.hyperv.vmmsRunning ? 'green' : 'neutral'} dot>{env.hyperv.vmmsRunning ? '运行中 · 已就绪' : '未开启'}</Badge></dd></div>}
                <div><dt>磁盘剩余</dt><dd className="mono tnum">{env.freeDiskGb !== undefined ? `${env.freeDiskGb} GB` : '—'}</dd></div>
                <div className="wide-detail"><dt>可用基础模板</dt><dd className="tag-row">{env.templateDistros.length
                  ? env.templateDistros.map(item => <code key={item}>{item}</code>)
                  : <span className="mute">尚未安装任何 Linux 发行版</span>}</dd></div>
              </dl>
              {env.detail && <div className="notice" data-tone={ready ? 'info' : 'warning'}><CircleAlert size={14} /><span>{env.detail}</span></div>}
              {env.needsReboot && <div className="notice error-notice"><CircleAlert size={14} /><span>WSL2 安装需要重启 Windows 后生效，请重启后回到本页重新检测。</span></div>}
            </> : <p className="mute">{envBusy ? '正在读取 WSL2 环境…' : '暂时无法读取环境，请点击「重新检测」。'}</p>}
            <div className="vm-env-buttons">
              {(!env || !ready) && <CdsButton tone="secondary" icon={<Terminal size={13} />} disabled={operate.busy || !env?.supported} onClick={setup}>一键初始化 WSL2 环境</CdsButton>}
              {network?.installWslCommand && <CopyButton value={network.installWslCommand} label="复制 WSL 预装脚本" notify={notify} className="btn btn-sm btn-secondary" />}
              {network?.joinLinuxCommand && <CopyButton value={network.joinLinuxCommand} label="复制通用 Linux 接入命令" notify={notify} className="btn btn-sm btn-ghost" />}
            </div>
          </section>

          <VmLog entries={ops} onWatch={id => setWatching([id])} />

          <div className="section-title"><h2>受管虚拟主机</h2><span>{vms.length} 台 · {running} 台运行中</span></div>
          {vms.length
            ? <div className="vm-grid">{vms.map(vm => {
              const guest = vm.pairedHostId ? mesh.state.hosts.find(host => host.id === vm.pairedHostId) : undefined
              const guestOnline = guest?.status === 'online'
              const codexAccount = vm.pairedHostId ? mesh.state.accounts.find(account => account.hostId === vm.pairedHostId && account.provider === 'codex') : undefined
              return <VmCard key={vm.name} vm={vm} busy={operate.busy || vmPending} pending={vmPending} guestOnline={guestOnline}
                codexStatus={codexAccount?.authStatus}
                onStart={() => startVm(vm)} onStop={() => stopVm(vm)}
                onReconnect={() => startVm(vm, vm.packs, '重新接入 Hub')}
                onInstallLvs={() => startVm(vm, [...(vm.packs ?? []), 'lvs-haproxy'], '补装 LVS 套件')}
                onHealthCheck={() => { const target = healthTargetFrom(vm); if (target) setHealthTarget(target) }}
                onIsolation={() => { const target = healthTargetFrom(vm); if (target) setIsolationTarget({ target }) }}
                onBrowser={() => { const target = healthTargetFrom(vm); if (target) setBrowserTarget(target) }}
                onDelete={() => setRemoving({ ...hostTarget(activeHost), vmName: vm.name })}
                notify={notify}
                onAccounts={() => openAccounts(vm.pairedHostId)} />
            })}</div>
            : <section className="panel"><Empty icon={<Boxes size={24} />} title="还没有受管虚拟主机" detail={ready ? '点击右上角「新建无头 Linux 虚拟主机」，从母镜像克隆一台独立 Linux。' : '先一键初始化 WSL2 环境，再创建虚拟主机。'} /></section>}
        </>}

    {creating && <CreateVmDialog mesh={mesh} target={creating} env={mesh.state.vmEnv[creating.hostId]} notify={notify} onClose={() => setCreating(undefined)}
      onSubmitted={requestIds => { setCreating(undefined); setWatching(requestIds) }} />}
    {removing && <DeleteVmDialog mesh={mesh} target={removing} hostOnline={mesh.state.hosts.some(host => host.id === removing.hostId && host.status === 'online')}
      notify={notify} onClose={() => setRemoving(undefined)} onSubmitted={requestId => {
        setWatching([requestId])
        setAfterDelete({ hostId: removing.hostId, requestId })
      }} />}
    {healthTarget && <HealthDialog mesh={mesh} target={healthTarget} notify={notify} onClose={() => setHealthTarget(undefined)}
      onIsolation={baselineIp => { const target = healthTarget; setHealthTarget(undefined); if (target) setIsolationTarget({ target, baselineIp }) }} />}
    {isolationTarget && <IsolationDialog mesh={mesh} target={isolationTarget.target} baselineIp={isolationTarget.baselineIp} notify={notify}
      onClose={() => setIsolationTarget(undefined)} onSubmitted={requestId => { setIsolationTarget(undefined); setWatching([requestId]) }} />}
    {browserTarget && <BrowserDialog mesh={mesh} target={browserTarget} notify={notify} onClose={() => setBrowserTarget(undefined)} />}
    {watching && <VmLogDialog ids={watching} mesh={mesh} onClose={() => setWatching(undefined)} />}
  </div>
}
