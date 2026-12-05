import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { AtSign, ChevronRight, CircleAlert, Download, FileText, FolderOpen, History, MessagesSquare, PanelRight, Paperclip, Pause, Play, Plus, Send, Settings2, ShieldCheck, Square, Trash2, Users, Zap } from 'lucide-react'
import type { AgentAccount, HostNode, ReasoningEffort, Room, RoomAttachment, RoomMemberOverride, RoomMessage } from '@agent-mesh/shared'
import { isImeComposing } from './design/motion'
import { CdsButton, ScrollList, StatusDot, ToggleSwitch } from './design/widgets'
import { authStatuses, clockTime, duration, formatAccountOption, groupAccountsByHost, hostOriginBadge, hostOriginFor, hostOriginGroup, idPath, readCwdHistory, rememberCwd, rolePresets, roomModes, roomStatuses, sandboxModes, storedCwd } from './model'
import { WorkspacePickerDialog } from './workspace-picker'
import type { Mesh } from './use-mesh'
import { AccountDisplay, AccountOptions, Badge, Confirm, Dialog, EffortSelect, Empty, Markdown, ModelSelect, ProviderMark, Transcript, TurnContent, useAction, type Notify } from './ui'

function roomAccountIssue(account: AgentAccount, host?: HostNode) {
  return host?.status !== 'online' ? '主机离线' : account.authStatus === 'not_logged_in' ? '未授权' : undefined
}

function deleteRoomDetail(room: Room) {
  return room.status === 'running'
    ? `「${room.name}」正在运行中，删除将立即中止当前讨论并清除全部记录，无法恢复。`
    : `删除「${room.name}」及其讨论记录后无法恢复。`
}

type MemberControls = {
  overrides?: Room['memberOverrides']
  onModelChange?: (id: string, model: string) => void
  onEffortChange?: (id: string, effort: ReasoningEffort | undefined) => void
}

function AccountChoices({ accounts, hosts, selected, onChange, openAccounts, overrides, onModelChange, onEffortChange }: MemberControls & {
  accounts: AgentAccount[]; hosts: HostNode[]; selected: string[]; onChange: (ids: string[]) => void; openAccounts: () => void
}) {
  const hasUnavailable = !accounts.length || accounts.some(account => roomAccountIssue(account, hosts.find(host => host.id === account.hostId)))
  return <div className="account-choices">{groupAccountsByHost(accounts, hosts).map(group => <div className="account-choice-group" key={group.id}>
    <div className="account-choice-group-head">{hostOriginGroup(group.host)}</div>
    {group.accounts.map(account => {
      const host = hosts.find(item => item.id === account.hostId)
      const checked = selected.includes(account.id)
      const override = overrides?.[account.id]
      const issue = roomAccountIssue(account, host)
      const [auth, tone] = authStatuses[account.authStatus]
      return <div className="account-choice-item" key={account.id} data-selected={checked || undefined}>
        <label className="account-choice" data-unavailable={!!issue && !checked} data-warning={!!issue && checked}>
          <input type="checkbox" checked={checked} disabled={!!issue && !checked}
            onChange={event => onChange(event.target.checked ? [...selected, account.id] : selected.filter(id => id !== account.id))} />
          <ProviderMark provider={account.provider} small />
          <span className="choice-name">
            <AccountDisplay account={{ ...account, model: override?.model?.trim() || account.model, reasoningEffort: override?.reasoningEffort ?? account.reasoningEffort }} host={host ?? hostOriginFor(hosts, account.hostId)} />
            {!!host?.tags?.length && <small>{host.tags.join(' · ')}</small>}
            {issue && checked && <span className="choice-warning"><CircleAlert size={12} />{issue}，可以取消勾选移除</span>}
          </span>
          <span className="choice-auth"><StatusDot kind={tone === 'green' ? 'ready' : tone === 'amber' ? 'error' : 'idle'} />{issue ?? auth}</span>
        </label>
        {checked && (onModelChange || onEffortChange) && <div className="account-choice-model">
          {onModelChange && <>
            <span className="choice-model-label">模型</span>
            <ModelSelect compact provider={account.provider} models={account.availableModels} value={override?.model ?? ''}
              onChange={model => onModelChange(account.id, model)}
              defaultLabel={`沿用账号默认（${account.model || 'CLI 默认'}）`}
              placeholder="选择或输入该成员模型" ariaLabel={`${account.name} 模型`} />
          </>}
          {onEffortChange && <label className="compact-effort-field">强度
            <EffortSelect compact value={override?.reasoningEffort} onChange={effort => onEffortChange(account.id, effort)}
              defaultLabel={`沿用账号默认（${account.reasoningEffort ?? 'high'}）`} ariaLabel={`${account.name} 推理强度`} />
          </label>}
        </div>}
      </div>
    })}
  </div>)}{!accounts.length && <p className="mute">还没有可用账号。</p>}
    {hasUnavailable && <CdsButton className="choice-link" size="xs" tone="ghost" onClick={openAccounts}>前往账号与授权</CdsButton>}
  </div>
}

type RoomFields = Pick<Room, 'name' | 'mode' | 'memberAccountIds' | 'moderatorAccountId' | 'maxTurns' | 'turnTimeoutSec'>
function RoomInputs({ value, onChange, accounts, hosts, openAccounts, overrides, onModelChange, onEffortChange }: MemberControls & {
  value: RoomFields; onChange: (update: Partial<RoomFields>) => void; accounts: AgentAccount[]; hosts: HostNode[]; openAccounts: () => void
}) {
  return <>
    <label className="field">房间名称<input maxLength={150} value={value.name} onChange={event => onChange({ name: event.target.value })} placeholder="例如：方案评审（留空自动命名）" /></label>
    <label className="field">讨论模式<select value={value.mode} onChange={event => onChange({ mode: event.target.value as Room['mode'] })}>
      {Object.entries(roomModes).map(([mode, label]) => <option value={mode} key={mode}>{label}</option>)}
    </select></label>
    <div className="form-grid"><label className="field">最大轮次<input required type="number" min={1} max={1000} value={value.maxTurns || ''} onChange={event => onChange({ maxTurns: Number(event.target.value) })} /></label>
      <label className="field">单轮超时（秒）<input required type="number" min={1} max={3600} value={value.turnTimeoutSec || ''} onChange={event => onChange({ turnTimeoutSec: Number(event.target.value) })} /></label></div>
    <fieldset><legend>参与成员 <span className="mute tnum">{value.memberAccountIds.length}</span></legend><AccountChoices accounts={accounts} hosts={hosts} selected={value.memberAccountIds} openAccounts={openAccounts} overrides={overrides} onModelChange={onModelChange} onEffortChange={onEffortChange}
      onChange={memberAccountIds => onChange({ memberAccountIds, moderatorAccountId: value.moderatorAccountId && memberAccountIds.includes(value.moderatorAccountId) ? value.moderatorAccountId : undefined })} /></fieldset>
    {value.mode === 'moderator' && <label className="field">主持人<select value={value.moderatorAccountId ?? ''} onChange={event => onChange({ moderatorAccountId: event.target.value || undefined })}>
      <option value="">默认首位成员</option>
      <AccountOptions accounts={accounts.filter(account => value.memberAccountIds.includes(account.id))} hosts={hosts}
        modelFor={account => overrides?.[account.id]?.model?.trim() || account.model} />
    </select></label>}
  </>
}

type RoomWorkspace = { workspaceDir: string; allowWrite: boolean; hostCwds: Record<string, string> }
type WorkspacePickerTarget = { kind: 'main' } | { kind: 'host'; hostId: string }

function workspaceCwd({ workspaceDir, hostCwds }: RoomWorkspace, hostId: string) {
  return hostCwds[hostId]?.trim() || workspaceDir.trim() || undefined
}

function roomMemberHostIds(accounts: AgentAccount[], memberAccountIds: string[]) {
  return [...new Set(memberAccountIds.flatMap(id => {
    const member = accounts.find(account => account.id === id)
    return member ? [member.hostId] : []
  }))]
}

function RoomWorkspacePicker({ mesh, workspace, memberAccountIds, target, notify, close, pick }: {
  mesh: Mesh; workspace: RoomWorkspace; memberAccountIds: string[]; target: WorkspacePickerTarget; notify: Notify
  close: () => void
  pick: (path: string) => void
}) {
  const { hosts, accounts } = mesh.state
  const memberHostIds = roomMemberHostIds(accounts, memberAccountIds)
  const initialHostId = hosts.some(host => host.id === 'local' && host.status === 'online') ? 'local' : memberHostIds[0] ?? 'local'
  return <WorkspacePickerDialog mesh={mesh} hosts={hosts}
    allowedHostIds={target.kind === 'host' ? [target.hostId] : [...new Set(['local', ...memberHostIds])]}
    initialHostId={target.kind === 'host' ? target.hostId : initialHostId}
    initialPath={target.kind === 'host' ? workspace.hostCwds[target.hostId] ?? '' : workspace.workspaceDir}
    notify={notify} close={close} pick={pick} />
}

function RoomWorkspaceSection({ hosts, accounts, memberAccountIds, workspaceDir, allowWrite, hostCwds, recent, onOpenPicker, onSelectMainPath, onWorkspaceDirChange, onAllowWriteChange, onHostCwdChange }: RoomWorkspace & {
  hosts: HostNode[]; accounts: AgentAccount[]; memberAccountIds: string[]; recent: string[]
  onOpenPicker: (target: WorkspacePickerTarget) => void
  onSelectMainPath: (path: string) => void
  onWorkspaceDirChange: (path: string) => void
  onAllowWriteChange: (checked: boolean) => void
  onHostCwdChange: (hostId: string, path: string) => void
}) {
  const inputId = useId()
  const memberHostIds = roomMemberHostIds(accounts, memberAccountIds)
  const remoteHosts = hosts.filter(host => host.id !== 'local' && !host.isLocal && memberHostIds.includes(host.id))
  const showHostMap = remoteHosts.length > 0 && (memberHostIds.length > 1 || Boolean(workspaceDir.trim()) || remoteHosts.some(host => Boolean(hostCwds[host.id])))
  const localIp = hosts.find(host => host.id === 'local' || host.isLocal)?.primaryIp || '本机IP'

  return <div className="room-workspace-box">
    <div className="field">
      <div className="pipeline-cwd-label"><label htmlFor={inputId}>统一工作目录</label>
        <CdsButton type="button" size="xs" tone="ghost" icon={<FolderOpen size={13} />} onClick={() => onOpenPicker({ kind: 'main' })}>浏览磁盘 / 新建目录</CdsButton>
      </div>
      <input id={inputId} value={workspaceDir} onChange={event => onWorkspaceDirChange(event.target.value)} placeholder="目标主机可访问的工作目录" />
    </div>
    {recent.length > 0 && <div className="pipeline-cwd-history" aria-label="最近目录">
      <span className="mute"><History size={12} />最近目录</span>
      {recent.map(path => <button key={path} type="button" className="pipeline-cwd-chip" title={path} onClick={() => onSelectMainPath(path)}><span>{path}</span></button>)}
    </div>}
    <ToggleSwitch label="放开工作区自由读写与命令权限（免确认）" checked={allowWrite} onChange={onAllowWriteChange} />
    {allowWrite && <small className="mute">已选成员使用工作区可写模式（workspace-write），可在各自的工作目录内直接读写代码和运行命令，无需逐次确认。可在成员设置中单独调整。</small>}
    {showHostMap && <fieldset className="room-host-map">
      <legend>跨主机目录映射（可选）</legend>
      {workspaceDir.trim() && remoteHosts.some(host => !hostCwds[host.id]?.trim()) && <small className="mute">
        若远程主机上不存在该统一路径，请点右侧「浏览」选择该机目录，或填写本机共享路径（例如 {`\\\\${localIp}\\共享名`}）。
      </small>}
      {remoteHosts.map(host => <div className="room-host-map-row" key={host.id}>
        <label className="field"><span>{hostOriginBadge(host, true)}</span>
          <input value={hostCwds[host.id] ?? ''} onChange={event => onHostCwdChange(host.id, event.target.value)} placeholder="留空沿用统一路径，或填该机访问路径（如 \\本机IP\共享目录）" />
        </label>
        <CdsButton type="button" size="xs" tone="ghost" icon={<FolderOpen size={13} />} aria-label={`浏览 ${hostOriginBadge(host, true)} 的目录`} disabled={host.status !== 'online'} onClick={() => onOpenPicker({ kind: 'host', hostId: host.id })}>浏览</CdsButton>
      </div>)}
    </fieldset>}
  </div>
}

function RoomDialog({ mesh, onClose, onCreate, openAccounts, notify }: { mesh: Mesh; onClose: () => void; onCreate: (id: string) => void; openAccounts: () => void; notify: Notify }) {
  const [form, setForm] = useState<RoomFields>({ name: '', mode: 'round_robin', memberAccountIds: [], maxTurns: 12, turnTimeoutSec: 180 })
  const [overrides, setOverrides] = useState<Record<string, Partial<RoomMemberOverride>>>({})
  const [workspace, setWorkspace] = useState<RoomWorkspace>(() => {
    const workspaceDir = storedCwd()
    return { workspaceDir, allowWrite: Boolean(workspaceDir), hostCwds: {} }
  })
  const [pickerTarget, setPickerTarget] = useState<WorkspacePickerTarget>()
  const [recent, setRecent] = useState(readCwdHistory)
  const { busy, run } = useAction(notify)
  const setOverride = (id: string, update: Partial<RoomMemberOverride>) => setOverrides(current => ({ ...current, [id]: { ...current[id], ...update } }))
  const rememberPath = (path: string) => {
    rememberCwd(path)
    setRecent(readCwdHistory())
  }
  const selectMainPath = (path: string) => {
    setWorkspace(current => ({ ...current, workspaceDir: path, allowWrite: true }))
    rememberPath(path)
  }
  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (!form.memberAccountIds.length) { notify('请选择至少一名讨论室成员。', 'error'); return }
    const memberOverrides: Room['memberOverrides'] = {}
    for (const id of form.memberAccountIds) {
      const account = mesh.state.accounts.find(item => item.id === id)
      if (!account || roomAccountIssue(account, mesh.state.hosts.find(host => host.id === account.hostId))) {
        notify('请移除离线或未授权的成员后再创建。', 'error')
        return
      }
      const memberCwd = workspaceCwd(workspace, account.hostId)
      if (workspace.allowWrite && !(memberCwd || account.cwd?.trim())) {
        notify('放开工作区读写权限时，请先选择或填写工作目录。', 'error')
        return
      }
      const config: Partial<RoomMemberOverride> = {
        model: overrides[id]?.model?.trim() || undefined,
        reasoningEffort: overrides[id]?.reasoningEffort,
        cwd: memberCwd,
        sandboxMode: workspace.allowWrite ? 'workspace-write' : 'read-only',
      }
      if (Object.values(config).some(Boolean)) memberOverrides[id] = config
    }
    void run(async () => {
      const room = await mesh.api<Room>('/api/rooms', { method: 'POST', body: {
        ...form, name: form.name.trim() || `讨论室 · ${clockTime(new Date().toISOString())}`, memberOverrides,
        moderatorAccountId: form.mode === 'moderator' ? form.moderatorAccountId : undefined,
      } })
      if (workspace.workspaceDir.trim()) rememberCwd(workspace.workspaceDir.trim())
      mesh.putRoom(room)
      onCreate(room.id)
      onClose()
      notify('讨论室已创建。', 'success')
    })
  }
  return <>
    <Dialog title="新建讨论室" detail="勾选主机上的账号并直接为成员挑选模型，让成员按指定方式讨论。" onClose={onClose} wide>
      <form className="form-stack" onSubmit={submit}>
        <RoomInputs value={form} onChange={update => setForm(current => ({ ...current, ...update }))} accounts={mesh.state.accounts} hosts={mesh.state.hosts}
          openAccounts={() => { onClose(); openAccounts() }} overrides={overrides}
          onModelChange={(id, model) => setOverride(id, { model: model.trim() || undefined })}
          onEffortChange={(id, reasoningEffort) => setOverride(id, { reasoningEffort })} />
        <RoomWorkspaceSection {...workspace} hosts={mesh.state.hosts} accounts={mesh.state.accounts} memberAccountIds={form.memberAccountIds}
          recent={recent} onOpenPicker={setPickerTarget} onSelectMainPath={selectMainPath}
          onWorkspaceDirChange={path => setWorkspace(current => ({
            ...current, workspaceDir: path,
            allowWrite: current.allowWrite || (!current.workspaceDir.trim() && Boolean(path.trim())),
          }))}
          onAllowWriteChange={allowWrite => setWorkspace(current => ({ ...current, allowWrite }))}
          onHostCwdChange={(hostId, path) => setWorkspace(current => ({ ...current, hostCwds: { ...current.hostCwds, [hostId]: path } }))} />
        <div className="form-footer"><CdsButton tone="ghost" onClick={onClose}>取消</CdsButton><CdsButton tone="primary" type="submit" icon={<Plus size={15} />} disabled={busy || !mesh.state.accounts.length}>创建讨论室</CdsButton></div>
      </form>
    </Dialog>
    {pickerTarget && <RoomWorkspacePicker mesh={mesh} workspace={workspace} memberAccountIds={form.memberAccountIds}
      target={pickerTarget} notify={notify} close={() => setPickerTarget(undefined)} pick={path => {
        if (pickerTarget.kind === 'host') {
          const { hostId } = pickerTarget
          setWorkspace(current => ({ ...current, hostCwds: { ...current.hostCwds, [hostId]: path } }))
          rememberPath(path)
        } else {
          selectMainPath(path)
        }
        setPickerTarget(undefined)
      }} />}
  </>
}

function RoomSettings({ room, mesh, notify, onClose, openAccounts }: { room: Room; mesh: Mesh; notify: Notify; onClose: () => void; openAccounts: () => void }) {
  const [value, setValue] = useState<RoomFields>(() => ({ name: room.name, mode: room.mode, memberAccountIds: room.memberAccountIds, moderatorAccountId: room.moderatorAccountId, maxTurns: room.maxTurns, turnTimeoutSec: room.turnTimeoutSec }))
  const [overrides, setOverrides] = useState(room.memberOverrides)
  const [workspace, setWorkspace] = useState<RoomWorkspace>(() => {
    const localHostIds = new Set(['local', ...mesh.state.hosts.filter(host => host.isLocal).map(host => host.id)])
    const memberPaths = room.memberAccountIds.flatMap(id => {
      const cwd = room.memberOverrides[id]?.cwd?.trim()
      const hostId = mesh.state.accounts.find(account => account.id === id)?.hostId
      return cwd ? [{ cwd, hostId }] : []
    })
    const workspaceDir = memberPaths.find(({ hostId }) => hostId && localHostIds.has(hostId))?.cwd ?? memberPaths[0]?.cwd ?? ''
    const hostCwds: RoomWorkspace['hostCwds'] = {}
    for (const { cwd, hostId } of memberPaths) {
      if (hostId && !localHostIds.has(hostId) && cwd !== workspaceDir) hostCwds[hostId] ??= cwd
    }
    const allowWrite = room.memberAccountIds.some(id => room.memberOverrides[id]?.sandboxMode === 'workspace-write')
    return { workspaceDir, allowWrite, hostCwds }
  })
  const [pickerTarget, setPickerTarget] = useState<WorkspacePickerTarget>()
  const [recent, setRecent] = useState(readCwdHistory)
  const { busy, run } = useAction(notify)
  const setOverride = (id: string, update: Partial<RoomMemberOverride>) => setOverrides(current => ({ ...current, [id]: { ...current[id], ...update } }))
  const locked = room.status !== 'idle'
  const updateWorkspace = (next: RoomWorkspace, field: 'cwd' | 'sandboxMode' | 'cwdAndSandboxMode', targetHostId?: string) => {
    setWorkspace(next)
    setOverrides(current => {
      const updated = { ...current }
      for (const id of value.memberAccountIds) {
        const account = mesh.state.accounts.find(item => item.id === id)
        if (!account || (targetHostId !== undefined && targetHostId !== account.hostId)) continue
        const config: Partial<RoomMemberOverride> = {}
        if (field !== 'sandboxMode') config.cwd = workspaceCwd(next, account.hostId)
        if (field !== 'cwd') config.sandboxMode = next.allowWrite ? 'workspace-write' : 'read-only'
        updated[id] = { ...updated[id], ...config }
      }
      return updated
    })
  }
  const rememberPath = (path: string) => {
    rememberCwd(path)
    setRecent(readCwdHistory())
  }
  const selectMainPath = (path: string) => {
    updateWorkspace({ ...workspace, workspaceDir: path, allowWrite: true }, workspace.allowWrite ? 'cwd' : 'cwdAndSandboxMode')
    rememberPath(path)
  }
  const updateRoomInputs = (update: Partial<RoomFields>) => {
    const added = update.memberAccountIds?.filter(id => !value.memberAccountIds.includes(id))
    if (added?.length) {
      setOverrides(current => {
        const updated = { ...current }
        for (const id of added) {
          const account = mesh.state.accounts.find(item => item.id === id)
          if (!account) continue
          const cwd = workspaceCwd(workspace, account.hostId)
          if (!workspace.allowWrite && !cwd) continue
          updated[id] = { ...updated[id], cwd, sandboxMode: workspace.allowWrite ? 'workspace-write' : 'read-only' }
        }
        return updated
      })
    }
    setValue(current => ({ ...current, ...update }))
  }
  const save = (event: FormEvent) => {
    event.preventDefault()
    if (locked) return
    if (!value.memberAccountIds.length) { notify('请选择至少一名讨论室成员。', 'error'); return }
    const memberOverrides: Room['memberOverrides'] = {}
    for (const id of value.memberAccountIds) {
      const override = overrides[id]
      const account = mesh.state.accounts.find(item => item.id === id)
      if (!room.memberAccountIds.includes(id) && (!account || roomAccountIssue(account, mesh.state.hosts.find(host => host.id === account.hostId)))) {
        notify('请移除新选中的离线或未授权成员。', 'error')
        return
      }
      if (!account) continue
      const config = { rolePrompt: override?.rolePrompt?.trim() || undefined, model: override?.model?.trim() || undefined, reasoningEffort: override?.reasoningEffort, cwd: override?.cwd?.trim() || undefined, sandboxMode: override?.sandboxMode }
      if ((config.sandboxMode ?? account.sandboxMode) === 'workspace-write' && !(config.cwd || account.cwd?.trim())) { notify(`请填写 ${account.name} 在目标主机上的工作目录。`, 'error'); return }
      if (Object.values(config).some(Boolean)) memberOverrides[id] = config
    }
    void run(async () => {
      mesh.putRoom(await mesh.api<Room>(`/api/rooms/${idPath(room.id)}`, { method: 'PATCH', body: { ...value, moderatorAccountId: value.mode === 'moderator' ? value.moderatorAccountId ?? value.memberAccountIds[0] : undefined, memberOverrides } }))
      if (workspace.workspaceDir.trim()) rememberCwd(workspace.workspaceDir.trim())
      notify('房间设置已保存。', 'success')
      onClose()
    })
  }
  return <>
    <div className="drawer-scrim" onClick={onClose} aria-hidden="true" />
    <aside className="member-drawer" aria-label="房间成员与角色设置">
      <header className="drawer-head"><Settings2 size={15} /><h2>房间成员与角色</h2><button className="icon-btn" onClick={onClose} type="button" aria-label="关闭房间设置" title="关闭"><PanelRight size={16} /></button></header>
      <form className="drawer-form" onSubmit={save}>
        <div className="drawer-body">
          {locked && <p className="notice">讨论结束后可以编辑房间配置。</p>}
          <fieldset className="bare-fieldset" disabled={locked || busy}>
            <RoomInputs value={value} onChange={updateRoomInputs} accounts={mesh.state.accounts} hosts={mesh.state.hosts}
              openAccounts={openAccounts} overrides={overrides} onModelChange={(id, model) => setOverride(id, { model: model.trim() || undefined })}
              onEffortChange={(id, reasoningEffort) => setOverride(id, { reasoningEffort })} />
            <RoomWorkspaceSection {...workspace} hosts={mesh.state.hosts} accounts={mesh.state.accounts} memberAccountIds={value.memberAccountIds}
              recent={recent} onOpenPicker={setPickerTarget} onSelectMainPath={selectMainPath}
              onWorkspaceDirChange={workspaceDir => updateWorkspace({ ...workspace, workspaceDir }, 'cwd')}
              onAllowWriteChange={allowWrite => updateWorkspace({ ...workspace, allowWrite }, 'sandboxMode')}
              onHostCwdChange={(hostId, path) => updateWorkspace({ ...workspace, hostCwds: { ...workspace.hostCwds, [hostId]: path } }, 'cwd', hostId)} />
            <div className="drawer-section">
              <h3>成员人设与权限</h3>
              {value.memberAccountIds.map(id => {
                const member = mesh.state.accounts.find(account => account.id === id)
                if (!member) return null
                const config = overrides[id] ?? {}
                return <details className="member-config" key={id}>
                  <summary><ProviderMark provider={member.provider} small />
                    <AccountDisplay account={{ ...member, model: config.model?.trim() || member.model, reasoningEffort: config.reasoningEffort ?? member.reasoningEffort }} host={hostOriginFor(mesh.state.hosts, member.hostId)} />
                    <ChevronRight size={13} />
                  </summary>
                  <div className="form-stack compact-form">
                    <label className="field">人设预设<select value="" onChange={event => {
                      const role = event.target.value as keyof typeof rolePresets
                      if (role) setOverride(id, { rolePrompt: rolePresets[role] })
                    }}><option value="">应用中文预设…</option>{Object.keys(rolePresets).map(role => <option key={role}>{role}</option>)}</select></label>
                    <label className="field">角色提示词<textarea rows={3} maxLength={8192} value={config.rolePrompt ?? ''} onChange={event => setOverride(id, { rolePrompt: event.target.value })} placeholder={member.rolePrompt || '沿用账号默认人设'} /></label>
                    <label className="field">覆盖模型<ModelSelect provider={member.provider} models={member.availableModels} value={config.model ?? ''}
                      onChange={model => setOverride(id, { model: model.trim() || undefined })}
                      defaultLabel={`沿用账号默认（${member.model || 'CLI 默认'}）`} ariaLabel="覆盖模型" /></label>
                    <label className="field">覆盖推理强度<EffortSelect value={config.reasoningEffort}
                      onChange={reasoningEffort => setOverride(id, { reasoningEffort })}
                      defaultLabel={`沿用账号默认（${member.reasoningEffort ?? 'high'}）`} /></label>
                    <label className="field">沙箱模式<select value={config.sandboxMode ?? ''} onChange={event => setOverride(id, { sandboxMode: (event.target.value || undefined) as RoomMemberOverride['sandboxMode'] })}>
                      <option value="">沿用账号 · {sandboxModes[member.sandboxMode]}</option><option value="read-only">只读</option><option value="workspace-write">工作区可写</option>
                    </select></label>
                    <label className="field">工作目录<input value={config.cwd ?? ''} onChange={event => setOverride(id, { cwd: event.target.value })} placeholder={member.cwd || '目标主机上的目录'} required={(config.sandboxMode ?? member.sandboxMode) === 'workspace-write' && !member.cwd} />
                      {(config.sandboxMode ?? member.sandboxMode) === 'workspace-write' && <small>仅填写目标主机上的工作区路径。</small>}
                    </label>
                  </div>
                </details>
              })}
            </div>
          </fieldset>
        </div>
        <div className="drawer-foot"><CdsButton tone="ghost" onClick={onClose}>取消</CdsButton><CdsButton tone="primary" type="submit" disabled={locked || busy}>保存配置</CdsButton></div>
      </form>
    </aside>
    {pickerTarget && !locked && !busy && <RoomWorkspacePicker mesh={mesh} workspace={workspace} memberAccountIds={value.memberAccountIds}
      target={pickerTarget} notify={notify} close={() => setPickerTarget(undefined)} pick={path => {
        if (pickerTarget.kind === 'host') {
          const { hostId } = pickerTarget
          updateWorkspace({ ...workspace, hostCwds: { ...workspace.hostCwds, [hostId]: path } }, 'cwd', hostId)
          rememberPath(path)
        } else {
          selectMainPath(path)
        }
        setPickerTarget(undefined)
      }} />}
  </>
}

function AttachmentDialog({ room, mesh, onClose, notify }: { room: Room; mesh: Mesh; onClose: () => void; notify: Notify }) {
  const [name, setName] = useState('')
  const [content, setContent] = useState('')
  const { busy, run } = useAction(notify)
  return <Dialog title="添加房间附件" detail="选择 UTF-8 文本或代码文件，也可以直接粘贴文本。" onClose={onClose}>
    <form className="form-stack" onSubmit={event => {
      event.preventDefault()
      void run(async () => {
        if (content.length > 256_000 || content.includes('\0')) throw new Error('请上传不超过 256,000 字符的文本。')
        mesh.putAttachment(room.id, await mesh.api<RoomAttachment>(`/api/rooms/${idPath(room.id)}/attachments`, { method: 'POST', body: { name: name.trim(), content } }))
        onClose()
        notify('附件已加入讨论室。', 'success')
      })
    }}>
      <label className="field">选择文件<input type="file" onChange={event => {
        const file = event.target.files?.[0]
        if (!file) return
        void run(async () => {
          if (file.size > 1_000_000) throw new Error('文件超过 1 MB，请上传较小的文本文件。')
          const text = await file.text()
          if (text.includes('\0') || text.includes('\uFFFD') || text.length > 256_000) throw new Error('请选择不超过 256,000 字符的 UTF-8 文本文件。')
          setName(file.name.slice(0, 250)); setContent(text)
        })
      }} /></label>
      <label className="field">附件名称<input required value={name} maxLength={250} onChange={event => setName(event.target.value)} placeholder="例如：接口说明.md" /></label>
      <label className="field">附件内容<textarea required value={content} maxLength={256000} rows={8} onChange={event => setContent(event.target.value)} placeholder="粘贴文本或代码…" /></label>
      <div className="form-footer"><CdsButton tone="ghost" onClick={onClose}>取消</CdsButton><CdsButton tone="primary" type="submit" icon={<Paperclip size={14} />} disabled={busy || !content.trim() || !name.trim()}>添加附件</CdsButton></div>
    </form>
  </Dialog>
}

function Message({ message, hosts, accounts, notify }: { message: RoomMessage; hosts: HostNode[]; accounts: AgentAccount[]; notify: Notify }) {
  if (message.senderType === 'system') {
    const content = message.senderName === 'Discussion started' ? '讨论已开始' : message.content.includes('ended by consensus') ? '成员已达成共识，讨论结束' : message.content.includes('maximum number') ? '已达到最大轮次，讨论结束' : message.content.includes('aborted by operator') ? '讨论已由操作者中止' : message.content.replace(/^Discussion stopped:/u, '讨论已停止。')
    return <div className="msg-system">{content}</div>
  }
  if (message.senderType === 'human') {
    return <div className="msg-human">
      <div className="human-stack">
        <div className="human-bubble"><Markdown source={message.content} notify={notify} /></div>
        <div className="human-meta"><span>{message.senderName}</span><time dateTime={message.createdAt}>{clockTime(message.createdAt)}</time></div>
      </div>
    </div>
  }
  const account = message.accountId ? accounts.find(item => item.id === message.accountId) : undefined
  const hostId = message.hostId ?? account?.hostId
  const hostNode = hosts.find(item => item.id === hostId)
  const host = hostOriginFor(hosts, hostId, { name: message.hostName, primaryIp: message.hostIp })
  const provider = message.provider ?? account?.provider
  return <article className="msg-agent">
    {provider ? <ProviderMark provider={provider} /> : <span className="human-mark">AI</span>}
    <div className="agent-body">
      <header className="agent-head">
        <AccountDisplay account={{ name: message.senderName, provider, model: message.model, accountLabel: message.accountLabel }} host={host} />
        {hostNode?.tags?.map(tag => <span className="identity-tag" key={tag}>{tag}</span>)}
        {message.durationMs !== undefined && <span className="agent-meta tnum">{duration(message.durationMs)}</span>}
        <time className="agent-meta tnum" dateTime={message.createdAt}>{clockTime(message.createdAt)}</time>
        {message.status === 'streaming' && <span className="timeline-quiet-dots" aria-label="正在生成"><span /><span /><span /></span>}
        {message.status === 'error' && <Badge tone="red" dot>失败</Badge>}
        {message.status === 'aborted' && <Badge tone="amber" dot>已中止</Badge>}
      </header>
      <div className="agent-content"><TurnContent content={message.content} status={message.status} error={message.error} events={message.events} notify={notify} /></div>
    </div>
  </article>
}

function RoomThread({ room, mesh, notify, openSettings, showSettings, onDeleted }: { room: Room; mesh: Mesh; notify: Notify; openSettings: () => void; showSettings: boolean; onDeleted: () => void }) {
  const [draft, setDraft] = useState('')
  const [attachment, setAttachment] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const composing = useRef(false)
  const input = useRef<HTMLTextAreaElement>(null)
  const submit = useAction(notify)
  const control = useAction(notify)
  const path = `/api/rooms/${idPath(room.id)}`
  const members = room.memberAccountIds.flatMap(id => mesh.state.accounts.find(account => account.id === id) ?? [])
  const messages = mesh.state.messages[room.id]
  const [status, tone] = roomStatuses[room.status]
  const stage = (action: 'pause' | 'resume' | 'abort') => void control.run(async () => {
    mesh.putRoom(await mesh.api<Room>(`${path}/${action}`, { method: 'POST' }))
    notify({ pause: '讨论已暂停。', resume: '讨论已继续。', abort: '讨论已中止。' }[action], 'success')
  })
  const post = (interrupt = false) => {
    const content = draft.trim()
    if (!content) return
    void submit.run(async () => {
      if (room.status === 'idle') mesh.putRoom(await mesh.api<Room>(`${path}/start`, { method: 'POST', body: { topic: content } }))
      else mesh.putMessage(await mesh.api<RoomMessage>(`${path}/interject`, { method: 'POST', body: { content, interrupt } }))
      setDraft(current => current.trim() === content ? '' : current)
    })
  }
  const mention = (name: string) => {
    const area = input.current
    const from = area?.selectionStart ?? draft.length
    const to = area?.selectionEnd ?? draft.length
    const insertion = `${from && !/\s/u.test(draft[from - 1] ?? '') ? ' ' : ''}@${name} `
    setDraft(`${draft.slice(0, from)}${insertion}${draft.slice(to)}`.slice(0, 64000))
    requestAnimationFrame(() => { area?.focus(); area?.setSelectionRange(from + insertion.length, from + insertion.length) })
  }
  const download = () => void control.run(async () => {
    const markdown = await mesh.api<string>(`${path}/export`, { text: true })
    const url = URL.createObjectURL(new Blob([markdown], { type: 'text/markdown;charset=utf-8' }))
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = `${room.name.replace(/[<>:"/\\|?*\u0000-\u001f]/gu, '_') || '讨论纪要'}.md`
    document.body.append(anchor)
    anchor.click()
    anchor.remove()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  })

  const workspacePaths = [...new Set(members.flatMap(member => {
    const path = room.memberOverrides[member.id]?.cwd?.trim() || member.cwd?.trim()
    return path ? [path] : []
  }))]
  const hasWritableWorkspace = members.some(member => (room.memberOverrides[member.id]?.sandboxMode ?? member.sandboxMode) === 'workspace-write')

  return <section className="room-canvas">
    <header className="room-head">
      <div className="room-head-main">
        <div className="room-title-row">
          <h1>{room.name}</h1>
          <Badge dot tone={tone}>{status}</Badge>
          {room.mode === 'moderator' && <Badge tone="clay">主持总结</Badge>}
        </div>
        <div className="room-meta">
          <span>{roomModes[room.mode]}</span>
          <span className="sep">·</span>
          <span>第 <b>{room.currentTurn}/{room.maxTurns}</b> 轮</span>
          <span className="sep">·</span>
          <span>单轮 {room.turnTimeoutSec} 秒</span>
          <span className="sep">·</span>
          <span>{members.length} 位成员</span>
        </div>
        {(workspacePaths.length > 0 || hasWritableWorkspace) && <button type="button" className="room-workspace-pill" onClick={openSettings} title={workspacePaths.join('\n') || '查看工作区设置'}>
          <FolderOpen size={14} />
          <span className="room-workspace-path">{workspacePaths.join(' · ') || '工作区'}</span>
          {hasWritableWorkspace && <Badge tone="green"><ShieldCheck size={12} />工作区可写 · 免确认</Badge>}
        </button>}
        {members.length > 0 && <div className="member-strip" aria-label="讨论室成员">
          {members.map(member => {
            const memberHost = mesh.state.hosts.find(host => host.id === member.hostId)
            const host = memberHost ?? hostOriginFor(mesh.state.hosts, member.hostId)
            const effective = { ...member, model: room.memberOverrides[member.id]?.model || member.model }
            return <span className="member-pill" key={member.id} title={formatAccountOption(effective, host)}>
              <ProviderMark provider={member.provider} small />
              <AccountDisplay account={effective} host={host} />
              {memberHost?.tags?.map(tag => <span className="identity-tag compact" key={tag}>{tag}</span>)}
              {room.moderatorAccountId === member.id && <Badge tone="clay">主持</Badge>}
            </span>
          })}
        </div>}
      </div>
      <div className="room-actions">
        <button type="button" className="icon-btn" data-active={showSettings} onClick={openSettings} aria-label={showSettings ? '收起房间设置' : '展开房间设置'} title="房间成员与角色"><Users size={16} /></button>
        <CdsButton size="sm" tone="ghost" icon={<Download size={13} />} onClick={download} disabled={control.busy}>导出纪要</CdsButton>
        <button className="icon-btn danger" type="button" aria-label="删除讨论室" title="删除讨论室" onClick={() => setDeleting(true)}><Trash2 size={15} /></button>
      </div>
    </header>

    <Transcript label="讨论消息" revision={messages}>
      {messages?.length ? <div className="message-list">{[...messages].sort((a, b) => a.seq - b.seq).map(message => <Message key={message.id} message={message} hosts={mesh.state.hosts} accounts={mesh.state.accounts} notify={notify} />)}</div>
        : <Empty icon={<MessagesSquare size={26} />} title="讨论从议题开始" detail="在下方输入需要成员讨论的问题，或先添加背景材料附件。" />}
    </Transcript>

    <div className="composer-dock">
      <div className="composer-inner">
        <form className="composer" onSubmit={event => { event.preventDefault(); post() }}>
          <div className="composer-attachments">
            {room.attachments.map(file => <button key={file.id} className="attach-chip" type="button" title={`${file.name} · 查看或添加附件`} onClick={() => setAttachment(true)}>
              <FileText size={11} /><span>{file.name}</span><small>{file.content.length.toLocaleString('zh-CN')}</small>
            </button>)}
            <button className="attach-chip add" type="button" onClick={() => setAttachment(true)}><Paperclip size={11} /><span>添加附件</span></button>
          </div>
          <textarea ref={input} value={draft} maxLength={64000} rows={1} aria-label={room.status === 'idle' ? '讨论议题' : '插话内容'}
            placeholder={room.status === 'idle' ? '输入议题，例如：比较两个实现方案并给出验收建议' : '输入观点、补充信息或新的问题…'}
            onChange={event => setDraft(event.target.value)}
            onCompositionStart={() => { composing.current = true }}
            onCompositionEnd={() => { composing.current = false }}
            onKeyDown={event => {
              if (composing.current || isImeComposing(event)) return
              if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); post() }
            }} />
          <div className="composer-bar">
            <div className="composer-tools">
              <button className="composer-tool" type="button" title="添加附件" aria-label="添加附件" onClick={() => setAttachment(true)}><Paperclip size={15} /></button>
              {room.status !== 'idle' && <>
                <span className="sep" aria-hidden="true" />
                {room.status === 'running' && <button className="composer-tool warn" type="button" title="暂停讨论" aria-label="暂停讨论" disabled={control.busy} onClick={() => stage('pause')}><Pause size={14} /></button>}
                {room.status === 'paused' && <button className="composer-tool" type="button" title="继续讨论" aria-label="继续讨论" disabled={control.busy} onClick={() => stage('resume')}><Play size={14} /></button>}
                <button className="composer-tool danger" type="button" title="立即中止讨论" aria-label="立即中止讨论" disabled={control.busy} onClick={() => stage('abort')}><Square size={11} /></button>
              </>}
              <span className="sep" aria-hidden="true" />
              <AtSign size={12} className="mute" aria-hidden="true" />
              <div className="mention-scroll">{members.map(member => {
                const host = hostOriginFor(mesh.state.hosts, member.hostId)
                const label = formatAccountOption({ ...member, model: room.memberOverrides[member.id]?.model || member.model }, host)
                return <button key={member.id} type="button" className="mention-chip" onClick={() => mention(member.name)} title={label}>{member.name}</button>
              })}</div>
            </div>
            <span className="composer-hint">Enter 发送 · Shift+Enter 换行</span>
            {room.status !== 'idle' && <button className="interject-btn" type="button" disabled={!draft.trim() || submit.busy} onClick={() => post(true)} title="中止当前发言并立即插入本条消息"><Zap size={12} />打断插话</button>}
            <button className="composer-send" type="submit" disabled={!draft.trim() || submit.busy} aria-label={room.status === 'idle' ? '发起讨论' : '发送插话'} title={room.status === 'idle' ? '发起讨论' : '发送插话'}>
              <Send size={14} /><span>{room.status === 'idle' ? '发起讨论' : '发送插话'}</span>
            </button>
          </div>
        </form>
      </div>
    </div>

    {attachment && <AttachmentDialog room={room} mesh={mesh} notify={notify} onClose={() => setAttachment(false)} />}
    {deleting && <Confirm title="删除讨论室" detail={deleteRoomDetail(room)} label="删除讨论室" onClose={() => setDeleting(false)} notify={notify} action={async () => {
      await mesh.api(path, { method: 'DELETE' }); mesh.dropRoom(room.id); onDeleted(); notify('讨论室已删除。', 'success')
    }} />}
  </section>
}

export function Rooms({ mesh, roomId, select, openAccounts, notify }: { mesh: Mesh; roomId?: string; select: (id?: string) => void; openAccounts: () => void; notify: Notify }) {
  const [create, setCreate] = useState(false)
  const [settings, setSettings] = useState(false)
  const [deleting, setDeleting] = useState<Room>()
  const room = mesh.state.rooms.find(item => item.id === roomId)
  const { loadRoom } = mesh
  useEffect(() => {
    if (!roomId) return
    const abort = new AbortController()
    void loadRoom(roomId, abort.signal)
    return () => abort.abort()
  }, [roomId, loadRoom])
  useEffect(() => { setSettings(false) }, [roomId])
  return <div className="rooms-layout">
    <aside className="session-rail">
      <div className="rail-head">
        <div className="rail-title"><MessagesSquare size={14} /><h2>讨论室</h2><span className="rail-count">{mesh.state.rooms.length}</span></div>
        <button className="icon-btn" type="button" title="新建讨论室" aria-label="新建讨论室" onClick={() => setCreate(true)}><Plus size={17} /></button>
      </div>
      <ScrollList className="rail-list" label="会话列表">
        {mesh.state.rooms.map(item => {
          const [label, tone] = roomStatuses[item.status]
          return <div className="session-row" key={item.id} data-active={item.id === roomId || undefined}>
            <button className="session-item" onClick={() => select(item.id)} type="button" aria-pressed={item.id === roomId}>
              <span className="session-title"><strong>{item.name}</strong><Badge tone={tone} dot>{label}</Badge></span>
              <span className="session-meta">
                <span><Users size={10} />{item.memberAccountIds.length} 成员</span>
                <span>{roomModes[item.mode]}</span>
                <span>{item.currentTurn}/{item.maxTurns} 轮</span>
              </span>
            </button>
            <button className="session-delete" type="button" aria-label={`删除讨论室「${item.name}」`} title="删除讨论室" onClick={() => setDeleting(item)}><Trash2 size={13} /></button>
          </div>
        })}{!mesh.state.rooms.length && <p className="rail-empty">{mesh.loading ? '正在同步房间…' : '暂无讨论室。新建一个房间，把不同主机上的成员聚到同一议题。'}</p>}
      </ScrollList>
      <div className="rail-foot">
        <CdsButton tone="secondary" icon={<Plus size={14} />} onClick={() => setCreate(true)}>新建讨论室</CdsButton>
        <span className="rail-hint">支持附件、@点名、插话与打断</span>
      </div>
    </aside>

    {room ? <RoomThread key={room.id} room={room} mesh={mesh} notify={notify} showSettings={settings} openSettings={() => setSettings(current => !current)} onDeleted={() => select(undefined)} />
      : <section className="room-canvas"><Empty icon={<MessagesSquare size={30} />} title={mesh.loading ? '正在同步讨论室' : '开始一场协同讨论'} detail="选择来自不同主机和厂商的账号，围绕同一议题交流、评审与总结。" action={<CdsButton tone="primary" icon={<Plus size={15} />} onClick={() => setCreate(true)}>新建讨论室</CdsButton>} /></section>}

    {room && settings && <RoomSettings key={`settings:${room.id}`} room={room} mesh={mesh} notify={notify} onClose={() => setSettings(false)} openAccounts={openAccounts} />}
    {create && <RoomDialog mesh={mesh} onClose={() => setCreate(false)} onCreate={select} openAccounts={openAccounts} notify={notify} />}
    {deleting && <Confirm title="删除讨论室" detail={deleteRoomDetail(deleting)} label="删除讨论室" onClose={() => setDeleting(undefined)} notify={notify} action={async () => {
      await mesh.api(`/api/rooms/${idPath(deleting.id)}`, { method: 'DELETE' })
      mesh.dropRoom(deleting.id)
      if (deleting.id === roomId) select(undefined)
      setDeleting(undefined)
      notify('讨论室已删除。', 'success')
    }} />}
  </div>
}
