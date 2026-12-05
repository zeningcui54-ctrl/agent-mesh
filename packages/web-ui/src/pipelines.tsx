import { useRef, useState, type Dispatch, type SetStateAction } from 'react'
import { ArrowDown, ArrowRight, ArrowUp, CircleAlert, Columns2, Download, FolderOpen, GitBranch, History, List, MessagesSquare, Plus, Send, Square, SquareTerminal, Trash2, X } from 'lucide-react'
import { authorized, pipelineRunning, type AgentAccount, type HostNode, type OrchestrationTier, type PipelineConfig, type PipelinePreset, type PipelineRun, type PipelineStage, type PipelineStatus, type PipelineStep } from '@agent-mesh/shared'
import { isImeComposing } from './design/motion'
import { CdsButton, ScrollList, SegmentedControl, StatusDot, ToggleSwitch } from './design/widgets'
import { clockTime, duration, hostOriginBadge, hostOriginFor, idPath, readCwdHistory, rememberCwd, sandboxModes, storedCwd } from './model'
import type { Mesh } from './use-mesh'
import { AccountDisplay, AccountOptions, Badge, Confirm, Dialog, Empty, Markdown, ModelSelect, ProviderMark, Transcript, TurnContent, useAction, type Notify } from './ui'
import { WorkspacePickerDialog } from './workspace-picker'

const tiers: Record<OrchestrationTier, string> = { light: '轻量档', standard: '标准档', max: '最高强度档' }
const defaultRounds: Record<OrchestrationTier, number> = { light: 0, standard: 2, max: 3 }
const tierDetails: Record<OrchestrationTier, string> = {
  light: '军师制定简明方案，力工执行后完成。',
  standard: '军师规划，力工执行，审核官验收，军师汇总。',
  max: '加入方案预审和军师定稿，执行后逐项验收。',
}
const statuses: Record<PipelineStatus, [string, string]> = {
  idle: ['待启动', 'neutral'], planning: ['规划中', 'clay'], awaiting_approval: ['待审批', 'amber'],
  executing: ['执行中', 'clay'], reviewing: ['审核中', 'clay'], completed: ['已完成', 'green'],
  paused: ['已暂停', 'amber'], failed: ['失败', 'red'], aborted: ['已中止', 'neutral'],
}
const stages: Record<PipelineStage, string> = {
  plan: '军师方案', plan_review: '方案预审', execute: '力工执行', review: '审核验收',
  summary: '交付总结', human: '人类批注', system: '系统记录',
}
const tierItems = Object.entries(tiers).map(([value, label]) => ({ value, label }))
const viewItems = [
  { value: 'split', label: '双栏过程', icon: <Columns2 size={13} /> },
  { value: 'timeline', label: '合并时间线', icon: <List size={13} /> },
]
const pipelinePath = (id: string) => `/api/pipelines/${idPath(id)}`
const presetPath = (id: string) => `/api/presets/${idPath(id)}`
const clockName = (prefix: string) => `${prefix} · ${new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date())}`

function accountIssue(account: AgentAccount | undefined, hosts: HostNode[]) {
  if (!account) return '账号已移除'
  if (hosts.find(host => host.id === account.hostId)?.status !== 'online') return '主机离线'
  if (!authorized(account.authStatus)) return '未授权'
}

/** Ready-to-run crew: first authorised account in product order, plus one different executor. */
function defaultCrew(accounts: AgentAccount[], hosts: HostNode[]): PipelineConfig {
  const ready = accounts.filter(account => !accountIssue(account, hosts))
  const preferred = (order: AgentAccount['provider'][], pool: AgentAccount[]) =>
    order.map(provider => pool.find(account => account.provider === provider)).find(Boolean)
  const planner = preferred(['antigravity', 'codex', 'codebuddy'], ready) ?? ready[0]
  const others = ready.filter(account => account.id !== planner?.id)
  const primary = preferred(['codebuddy', 'codex', 'opencode'], others) ?? others[0] ?? planner
  return {
    tier: 'standard', plannerAccountId: planner?.id ?? '', executorAccountIds: primary ? [primary.id] : [],
    reviewerAccountId: planner?.id ?? ready[0]?.id, requirePlanApproval: false,
    maxReworkRounds: defaultRounds.standard, executorSandboxMode: 'workspace-write', cwd: storedCwd() || undefined,
  }
}

function Identity({ id, accounts, hosts, modelOverride }: { id: string; accounts: AgentAccount[]; hosts: HostNode[]; modelOverride?: string }) {
  const account = accounts.find(item => item.id === id)
  if (!account) return <span className="mute">账号已移除</span>
  const host = hosts.find(item => item.id === account.hostId)
  return <span className="pipeline-identity">
    <ProviderMark provider={account.provider} small />
    <span>
      <AccountDisplay account={modelOverride ? { ...account, model: modelOverride } : account} host={host ?? hostOriginFor(hosts, account.hostId)} />
      {!!host?.tags?.length && <small>{host.tags.join(' · ')}</small>}
    </span>
  </span>
}

function AccountSelect({ label, value, onChange, accounts, hosts, exclude = [], placeholder }: {
  label: string; value: string; onChange: (id: string) => void; accounts: AgentAccount[]; hosts: HostNode[]; exclude?: string[]; placeholder: string
}) {
  return <label className="field">{label}
    <select value={value} onChange={event => onChange(event.target.value)}>
      <option value="">{placeholder}</option>
      {value && !accounts.some(account => account.id === value) && <option value={value} disabled>已移除的账号</option>}
      <AccountOptions accounts={accounts.filter(account => !exclude.includes(account.id))} hosts={hosts} issue={account => accountIssue(account, hosts)} />
    </select>
  </label>
}

import type { ReasoningEffort } from '@agent-mesh/shared'
import { EffortSelect } from './ui'

function PipelineDialog({ mesh, preset, close, select, openAccounts, notify }: {
  mesh: Mesh; preset?: PipelinePreset; close: () => void; select: (id: string) => void; openAccounts: () => void; notify: Notify
}) {
  const { accounts, hosts } = mesh.state
  const [title, setTitle] = useState(preset?.name ?? '')
  const [form, setForm] = useState<PipelineConfig>(() => preset ?? defaultCrew(accounts, hosts))
  const [history, setHistory] = useState(readCwdHistory)
  const [pickerTarget, setPickerTarget] = useState<{ kind: 'main' } | { kind: 'host'; hostId: string }>()
  const [pickedOrigin, setPickedOrigin] = useState<{ hostId: string; path: string }>()
  const executorHostId = accounts.find(account => account.id === form.executorAccountIds[0])?.hostId ?? ''
  // The workspace is chosen on the hosts that actually run the executors; with no executor yet, on the planner's host.
  const executorHostIds = [...new Set(form.executorAccountIds.map(id => accounts.find(account => account.id === id)?.hostId).filter((id): id is string => !!id))]
  const allowedHostIds = executorHostIds.length ? executorHostIds : [accounts.find(account => account.id === form.plannerAccountId)?.hostId || 'local']
  const { busy, run } = useAction(notify)
  const update = (change: Partial<PipelineConfig>) => setForm(previous => ({ ...previous, ...change }))
  const setHostCwd = (hostId: string, path: string) => setForm(previous => ({ ...previous, hostCwds: { ...previous.hostCwds, [hostId]: path } }))
  const ids = [form.plannerAccountId, ...form.executorAccountIds, form.tier !== 'light' ? form.reviewerAccountId : undefined].filter(Boolean)
  const involvedHostIds = new Set(accounts.filter(account => ids.includes(account.id)).map(account => account.hostId))
  const involvedHosts = hosts.filter(host => involvedHostIds.has(host.id))
  const unavailable = ids.some(id => accountIssue(accounts.find(account => account.id === id), hosts))
  const usesMainCwd = executorHostIds.some(hostId => !form.hostCwds?.[hostId]?.trim())
  const needsMainCwd = form.executorSandboxMode === 'workspace-write' && usesMainCwd
  const cwdHostMismatch = usesMainCwd && !!pickedOrigin && form.cwd?.trim() === pickedOrigin.path && !allowedHostIds.includes(pickedOrigin.hostId)
  const configured = form.plannerAccountId && form.executorAccountIds.length > 0 && !unavailable && !cwdHostMismatch
    && (!needsMainCwd || Boolean(form.cwd?.trim())) && Number.isInteger(form.maxReworkRounds)
    && form.maxReworkRounds >= 0 && form.maxReworkRounds <= 20
  const plannerAccount = accounts.find(account => account.id === form.plannerAccountId)
  const reviewerAccount = accounts.find(account => account.id === form.reviewerAccountId)
  const setExecutorModel = (id: string, value: string) => {
    const next = { ...form.executorModels }
    const model = value.trim()
    if (model) next[id] = model
    else delete next[id]
    update({ executorModels: Object.keys(next).length ? next : undefined })
  }
  const setExecutorEffort = (id: string, effort: ReasoningEffort | undefined) => {
    const executorEfforts = { ...form.executorEfforts }
    if (effort) executorEfforts[id] = effort
    else delete executorEfforts[id]
    update({ executorEfforts: Object.keys(executorEfforts).length ? executorEfforts : undefined })
  }
  const removeExecutor = (id: string) => {
    const executorModels = { ...form.executorModels }
    const executorEfforts = { ...form.executorEfforts }
    delete executorModels[id]
    delete executorEfforts[id]
    update({
      executorAccountIds: form.executorAccountIds.filter(item => item !== id),
      executorModels: Object.keys(executorModels).length ? executorModels : undefined,
      executorEfforts: Object.keys(executorEfforts).length ? executorEfforts : undefined,
    })
  }
  const changeExecutor = (index: number, move: -1 | 1) => {
    const next = [...form.executorAccountIds]
    const other = index + move
    if (!next[other]) return
    const [account] = next.splice(index, 1)
    next.splice(other, 0, account!)
    update({ executorAccountIds: next })
  }
  const submit = (savePreset: boolean) => {
    if (!configured) return
    const name = title.trim()
    const hostCwds = Object.fromEntries(Object.entries(form.hostCwds ?? {})
      .map(([hostId, path]) => [hostId, path.trim()] as const).filter(([, path]) => Boolean(path)))
    const config: PipelineConfig = {
      tier: form.tier, plannerAccountId: form.plannerAccountId, executorAccountIds: form.executorAccountIds,
      reviewerAccountId: form.tier === 'light' ? undefined : form.reviewerAccountId, requirePlanApproval: form.requirePlanApproval,
      maxReworkRounds: form.maxReworkRounds, executorSandboxMode: form.executorSandboxMode, cwd: form.cwd?.trim() || undefined,
      hostCwds: Object.keys(hostCwds).length ? hostCwds : undefined,
      plannerModel: form.plannerModel?.trim() || undefined,
      plannerEffort: form.plannerEffort,
      executorModels: form.executorModels && Object.keys(form.executorModels).length ? form.executorModels : undefined,
      executorEfforts: form.executorEfforts && Object.keys(form.executorEfforts).length ? form.executorEfforts : undefined,
      reviewerModel: form.tier === 'light' ? undefined : form.reviewerModel?.trim() || undefined,
      reviewerEffort: form.tier === 'light' ? undefined : form.reviewerEffort,
      plannerPrompt: form.plannerPrompt?.trim() || undefined, executorPrompt: form.executorPrompt?.trim() || undefined,
      reviewerPrompt: form.reviewerPrompt?.trim() || undefined,
    }
    rememberCwd(config.cwd ?? '')
    void run(async () => {
      if (savePreset) {
        const saved = name || clockName('班底模板')
        mesh.putPreset(await mesh.api<PipelinePreset>('/api/presets', { method: 'POST', body: { ...config, name: saved } }))
        notify(name ? '班底模板已保存。' : `已保存为「${saved}」。`, 'success')
        close()
      } else {
        const applied = preset ? {
          presetId: preset.id, reviewerAccountId: config.reviewerAccountId ?? null, cwd: config.cwd ?? null,
          hostCwds: config.hostCwds ?? null,
          plannerModel: config.plannerModel ?? null, executorModels: config.executorModels ?? null, reviewerModel: config.reviewerModel ?? null,
          plannerEffort: config.plannerEffort ?? null, executorEfforts: config.executorEfforts ?? null, reviewerEffort: config.reviewerEffort ?? null,
          plannerPrompt: config.plannerPrompt ?? null, executorPrompt: config.executorPrompt ?? null, reviewerPrompt: config.reviewerPrompt ?? null,
        } : {}
        const body = { ...config, ...applied, ...(name ? { title: name } : {}) }
        const pipeline = await mesh.api<PipelineRun>('/api/pipelines', { method: 'POST', body })
        mesh.putPipeline(pipeline)
        select(pipeline.id)
        close()
      }
    })
  }
  return <>
    <Dialog title="配置编排班底" detail={preset ? `套用班底 · ${preset.name}` : undefined} onClose={close} wide>
    <form className="form-stack pipeline-form" onSubmit={event => { event.preventDefault(); submit(false) }}>
      <label className="field">班底 / 会话名称（可选）<input maxLength={150} value={title} onChange={event => setTitle(event.target.value)} placeholder="留空将自动按对话内容命名" /></label>
      <fieldset className="pipeline-tier">
        <legend>编排强度</legend>
        <SegmentedControl items={tierItems} value={form.tier} label="编排强度" onChange={value => {
          const tier = value as OrchestrationTier
          update({ tier, maxReworkRounds: defaultRounds[tier] })
        }} />
        <p className="mute">{tierDetails[form.tier]}</p>
      </fieldset>
      <div className="form-grid">
        <AccountSelect label="军师 · 只读" value={form.plannerAccountId} onChange={plannerAccountId => update({ plannerAccountId, plannerModel: undefined, plannerEffort: undefined })} accounts={accounts} hosts={hosts} placeholder="选择军师" />
        {plannerAccount && <div className="pipeline-model-fields">
          <label className="field">军师模型<ModelSelect compact provider={plannerAccount.provider} models={plannerAccount.availableModels} value={form.plannerModel ?? ''}
            onChange={plannerModel => update({ plannerModel: plannerModel.trim() || undefined })}
            defaultLabel={`沿用账号默认（${plannerAccount.model || 'CLI 默认'}）`} placeholder="选择或输入军师模型" ariaLabel="军师模型" /></label>
          <label className="field">军师推理强度<EffortSelect compact value={form.plannerEffort} onChange={plannerEffort => update({ plannerEffort })}
            defaultLabel={`沿用账号默认（${plannerAccount.reasoningEffort ?? 'high'}）`} /></label>
        </div>}
        {form.tier !== 'light' && <AccountSelect label="审核官 · 只读" value={form.reviewerAccountId ?? ''}
          onChange={value => update({ reviewerAccountId: value || undefined, reviewerModel: undefined, reviewerEffort: undefined })} accounts={accounts} hosts={hosts} placeholder="可选，跳过独立审核" />}
        {form.tier !== 'light' && reviewerAccount && <div className="pipeline-model-fields">
          <label className="field">审核官模型<ModelSelect compact provider={reviewerAccount.provider} models={reviewerAccount.availableModels} value={form.reviewerModel ?? ''}
            onChange={reviewerModel => update({ reviewerModel: reviewerModel.trim() || undefined })}
            defaultLabel={`沿用账号默认（${reviewerAccount.model || 'CLI 默认'}）`} placeholder="选择或输入审核官模型" ariaLabel="审核官模型" /></label>
          <label className="field">审核官推理强度<EffortSelect compact value={form.reviewerEffort} onChange={reviewerEffort => update({ reviewerEffort })}
            defaultLabel={`沿用账号默认（${reviewerAccount.reasoningEffort ?? 'high'}）`} /></label>
        </div>}
      </div>
      <fieldset>
        <legend>力工接力顺序</legend>
        {form.executorAccountIds.length > 0 && <ol className="pipeline-executor-list">{form.executorAccountIds.map((id, index) => {
          const account = accounts.find(item => item.id === id)
          const effort = form.executorEfforts?.[id]
          return <li key={id}>
            <div className="pipeline-executor-head">
              <span className="pipeline-chain-label tnum">{index === 0 ? '主力工' : `备胎 ${index}`}</span>
              <Identity id={id} accounts={account && effort ? [{ ...account, reasoningEffort: effort }] : accounts}
                hosts={hosts} modelOverride={form.executorModels?.[id] || account?.model} />
              <div className="pipeline-row-actions">
                <button className="icon-btn" type="button" title="上移" aria-label={`上移力工 ${index + 1}`} disabled={index === 0} onClick={() => changeExecutor(index, -1)}><ArrowUp size={14} /></button>
                <button className="icon-btn" type="button" title="下移" aria-label={`下移力工 ${index + 1}`} disabled={index + 1 === form.executorAccountIds.length} onClick={() => changeExecutor(index, 1)}><ArrowDown size={14} /></button>
                <button className="icon-btn" type="button" title="移除" aria-label={`移除力工 ${index + 1}`} onClick={() => removeExecutor(id)}><X size={14} /></button>
              </div>
            </div>
            <div className="pipeline-executor-model">
              <ModelSelect compact provider={account?.provider} models={account?.availableModels} value={form.executorModels?.[id] ?? ''}
                onChange={value => setExecutorModel(id, value)}
                defaultLabel={`沿用账号默认（${account?.model || 'CLI 默认'}）`}
                placeholder="为该力工选择或输入模型" ariaLabel={`力工 ${index + 1} 模型`} />
              <label className="compact-effort-field">强度
                <EffortSelect compact value={effort} onChange={value => setExecutorEffort(id, value)}
                  defaultLabel={`沿用账号默认（${account?.reasoningEffort ?? 'high'}）`} ariaLabel={`力工 ${index + 1} 推理强度`} />
              </label>
            </div>
          </li>
        })}</ol>}
        <AccountSelect label="添加力工" value="" onChange={id => { if (id) update({ executorAccountIds: [...form.executorAccountIds, id] }) }}
          accounts={accounts} hosts={hosts} exclude={form.executorAccountIds} placeholder={form.executorAccountIds.length ? '选择备胎力工' : '选择主力工'} />
      </fieldset>
      {(unavailable || !accounts.some(account => !accountIssue(account, hosts))) && <div className="pipeline-notice" role="status">
        <CircleAlert size={15} /><span>{unavailable ? '所选岗位含离线、未授权或已移除的账号，请替换后继续。' : '暂无已授权且在线的账号。'}</span>
        <CdsButton size="xs" tone="ghost" onClick={() => { close(); openAccounts() }}>账号与授权</CdsButton>
      </div>}
      <ToggleSwitch label="开工前暂停等我人工确认（关闭则军师定稿后直接自动执行）" checked={form.requirePlanApproval} onChange={requirePlanApproval => update({ requirePlanApproval })} />
      <div className="form-grid">
        <label className="field">力工沙箱模式<select value={form.executorSandboxMode} onChange={event => update({ executorSandboxMode: event.target.value as PipelineConfig['executorSandboxMode'] })}>
          {Object.entries(sandboxModes).map(([mode, label]) => <option key={mode} value={mode}>{label}</option>)}
        </select></label>
        {form.tier !== 'light' && <label className="field">自动返工上限<input required className="tnum" type="number" min={0} max={20} value={form.maxReworkRounds}
          onChange={event => update({ maxReworkRounds: Number(event.target.value) })} /></label>}
      </div>
      <div className="field">
        <div className="pipeline-cwd-label"><span>工作目录</span>
          <CdsButton type="button" size="xs" tone="ghost" icon={<FolderOpen size={13} />} onClick={() => setPickerTarget({ kind: 'main' })}>浏览磁盘 / 新建目录</CdsButton>
        </div>
        <input required={needsMainCwd} value={form.cwd ?? ''} maxLength={4096} aria-label="工作目录"
          placeholder={needsMainCwd ? '例如 F:\\工作\\my-project 或 /home/user/my-project' : '可选，例如 F:\\工作\\my-project 或 /home/user/my-project'}
          onChange={event => { setPickedOrigin(undefined); update({ cwd: event.target.value }) }} />
        {needsMainCwd && !form.cwd?.trim() && <small>{involvedHosts.length > 1 ? '工作区可写时，请填写工作目录，或为每台力工主机配置目录映射。' : '工作区可写时，请选择或填写目标主机上的工作目录。'}</small>}
        {cwdHostMismatch && <small className="error-text">该目录是在另一台主机上选定的，更换力工主机后请重新浏览选择或手动确认工作目录。</small>}
        {history.length > 0 && <div className="pipeline-cwd-history" aria-label="最近使用的工作目录">
          <span className="mute"><History size={11} />最近</span>
          {history.map(item => <button type="button" key={item} className="pipeline-cwd-chip" title={item} onClick={() => { setPickedOrigin(undefined); update({ cwd: item }) }}><span>{item}</span></button>)}
        </div>}
      </div>
      {involvedHosts.length > 1 && <fieldset className="room-host-map">
        <legend>跨主机目录映射（可选）</legend>
        {involvedHosts.map(host => {
          const label = hostOriginBadge(host, true)
          return <div className="room-host-map-row" key={host.id}>
            <span>{label}</span>
            <input aria-label={`${label} 的工作目录`} maxLength={4096} value={form.hostCwds?.[host.id] ?? ''}
              placeholder="留空则使用上方工作目录" onChange={event => setHostCwd(host.id, event.target.value)} />
            <CdsButton type="button" size="xs" tone="ghost" icon={<FolderOpen size={13} />} onClick={() => setPickerTarget({ kind: 'host', hostId: host.id })}>浏览</CdsButton>
          </div>
        })}
      </fieldset>}
      <details className="member-config pipeline-prompts">
        <summary>自定义岗位提示词</summary>
        <div className="form-stack compact-form">
          {([['plannerPrompt', '军师'], ['executorPrompt', '力工'], ['reviewerPrompt', '审核官']] as const)
            .filter(([field]) => form.tier !== 'light' || field !== 'reviewerPrompt').map(([field, label]) => <label className="field" key={field}>{label}
              <textarea rows={2} maxLength={8192} value={form[field] ?? ''} onChange={event => update({ [field]: event.target.value })} />
            </label>)}
        </div>
      </details>
      <div className="form-footer pipeline-form-actions">
        <CdsButton tone="ghost" onClick={close}>取消</CdsButton>
        <CdsButton tone="secondary" onClick={() => submit(true)} disabled={busy || !configured}>保存为班底模板</CdsButton>
        <CdsButton tone="primary" type="submit" disabled={busy || !configured}>选好开干（进入工作台）</CdsButton>
      </div>
    </form>
  </Dialog>
    {pickerTarget && <WorkspacePickerDialog mesh={mesh} hosts={hosts}
      allowedHostIds={pickerTarget.kind === 'host' ? [pickerTarget.hostId] : allowedHostIds}
      initialHostId={pickerTarget.kind === 'host' ? pickerTarget.hostId : executorHostId}
      initialPath={pickerTarget.kind === 'host' ? form.hostCwds?.[pickerTarget.hostId] ?? '' : form.cwd?.trim() ?? ''}
      close={() => setPickerTarget(undefined)} notify={notify} pick={(path, hostId) => {
        if (pickerTarget.kind === 'host') {
          setHostCwd(pickerTarget.hostId, path)
        } else {
          setPickedOrigin({ hostId, path })
          update({ cwd: path })
        }
        rememberCwd(path)
        setHistory(readCwdHistory())
        setPickerTarget(undefined)
      }} />}
  </>
}

function Progress({ pipeline, mesh }: { pipeline: PipelineRun; mesh: Mesh }) {
  const { accounts, hosts } = mesh.state
  const active = pipelineRunning(pipeline.status) ? pipeline.currentStage : undefined
  const reviewer = pipeline.tier !== 'light' && pipeline.reviewerAccountId
  return <ol className="pipeline-progress" aria-label="编排岗位进度">
    <li aria-current={active === 'plan' || active === 'summary' ? 'step' : undefined}>
      <div className="pipeline-role-title"><StatusDot kind={active === 'plan' || active === 'summary' ? 'pulse' : 'idle'} /><strong>军师调度</strong></div>
      <Identity id={pipeline.plannerAccountId} accounts={accounts} hosts={hosts} modelOverride={pipeline.plannerModel} />
    </li>
    <li aria-current={active === 'execute' ? 'step' : undefined}>
      <ArrowRight className="pipeline-arrow" size={13} aria-hidden="true" />
      <div className="pipeline-role-title"><StatusDot kind={active === 'execute' ? 'pulse' : 'idle'} /><strong>力工执行</strong></div>
      <ol className="pipeline-chain">{pipeline.executorAccountIds.map((id, index) => <li key={id} data-active={index === pipeline.activeExecutorIndex}>
        <small className="pipeline-chain-label tnum">{index === 0 ? '主' : `备胎 ${index}`}</small><Identity id={id} accounts={accounts} hosts={hosts} modelOverride={pipeline.executorModels?.[id]} />
      </li>)}</ol>
    </li>
    <li aria-current={active === 'plan_review' || active === 'review' ? 'step' : undefined}>
      <ArrowRight className="pipeline-arrow" size={13} aria-hidden="true" />
      <div className="pipeline-role-title"><StatusDot kind={active === 'plan_review' || active === 'review' ? 'pulse' : 'idle'} /><strong>独立审核</strong></div>
      {reviewer ? <Identity id={reviewer} accounts={accounts} hosts={hosts} modelOverride={pipeline.reviewerModel} />
        : <span className="mute">{pipeline.tier === 'light' ? '轻量档跳过' : '未配置审核官'}</span>}
    </li>
  </ol>
}

function PipelineEntry({ step, hosts, notify, defaultOpenLog = false, logTitle }: {
  step: PipelineStep; hosts: HostNode[]; notify: Notify; defaultOpenLog?: boolean; logTitle?: string
}) {
  const agent = step.stage !== 'human' && step.stage !== 'system'
  const host = hostOriginFor(hosts, step.hostId, { name: step.hostName })
  return <article className="pipeline-entry" data-stage={step.stage}>
    <header className="agent-head">
      {step.provider && <ProviderMark provider={step.provider} small />}
      <span className="pipeline-stage">{stages[step.stage]}</span>
      {agent ? <AccountDisplay host={host} account={{ name: step.accountName, provider: step.provider, model: step.model, accountLabel: step.accountLabel }} />
        : <strong className="agent-name">{step.accountName}</strong>}
      <time className="agent-meta tnum" dateTime={step.createdAt}>{clockTime(step.createdAt)}</time>
      {step.durationMs !== undefined && <span className="agent-meta tnum">{duration(step.durationMs)}</span>}
      {step.round > 0 && <span className="agent-meta tnum">返工 {step.round}</span>}
      {step.status === 'streaming' && <StatusDot kind="pulse" label="正在生成" />}
      {step.status === 'aborted' && <Badge tone="amber">已中止</Badge>}
      {step.status === 'error' && <Badge tone="red">失败</Badge>}
      {step.verdict && <Badge tone={step.verdict === 'pass' ? 'green' : 'amber'}>{step.verdict === 'pass' ? '[PASS]' : '[REWORK]'}</Badge>}
    </header>
    <TurnContent content={step.content} status={step.status} error={step.error} events={step.events} notify={notify}
      defaultOpenLog={defaultOpenLog} logTitle={logTitle} />
  </article>
}

type NoteAction = 'approve' | 'plan' | 'execute' | 'pass'
const noteLabels: Record<NoteAction, string> = { approve: '批准派给力工', plan: '退回军师重写', execute: '打回力工返工', pass: '强制放行' }

function ActionNote({ mode, pipeline, mesh, notify, close }: { mode: NoteAction; pipeline: PipelineRun; mesh: Mesh; notify: Notify; close: () => void }) {
  const [content, setContent] = useState('')
  const { busy, run } = useAction(notify)
  const rework = mode === 'plan' || mode === 'execute'
  return <Dialog title={noteLabels[mode]} onClose={close}>
    <form className="form-stack" onSubmit={event => {
      event.preventDefault()
      if (rework && !content.trim()) return
      void run(async () => {
        const updated = await mesh.api<PipelineRun>(`${pipelinePath(pipeline.id)}/${rework ? 'rework' : mode}`, {
          method: 'POST', body: rework ? { target: mode, content } : { note: content.trim() || undefined },
        })
        mesh.putPipeline(updated)
        close()
      })
    }}>
      <label className="field">{rework ? '修改意见' : '批注（可选）'}<textarea autoFocus required={rework} value={content} onChange={event => setContent(event.target.value)} maxLength={64000} rows={5} /></label>
      <div className="form-footer"><CdsButton tone="ghost" onClick={close}>取消</CdsButton><CdsButton type="submit" tone="primary"
        disabled={busy || (rework && !content.trim())}>{noteLabels[mode]}</CdsButton></div>
    </form>
  </Dialog>
}

type CanvasView = 'split' | 'timeline'

function CrewPreview({ pipeline, mesh }: { pipeline: PipelineRun; mesh: Mesh }) {
  const { accounts, hosts } = mesh.state
  return <div className="pipeline-crew-preview">
    <h3>力工班底待命</h3>
    <ol className="pipeline-chain">
      {pipeline.executorAccountIds.map((id, index) => {
        const account = accounts.find(item => item.id === id)
        return <li key={id}>
          <span className="pipeline-chain-label tnum">{index === 0 ? '主力工' : `备胎 ${index}`}</span>
          <Identity id={id} accounts={accounts} hosts={hosts} modelOverride={pipeline.executorModels?.[id] || account?.model} />
        </li>
      })}
    </ol>
    <p className="mute">沙箱 · {sandboxModes[pipeline.executorSandboxMode]} · 工作目录 · {pipeline.cwd || '未设置'}</p>
    <p className="mute">军师与你对齐方案后，点击左侧「确认方案，派给力工开工」，即可在此实时查看力工的每一步执行与验收过程。</p>
  </div>
}

function PipelineComposer({ pipeline, mesh, notify, draft, setDraft, onNote }: {
  pipeline: PipelineRun; mesh: Mesh; notify: Notify; draft: string; setDraft: Dispatch<SetStateAction<string>>; onNote: (mode: NoteAction) => void
}) {
  const { busy, run } = useAction(notify)
  const composing = useRef(false)
  const path = pipelinePath(pipeline.id)
  const active = pipelineRunning(pipeline.status)
  const awaiting = pipeline.status === 'awaiting_approval'
  const canRework = ['paused', 'completed', 'aborted', 'failed'].includes(pipeline.status)
  const canPass = ['paused', 'failed', 'completed'].includes(pipeline.status)
  const lastPlan = pipeline.steps.findLast(step => step.stage === 'plan' && step.status === 'completed')
  const lastExecution = pipeline.steps.findLast(step => step.stage === 'execute')
  const canReworkExecution = lastPlan && (!pipeline.requirePlanApproval || (lastExecution?.seq ?? 0) >= lastPlan.seq)
  const approve = () => void run(async () => {
    mesh.putPipeline(await mesh.api<PipelineRun>(`${path}/approve`, { method: 'POST', body: {} }))
    notify('方案已确认，力工开始执行。', 'success')
  })
  const abort = () => void run(async () => {
    mesh.putPipeline(await mesh.api<PipelineRun>(`${path}/abort`, { method: 'POST' }))
    notify('编排已中止。', 'success')
  })
  const send = () => {
    const content = draft.trim()
    if (!content) return
    void run(async () => {
      mesh.putPipeline(await mesh.api<PipelineRun>(`${path}/${active ? 'interject' : 'chat'}`, { method: 'POST', body: { content } }))
      setDraft(current => current.trim() === content ? '' : current)
    })
  }
  return <div className="pipeline-controls">
    {(awaiting || active || canRework) && <div className="pipeline-control-row">
      {awaiting && <>
        <CdsButton tone="primary" size="sm" disabled={busy} onClick={approve}>确认方案，派给力工开工</CdsButton>
        <CdsButton tone="secondary" size="sm" onClick={() => onNote('approve')}>附批注派工</CdsButton>
      </>}
      {canRework && canReworkExecution && <CdsButton tone="secondary" size="sm" onClick={() => onNote('execute')}>让力工继续返工</CdsButton>}
      {canRework && canPass && <CdsButton tone="ghost" size="sm" onClick={() => onNote('pass')}>人工放行</CdsButton>}
      {(active || awaiting || pipeline.status === 'paused') && <CdsButton tone="ghost" className="pipeline-abort" size="sm" disabled={busy}
        icon={<Square size={11} />} onClick={abort}>中止</CdsButton>}
    </div>}
    <form className="pipeline-note-form" onSubmit={event => { event.preventDefault(); send() }}>
      <textarea rows={1} maxLength={64000} value={draft} onChange={event => setDraft(event.target.value)}
        aria-label={active ? '补充指令' : '发给军师'} placeholder={active ? '补充指令，将传给正在执行的力工…' : '直接和军师说你的需求，Enter 发送…'}
        onCompositionStart={() => { composing.current = true }} onCompositionEnd={() => { composing.current = false }}
        onKeyDown={event => {
          if (event.key === 'Enter' && !event.shiftKey && !composing.current && !isImeComposing(event)) {
            event.preventDefault()
            send()
          }
        }} />
      <CdsButton type="submit" tone={active ? 'secondary' : 'primary'} size="sm" icon={<Send size={13} />}
        disabled={busy || !draft.trim()}>{active ? '补充指令' : '发给军师'}</CdsButton>
    </form>
  </div>
}

function PipelineCanvas({ pipeline, mesh, notify, onDeleted }: { pipeline: PipelineRun; mesh: Mesh; notify: Notify; onDeleted: () => void }) {
  const [view, setView] = useState<CanvasView>('split')
  const [pane, setPane] = useState<'planner' | 'executor'>('planner')
  const [draft, setDraft] = useState('')
  const [note, setNote] = useState<NoteAction>()
  const [deleting, setDeleting] = useState(false)
  const { busy, run } = useAction(notify)
  const { accounts, hosts } = mesh.state
  const path = pipelinePath(pipeline.id)
  const [label, tone] = statuses[pipeline.status]
  const active = pipelineRunning(pipeline.status)
  const planning = pipeline.status === 'planning'
  const working = pipeline.status === 'executing' || pipeline.status === 'reviewing'
  const ordered = [...pipeline.steps].sort((a, b) => a.seq - b.seq)
  const executorSystem = (step: PipelineStep) => step.stage === 'system' && /(?:力工|返工|验收)/u.test(step.content)
  const plannerSteps = ordered.filter(step => step.stage === 'human' || step.stage === 'plan' || step.stage === 'summary'
    || (step.stage === 'system' && !executorSystem(step)))
  const executorSteps = ordered.filter(step => step.stage === 'execute' || step.stage === 'plan_review' || step.stage === 'review' || executorSystem(step))
  const executorId = pipeline.executorAccountIds[Math.min(pipeline.activeExecutorIndex, pipeline.executorAccountIds.length - 1)]
  const download = () => void run(async () => {
    const markdown = await mesh.api<string>(`${path}/export`, { text: true })
    const url = URL.createObjectURL(new Blob([markdown], { type: 'text/markdown;charset=utf-8' }))
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = `${pipeline.title.replace(/[<>:"/\\|?*\u0000-\u001f]/gu, '_') || '编排报告'}.md`
    document.body.append(anchor)
    anchor.click()
    anchor.remove()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  })
  return <section className="room-canvas pipeline-workspace">
    <header className="pipeline-head">
      <div className="room-title-row"><h1>{pipeline.title}</h1><Badge tone={tone} dot>{label}</Badge><Badge>{tiers[pipeline.tier]}</Badge></div>
      <div className="pipeline-head-actions">
        <SegmentedControl items={viewItems} value={view} onChange={value => setView(value as CanvasView)} size="sm" label="工作台视图" />
        <CdsButton tone="ghost" size="sm" icon={<Download size={14} />} onClick={download} disabled={busy}>导出 Markdown</CdsButton>
        {!active && <button className="icon-btn danger" type="button" onClick={() => setDeleting(true)} aria-label="删除流水线" title="删除流水线"><Trash2 size={15} /></button>}
      </div>
      <Progress pipeline={pipeline} mesh={mesh} />
    </header>
    {view === 'split' ? <div className="pipeline-split-region">
      <div className="pipeline-split-tabs" role="tablist" aria-label="工作台分栏">
        <button type="button" role="tab" aria-selected={pane === 'planner'} data-active={pane === 'planner'} onClick={() => setPane('planner')}>
          <MessagesSquare size={13} /><span>军师对接</span>
          {planning && <span className="cds-dot" data-kind="running" aria-hidden="true" />}
        </button>
        <button type="button" role="tab" aria-selected={pane === 'executor'} data-active={pane === 'executor'} onClick={() => setPane('executor')}>
          <SquareTerminal size={13} /><span>力工过程</span>
          {working && <span className="cds-dot" data-kind="running" aria-hidden="true" />}
        </button>
      </div>
      <div className="pipeline-split" data-pane={pane}>
        <section className="pipeline-lane" data-lane="planner" aria-label="军师对接与规划">
          <header className="pipeline-lane-head" data-live={planning}>
            <div className="pipeline-lane-title">
              <MessagesSquare size={14} /><strong>军师对接与规划</strong>
              <StatusDot kind={planning ? 'pulse' : 'idle'} label={planning ? '回复中' : pipeline.status === 'awaiting_approval' ? '待确认' : '待命'} />
            </div>
            <Identity id={pipeline.plannerAccountId} accounts={accounts} hosts={hosts} modelOverride={pipeline.plannerModel} />
          </header>
          <Transcript label="军师对接与规划过程" revision={pipeline.steps}>
            {ordered.length === 0
              ? <div className="pipeline-lane-guide">
                <MessagesSquare size={22} />
                <h3>军师已就位</h3>
                <p>直接在下方输入你的需求，先和军师对齐方案，确认后一键派给力工开工。</p>
              </div>
              : <div className="pipeline-timeline">
                {pipeline.goal && <details className="pipeline-goal"><summary>已对齐的目标</summary><Markdown source={pipeline.goal} notify={notify} /></details>}
                {plannerSteps.map(step => <PipelineEntry key={step.id} step={step} hosts={hosts} notify={notify}
                  defaultOpenLog={step.stage === 'plan' || step.stage === 'summary'
                    ? step.status === 'streaming' || step.events.some(event => event.type === 'tool' || event.type === 'error') : false}
                  logTitle="军师思考与工具过程" />)}
              </div>}
          </Transcript>
          <PipelineComposer pipeline={pipeline} mesh={mesh} notify={notify} draft={draft} setDraft={setDraft} onNote={setNote} />
        </section>
        <section className="pipeline-lane" data-lane="executor" aria-label="力工工作与验收过程">
          <header className="pipeline-lane-head" data-live={working}>
            <div className="pipeline-lane-title">
              <SquareTerminal size={14} /><strong>力工工作与验收过程</strong>
              <StatusDot kind={working ? 'pulse' : 'idle'} label={pipeline.status === 'executing' ? '执行中' : pipeline.status === 'reviewing' ? '审核中' : '待命'} />
            </div>
            {executorId && <Identity id={executorId} accounts={accounts} hosts={hosts} modelOverride={pipeline.executorModels?.[executorId]} />}
            <span className="pipeline-lane-note">{sandboxModes[pipeline.executorSandboxMode]} · {pipeline.cwd || '未设置工作目录'}</span>
          </header>
          <Transcript label="力工执行与验收过程" revision={pipeline.steps}>
            {executorSteps.length === 0
              ? <CrewPreview pipeline={pipeline} mesh={mesh} />
              : <div className="pipeline-timeline">
                {executorSteps.map(step => <PipelineEntry key={step.id} step={step} hosts={hosts} notify={notify}
                  defaultOpenLog logTitle="执行工具与实时过程" />)}
              </div>}
          </Transcript>
        </section>
      </div>
    </div> : <>
      <Transcript label="编排过程" revision={pipeline.steps}>
        <div className="pipeline-timeline">
          {pipeline.goal && <details className="pipeline-goal"><summary>任务目标</summary><Markdown source={pipeline.goal} notify={notify} /></details>}
          {ordered.map(step => <PipelineEntry key={step.id} step={step} hosts={hosts} notify={notify} defaultOpenLog={step.status === 'streaming'} />)}
        </div>
      </Transcript>
      <PipelineComposer pipeline={pipeline} mesh={mesh} notify={notify} draft={draft} setDraft={setDraft} onNote={setNote} />
    </>}
    {note && <ActionNote mode={note} pipeline={pipeline} mesh={mesh} notify={notify} close={() => setNote(undefined)} />}
    {deleting && <Confirm title="删除流水线" detail={`删除「${pipeline.title}」及其编排记录后无法恢复。`} label="删除流水线" notify={notify}
      onClose={() => setDeleting(false)} action={async () => {
        await mesh.api(path, { method: 'DELETE' })
        mesh.dropPipeline(pipeline.id)
        onDeleted()
      }} />}
  </section>
}

export function Pipelines({ mesh, pipelineId, select: onSelect, openAccounts, notify }: { mesh: Mesh; pipelineId?: string; select?: (id: string | undefined) => void; openAccounts: () => void; notify: Notify }) {
  const { pipelines, presets } = mesh.state
  const [internalId, setInternalId] = useState<string>()
  const controlled = onSelect !== undefined
  const id = controlled ? pipelineId : internalId
  const select = (nextId?: string) => {
    if (controlled) onSelect?.(nextId)
    else setInternalId(nextId)
  }
  const [creation, setCreation] = useState<{ preset?: PipelinePreset }>()
  const [deletePreset, setDeletePreset] = useState<PipelinePreset>()
  const history = [...pipelines].sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  const selected = history.find(item => item.id === id) ?? history[0]
  const create = () => setCreation({})
  return <div className="rooms-layout pipeline-layout">
    <aside className="session-rail">
      <div className="rail-head">
        <div className="rail-title"><GitBranch size={15} /><h2>编排任务</h2><span className="rail-count tnum">{pipelines.length}</span></div>
      </div>
      <ScrollList className="rail-list pipeline-rail-list" label="编排历史与班底模板">
        {history.map(item => <button key={item.id} className="session-item" type="button" onClick={() => select(item.id)} aria-pressed={item.id === selected?.id}>
          <span className="session-title"><strong>{item.title}</strong><Badge tone={statuses[item.status][1]} dot>{statuses[item.status][0]}</Badge></span>
          <span className="session-meta tnum"><span>{tiers[item.tier]}</span><span>返工 {item.reworkCount} 次</span></span>
        </button>)}
        {!history.length && !mesh.loading && <p className="rail-empty">暂无编排任务</p>}
        <section className="pipeline-presets">
          <h3>已保存班底模板</h3>
          {!presets.length && <p className="rail-empty">暂无已保存的班底</p>}
          {presets.map(preset => <div className="pipeline-preset" key={preset.id}>
            <button type="button" className="pipeline-preset-apply" onClick={() => setCreation({ preset })} title={`套用班底 · ${preset.name}`}>
              <strong>{preset.name}</strong><small>{tiers[preset.tier]}</small>
            </button>
            <button type="button" className="icon-btn danger" onClick={() => setDeletePreset(preset)} aria-label={`删除模板 ${preset.name}`} title="删除模板"><Trash2 size={13} /></button>
          </div>)}
        </section>
      </ScrollList>
      <div className="rail-foot"><CdsButton tone="secondary" icon={<Plus size={14} />} onClick={create}>配置编排班底</CdsButton></div>
    </aside>
    {selected ? <PipelineCanvas key={selected.id} pipeline={selected} mesh={mesh} notify={notify} onDeleted={() => select(undefined)} />
      : <section className="room-canvas"><Empty icon={<GitBranch size={28} />} title={mesh.loading ? '正在同步编排任务' : '配置你的编排班底'}
        detail="从本机和局域网主机选择军师、力工与审核官。"
        action={<CdsButton tone={creation ? 'secondary' : 'primary'} icon={<Plus size={15} />} onClick={create}>配置编排班底</CdsButton>} /></section>}
    {creation && <PipelineDialog key={creation.preset?.id ?? 'new'} mesh={mesh} preset={creation.preset} close={() => setCreation(undefined)}
      select={select} openAccounts={openAccounts} notify={notify} />}
    {deletePreset && <Confirm title="删除班底模板" detail={`确定删除「${deletePreset.name}」？`} label="删除模板" notify={notify}
      onClose={() => setDeletePreset(undefined)} action={async () => {
        await mesh.api(presetPath(deletePreset.id), { method: 'DELETE' })
        mesh.dropPreset(deletePreset.id)
      }} />}
  </div>
}
