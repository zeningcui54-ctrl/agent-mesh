import { useId, useRef, useState } from 'react'
import { Bolt, FolderOpen, History, Plus, Send, Square, Terminal, UserRound } from 'lucide-react'
import type { ReasoningEffort, SandboxMode, WorkerDispatch } from '@agent-mesh/shared'
import { isImeComposing } from './design/motion'
import { CdsButton, ScrollList } from './design/widgets'
import { clockTime, dateTime, duration, hostOriginBadge, hostOriginFor, idPath, localHostsFirst, readCwdHistory, rememberCwd, sandboxModes, storedCwd, workerStatuses } from './model'
import { WorkspacePickerDialog } from './workspace-picker'
import type { Mesh } from './use-mesh'
import { AccountDisplay, AccountOptions, Badge, Dialog, EffortSelect, Empty, Markdown, ModelSelect, ProviderMark, Transcript, TurnContent, useAction, type Notify } from './ui'

function DispatchDialog({ mesh, onClose, onStart, notify }: { mesh: Mesh; onClose: () => void; onStart: (id: string) => void; notify: Notify }) {
  const firstAccount = mesh.state.accounts.find(account => mesh.state.hosts.some(host => host.id === account.hostId && host.status === 'online')) ?? mesh.state.accounts[0]
  const [hostId, setHostId] = useState(firstAccount?.hostId ?? mesh.state.hosts.find(host => host.isLocal)?.id ?? '')
  const [accountId, setAccountId] = useState(firstAccount?.id ?? '')
  const [model, setModel] = useState('')
  const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffort | ''>('')
  const cwdInputId = useId()
  const [cwd, setCwd] = useState(storedCwd)
  const [sandbox, setSandbox] = useState<SandboxMode | ''>('workspace-write')
  const [showWorkspacePicker, setShowWorkspacePicker] = useState(false)
  const [recentCwds, setRecentCwds] = useState(readCwdHistory)
  const selectCwd = (path: string) => {
    setCwd(path)
    rememberCwd(path)
    setRecentCwds(readCwdHistory())
  }
  const [spec, setSpec] = useState('')
  const account = mesh.state.accounts.find(item => item.id === accountId)
  const host = mesh.state.hosts.find(item => item.id === hostId)
  const effectiveSandbox = sandbox || account?.sandboxMode || 'read-only'
  const { run, busy } = useAction(notify)
  return <><Dialog wide title="发起单点派单" detail="指定目标主机和账号，由它接手一项任务。" onClose={onClose}>
    <form className="form-stack" onSubmit={event => {
      event.preventDefault()
      void run(async () => {
        if (host?.status !== 'online') throw new Error('目标主机离线，请先连接该节点。')
        if (effectiveSandbox === 'workspace-write' && !(cwd.trim() || account?.cwd)) throw new Error('请填写目标主机上的工作目录。')
        const started = await mesh.api<WorkerDispatch>('/api/workers/start', { method: 'POST', body: {
          accountId, hostId, model: model.trim() || undefined, reasoningEffort: reasoningEffort || undefined,
          cwd: cwd.trim() || undefined, sandboxMode: sandbox || undefined, spec: spec.trim(),
        } })
        if (cwd.trim()) rememberCwd(cwd.trim())
        mesh.putWorker(started); onStart(started.id); onClose(); notify('任务已派发。', 'success')
      })
    }}>
      <div className="form-grid"><label className="field">目标主机<select required value={hostId} onChange={event => {
        const id = event.target.value
        const nextAccount = mesh.state.accounts.find(item => item.hostId === id)
        if (id !== hostId) setCwd(nextAccount?.cwd ?? '')
        setHostId(id)
        setAccountId(nextAccount?.id ?? '')
        setModel('')
        setReasoningEffort('')
      }}><option value="">选择主机</option>{localHostsFirst(mesh.state.hosts).map(item => <option key={item.id} value={item.id}>{hostOriginBadge(item, true)} · {item.status === 'online' ? '在线' : '离线'}</option>)}</select></label>
        <label className="field">账号槽位<select required value={accountId} onChange={event => {
          const id = event.target.value
          setAccountId(id)
          setModel('')
          setReasoningEffort('')
          const nextAccount = mesh.state.accounts.find(item => item.id === id)
          if (nextAccount && nextAccount.hostId !== hostId) {
            setHostId(nextAccount.hostId)
            setCwd(nextAccount.cwd ?? '')
          }
        }}>
          <option value="">选择账号</option>
          <AccountOptions accounts={mesh.state.accounts} hosts={mesh.state.hosts} modelFor={item => (item.id === accountId ? model.trim() : '') || item.model} />
        </select></label></div>
      <div className="form-grid"><label className="field">覆盖模型<ModelSelect provider={account?.provider} models={account?.availableModels} value={model} onChange={setModel} ariaLabel="覆盖模型"
        defaultLabel={`沿用账号默认（${account?.model || 'CLI 默认'}）`} placeholder={account?.model || '沿用账号默认模型'} /></label><label className="field">沙箱模式<select value={sandbox} onChange={event => setSandbox(event.target.value as SandboxMode | '')}><option value="">沿用账号 · {sandboxModes[account?.sandboxMode ?? 'read-only']}</option>{Object.entries(sandboxModes).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></label></div>
      <label className="field">推理强度<EffortSelect value={reasoningEffort} onChange={effort => setReasoningEffort(effort ?? '')}
        defaultLabel={`沿用账号默认（${account?.reasoningEffort ?? 'high'}）`} /></label>
      <div className="field">
        <div className="pipeline-cwd-label"><label htmlFor={cwdInputId}>工作目录{effectiveSandbox === 'workspace-write' && !account?.cwd ? '（必填）' : ''}</label>
          <CdsButton type="button" size="xs" tone="ghost" icon={<FolderOpen size={13} />} onClick={() => setShowWorkspacePicker(true)}>浏览磁盘 / 新建目录</CdsButton>
        </div>
        <input id={cwdInputId} required={effectiveSandbox === 'workspace-write' && !account?.cwd} value={cwd} onChange={event => setCwd(event.target.value)} placeholder={account?.cwd || '目标主机上的目录'} />
        {recentCwds.length > 0 && <div className="pipeline-cwd-history" aria-label="最近目录">
          <span className="mute"><History size={12} />最近目录</span>
          {recentCwds.map(path => <button key={path} type="button" className="pipeline-cwd-chip" title={path} onClick={() => selectCwd(path)}><span>{path}</span></button>)}
        </div>}
      </div>
      <label className="field">任务说明<textarea required value={spec} maxLength={64000} rows={6} onChange={event => setSpec(event.target.value)} placeholder="描述目标、可修改的范围和验收条件…" /></label>
      <div className="form-footer"><CdsButton tone="ghost" onClick={onClose}>取消</CdsButton><CdsButton tone="primary" type="submit" icon={<Bolt size={14} />} disabled={busy || !accountId || !spec.trim()}>发起派单</CdsButton></div>
    </form>
  </Dialog>
    {showWorkspacePicker && <WorkspacePickerDialog mesh={mesh} hosts={mesh.state.hosts} allowedHostIds={hostId ? [hostId] : ['local']}
      initialHostId={hostId || 'local'} initialPath={cwd.trim() || account?.cwd || ''} notify={notify} close={() => setShowWorkspacePicker(false)} pick={path => {
        selectCwd(path)
        setShowWorkspacePicker(false)
      }} />}
  </>
}

function WorkerThread({ worker, mesh, notify }: { worker: WorkerDispatch; mesh: Mesh; notify: Notify }) {
  const [body, setBody] = useState('')
  const composing = useRef(false)
  const { busy, run } = useAction(notify)
  const account = mesh.state.accounts.find(item => item.id === worker.accountId)
  const host = hostOriginFor(mesh.state.hosts, worker.hostId)
  const dispatchAccount = { ...account, provider: worker.provider, model: worker.model }
  const active = worker.status === 'running' || worker.status === 'queued'
  const path = `/api/workers/${idPath(worker.id)}`
  const [label, tone] = workerStatuses[worker.status]
  const follow = () => {
    const text = body.trim()
    if (!text || active) return
    void run(async () => {
      mesh.putWorker(await mesh.api<WorkerDispatch>(`${path}/send`, { method: 'POST', body: { body: text } }))
      setBody(current => current.trim() === text ? '' : current)
    })
  }
  return <section className="room-canvas">
    <header className="room-head">
      <div className="room-head-main">
        <div className="room-title-row">
          <h1>{account?.name ?? '派单任务'}</h1>
          <Badge tone={tone} dot>{label}</Badge>
        </div>
        <AccountDisplay account={dispatchAccount} host={host} />
        <div className="room-meta">
          <span>{sandboxModes[worker.sandboxMode]}</span>
          <span className="sep">·</span>
          <span>{worker.turns.length} 轮</span>
        </div>
        <div className="worker-context"><span className="mono" title={worker.id}>{worker.id.slice(0, 8)}</span><span className="tnum">{dateTime(worker.createdAt)}</span>{worker.cwd && <code title={worker.cwd}>{worker.cwd}</code>}</div>
      </div>
      <div className="room-actions">
        {active && <CdsButton size="sm" tone="danger" icon={<Square size={11} />} disabled={busy} onClick={() => void run(async () => {
          mesh.putWorker(await mesh.api<WorkerDispatch>(`${path}/abort`, { method: 'POST' })); notify('已请求中止派单。', 'success')
        })}>中止派单</CdsButton>}
      </div>
    </header>

    <Transcript label="派单对话" revision={worker.turns}>
      {worker.turns.length ? <div className="message-list">{worker.turns.map(turn => <div className="worker-turn" key={turn.id}>
        <div className="msg-human">
          <div className="human-stack">
            <div className="human-bubble"><Markdown source={turn.prompt} notify={notify} /></div>
            <div className="human-meta"><UserRound size={10} /><span>派单者</span><time dateTime={turn.createdAt}>{clockTime(turn.createdAt)}</time></div>
          </div>
        </div>
        <article className="msg-agent">
          <ProviderMark provider={worker.provider} />
          <div className="agent-body">
            <header className="agent-head">
              <AccountDisplay account={dispatchAccount} host={host} />
              {turn.durationMs !== undefined && <span className="agent-meta tnum">{duration(turn.durationMs)}</span>}
              <time className="agent-meta tnum" dateTime={turn.createdAt}>{clockTime(turn.createdAt)}</time>
              {turn.status === 'streaming' && <span className="timeline-quiet-dots" aria-label="正在生成"><span /><span /><span /></span>}
              {turn.status === 'error' && <Badge tone="red" dot>失败</Badge>}
              {turn.status === 'aborted' && <Badge tone="amber" dot>已中止</Badge>}
            </header>
            <div className="agent-content"><TurnContent content={turn.content} status={turn.status} error={turn.error} events={turn.events} notify={notify} /></div>
          </div>
        </article>
      </div>)}</div>
        : <Empty icon={<Terminal size={26} />} title="稍后开始执行" detail="首轮执行开始后，对话会在这里实时更新。" />}
    </Transcript>

    <div className="composer-dock">
      <div className="composer-inner">
        <form className="composer" onSubmit={event => { event.preventDefault(); follow() }}>
          <textarea aria-label="跟进指令" rows={1} maxLength={64000} value={body} onChange={event => setBody(event.target.value)}
            placeholder={active ? '可以提前撰写指令，当前回合结束后再发送。' : '输入跟进指令，继续此派单…'}
            onCompositionStart={() => { composing.current = true }}
            onCompositionEnd={() => { composing.current = false }}
            onKeyDown={event => {
              if (composing.current || isImeComposing(event)) return
              if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); follow() }
            }} />
          <div className="composer-bar">
            <div className="composer-tools">
              <span className="dot-label">{active ? <><span className="cds-dot" data-kind="running" />当前回合运行中</> : <><span className="cds-dot" data-kind="ready" />等待指令</>}</span>
            </div>
            <span className="composer-hint">Enter 发送 · Shift+Enter 换行</span>
            <button className="composer-send" type="submit" disabled={active || busy || !body.trim()} aria-label="发送跟进指令" title="发送跟进指令"><Send size={14} /><span>发送跟进</span></button>
          </div>
        </form>
      </div>
    </div>
  </section>
}

export function Workers({ mesh, notify }: { mesh: Mesh; notify: Notify }) {
  const [selected, setSelected] = useState<string>()
  const [create, setCreate] = useState(false)
  const ordered = [...mesh.state.workers].sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  const worker = ordered.find(item => item.id === selected) ?? ordered[0]
  return <div className="rooms-layout">
    <aside className="session-rail">
      <div className="rail-head">
        <div className="rail-title"><Terminal size={14} /><h2>派单记录</h2><span className="rail-count">{ordered.length}</span></div>
        <button className="icon-btn" type="button" title="发起派单" aria-label="发起派单" onClick={() => setCreate(true)}><Plus size={17} /></button>
      </div>
      <ScrollList className="rail-list" label="派单列表">
        {ordered.map(item => {
          const host = hostOriginFor(mesh.state.hosts, item.hostId)
          const account = mesh.state.accounts.find(value => value.id === item.accountId)
          const [label, tone] = workerStatuses[item.status]
          return <button key={item.id} type="button" aria-pressed={worker?.id === item.id} className="session-item" onClick={() => setSelected(item.id)}>
            <span className="session-title"><strong title={item.spec}>{item.spec}</strong><Badge tone={tone} dot>{label}</Badge></span>
            <AccountDisplay account={{ ...account, provider: item.provider, model: item.model }} host={host} />
          </button>
        })}{!ordered.length && <p className="rail-empty">{mesh.loading ? '正在同步派单…' : '暂无派单记录。把任务派给指定主机上的账号，随时跟进结果。'}</p>}
      </ScrollList>
      <div className="rail-foot">
        <CdsButton tone="secondary" icon={<Plus size={14} />} onClick={() => setCreate(true)}>发起派单</CdsButton>
        <span className="rail-hint">支持流式输出与多轮追问</span>
      </div>
    </aside>

    {worker ? <WorkerThread key={worker.id} worker={worker} mesh={mesh} notify={notify} />
      : <section className="room-canvas"><Empty icon={<Terminal size={28} />} title="将任务派给指定账号" detail="选择目标主机和账号，随时查看执行结果并追加指令。" action={<CdsButton tone="primary" icon={<Plus size={15} />} onClick={() => setCreate(true)}>发起派单</CdsButton>} /></section>}
    {create && <DispatchDialog mesh={mesh} onClose={() => setCreate(false)} onStart={setSelected} notify={notify} />}
  </div>
}
