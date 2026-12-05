import { useEffect, useId, useRef, useState, type ComponentProps } from 'react'
import { CircleHelp, Download, FolderOpen, KeyRound, LogOut, Plus, RefreshCw, Settings2, Shield, TerminalSquare, Trash2, UserRound } from 'lucide-react'
import { authorized, CLI_SESSION_LOGOUT, parseBrowserUrl, type AgentAccount, type HostNode, type LoginMethod, type LoginOptions, type OpenUrlResult, type ProviderId, type ReasoningEffort, type SandboxMode } from '@agent-mesh/shared'
import { translateDetail } from './api'
import { CdsButton, SegmentedControl } from './design/widgets'
import { apiPresets, authStatuses, formatAccountOption, hostOriginBadge, hostOriginFor, idPath, localHostsFirst, openCodePresets, providerModels, providers, sandboxModes } from './model'
import type { Mesh } from './use-mesh'
import { AccountDisplay, Badge, Confirm, CopyButton, Dialog, EffortSelect as SharedEffortSelect, Empty, ModelSelect, ProviderMark, useAction, type Notify } from './ui'
import { WorkspacePickerDialog } from './workspace-picker'

function EffortSelect(props: ComponentProps<typeof SharedEffortSelect>) {
  return <SharedEffortSelect {...props} defaultLabel="默认强度（高 · high）" />
}

const providerIds = Object.keys(providers) as ProviderId[]
type AccountFormMode = { account?: AgentAccount; provider?: ProviderId }

function AccountForm({ mesh, mode, notify, onClose }: { mesh: Mesh; mode: AccountFormMode; notify: Notify; onClose: () => void }) {
  const previous = mode.account
  const firstHost = mesh.state.hosts.find(host => host.isLocal) ?? mesh.state.hosts.find(host => host.status === 'online') ?? mesh.state.hosts[0]
  const [hostId, setHost] = useState(previous?.hostId ?? firstHost?.id ?? '')
  const [provider, setProvider] = useState<ProviderId>(previous?.provider ?? mode.provider ?? 'codex')
  const [name, setName] = useState(previous?.name ?? '')
  const [model, setModel] = useState(previous?.model ?? '')
  const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffort | ''>(previous?.reasoningEffort ?? 'high')
  const [rolePrompt, setRolePrompt] = useState(previous?.rolePrompt ?? '')
  const [sandboxMode, setSandboxMode] = useState<SandboxMode>(previous?.sandboxMode ?? 'read-only')
  const [cwd, setCwd] = useState(previous?.cwd ?? '')
  const workspaceInputId = useId()
  const [showWorkspacePicker, setShowWorkspacePicker] = useState(false)
  const workspaceHostOnline = mesh.state.hosts.some(host => host.id === hostId && host.status === 'online')
  const [defaultHome, setDefaultHome] = useState(previous?.useDefaultHome ?? true)
  const [profileDir, setProfileDir] = useState(previous?.profileDir)
  const [baseUrl, setBaseUrl] = useState(previous?.apiConfig?.baseUrl ?? '')
  const [apiKeyEnv, setApiKeyEnv] = useState(previous?.apiConfig?.apiKeyEnv ?? '')
  const [apiKey, setApiKey] = useState('')
  const [clearApiKey, setClearApiKey] = useState(false)
  const [command, setCommand] = useState(previous?.customCliConfig?.command ?? '')
  const [args, setArgs] = useState(previous?.customCliConfig?.args?.join('\n') ?? '')
  const [readMode, setReadMode] = useState(previous?.customCliConfig?.sandboxValues?.['read-only'] ?? '')
  const [writeMode, setWriteMode] = useState(previous?.customCliConfig?.sandboxValues?.['workspace-write'] ?? '')
  const [operatorAuthorized, setOperatorAuthorized] = useState(previous?.customCliConfig?.operatorAuthorized ?? false)
  const { busy, run } = useAction(notify)
  const target = mesh.state.hosts.find(host => host.id === hostId)
  const separator = /win32|windows/i.test(target?.platform ?? 'win32') ? '\\' : '/'
  const slotName = name.trim().normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}_-]+/gu, '-').replace(/^-+|-+$/gu, '').slice(0, 45) || 'account'
  const suggestedProfile = ['.agent-mesh', 'profiles', `${provider}-${slotName}`].join(separator)

  return <><Dialog wide title={previous ? '编辑厂商账号' : '添加厂商账号'} detail="账号运行在所选主机上，工作目录和槽位路径均在该主机解析。" onClose={onClose}>
    <form className="form-stack" onSubmit={event => {
      event.preventDefault()
      void run(async () => {
        if (sandboxMode === 'workspace-write' && !cwd.trim()) throw new Error('请填写目标主机上的工作目录。')
        if (provider === 'custom-cli' && Boolean(readMode.trim()) !== Boolean(writeMode.trim())) throw new Error('请同时填写只读和工作区可写的映射值。')
        const payload = {
          hostId, provider, name: name.trim(), model: model.trim() || null, reasoningEffort: reasoningEffort || null, rolePrompt: rolePrompt.trim() || null,
          sandboxMode, cwd: cwd.trim() || null, useDefaultHome: defaultHome, profileDir: defaultHome ? null : (profileDir ?? suggestedProfile).trim(),
          apiConfig: provider === 'openai-compat' ? {
            baseUrl: baseUrl.trim(), apiKeyEnv: apiKeyEnv.trim() || null,
            ...(apiKey.trim() ? { apiKey: apiKey.trim() } : clearApiKey || !previous || previous.provider !== provider ? { apiKey: null } : {}),
          } : null,
          customCliConfig: provider === 'custom-cli' ? {
            command: command.trim(), args: args.split(/\r?\n/u).filter(line => line.trim()),
            sandboxValues: readMode.trim() && writeMode.trim() ? { 'read-only': readMode.trim(), 'workspace-write': writeMode.trim() } : null,
            operatorAuthorized,
          } : null,
        }
        const account = await mesh.api<AgentAccount>(previous ? `/api/accounts/${idPath(previous.id)}` : '/api/accounts', { method: previous ? 'PATCH' : 'POST', body: payload })
        mesh.putAccount(account)
        onClose()
        notify(previous ? '账号设置已保存。' : '厂商账号已添加。', 'success')
      })
    }}>
      <div className="form-grid"><label className="field">所属主机<select required value={hostId} onChange={event => setHost(event.target.value)}><option value="">选择主机</option>{localHostsFirst(mesh.state.hosts).map(host => <option key={host.id} value={host.id}>{hostOriginBadge(host, true)} · {host.status === 'online' ? '在线' : '离线'}</option>)}</select></label>
        <label className="field">厂商<select value={provider} onChange={event => {
          const next = event.target.value as ProviderId
          if (next !== provider && providerModels[provider].some(option => option.value === model.trim())) setModel('')
          setProvider(next)
        }}>{providerIds.map(id => <option key={id} value={id}>{providers[id].name}</option>)}</select></label></div>
      {!mesh.state.hosts.length && <p className="notice">添加账号前，请先启动 Hub 本机节点或接入远程主机。</p>}
      <div className="form-grid"><label className="field">账号昵称<input required maxLength={150} value={name} onChange={event => setName(event.target.value)} placeholder="例如：评审员" /></label><label className="field">默认模型{provider === 'openai-compat' ? '（必填）' : ''}
        <ModelSelect provider={provider} models={previous?.provider === provider ? previous.availableModels : undefined}
          value={model} onChange={setModel} required={provider === 'openai-compat'} ariaLabel="默认模型"
          defaultLabel={provider === 'openai-compat' ? '选择模型' : '沿用 CLI 默认'}
          placeholder={provider === 'opencode' ? '例如：opencode/big-pickle 或 openai/gpt-5' : '模型标识'} /></label></div>
      <label className="field">默认推理强度<EffortSelect value={reasoningEffort} onChange={effort => setReasoningEffort(effort ?? '')}
        defaultLabel="默认强度（高 · high）" /></label>
      {provider === 'opencode' && <fieldset className="form-stack boxed-fieldset"><legend>OpenCode 订阅与非禁用提供商快捷预设</legend>
        <div className="tag-row">{openCodePresets.map(preset => <button key={preset.name} type="button" className={`btn btn-xs tag-button${model.startsWith(preset.prefix) ? ' selected' : ''}`} onClick={() => setModel(preset.hint)}>{preset.name}</button>)}</div>
        <p className="notice">选定前缀后点击「登录授权」，将自动执行 <code>opencode auth login --provider &lt;提供商&gt;</code> 完成 OpenCode 官方订阅或第三方提供商授权。</p>
      </fieldset>}
      <label className="field">默认角色人设<textarea value={rolePrompt} onChange={event => setRolePrompt(event.target.value)} rows={3} maxLength={8192} placeholder="给这个成员设定职责和表达方式…" /></label>
      <div className="form-grid"><label className="field">沙箱模式<select value={sandboxMode} onChange={event => setSandboxMode(event.target.value as SandboxMode)}>{Object.entries(sandboxModes).map(([key, value]) => <option key={key} value={key}>{value}</option>)}</select></label>
        <div className="field">
          <div className="pipeline-cwd-label"><label htmlFor={workspaceInputId}>工作目录{sandboxMode === 'workspace-write' ? '（必填）' : ''}</label>
            <CdsButton type="button" size="xs" tone="ghost" icon={<FolderOpen size={13} />} disabled={!workspaceHostOnline} onClick={() => setShowWorkspacePicker(true)}>浏览目录</CdsButton>
          </div>
          <input id={workspaceInputId} required={sandboxMode === 'workspace-write'} value={cwd} onChange={event => setCwd(event.target.value)} placeholder={separator === '\\' ? 'D:\\projects\\workspace' : '/home/agent/project'} />
        </div>
      </div>
      <fieldset><legend>登录态与账号隔离</legend><div className="segmented-options">
        <label><input type="radio" name="profile-mode" checked={defaultHome} onChange={() => setDefaultHome(true)} />使用主机默认 CLI 登录态</label>
        <label><input type="radio" name="profile-mode" checked={!defaultHome} onChange={() => setDefaultHome(false)} />隔离多账号槽位</label>
      </div></fieldset>
      {!defaultHome && <label className="field">槽位目录<input required value={profileDir ?? suggestedProfile} maxLength={4096} onChange={event => setProfileDir(event.target.value)} /><small>默认相对于目标主机的节点启动目录，也可以填写绝对路径。</small></label>}
      {provider === 'openai-compat' && <fieldset className="form-stack boxed-fieldset"><legend>兼容接口</legend>
        <div className="tag-row" aria-label="接口预设">{apiPresets.map(preset => <button key={preset.name} type="button" className={`btn btn-xs tag-button${baseUrl === preset.baseUrl ? ' selected' : ''}`} onClick={() => { setBaseUrl(preset.baseUrl); setApiKeyEnv(preset.env) }}>{preset.name}</button>)}</div>
        <label className="field">接口地址<input required type="url" value={baseUrl} onChange={event => setBaseUrl(event.target.value)} placeholder="https://example.com/v1" /></label>
        <label className="field">主机密钥环境变量<input value={apiKeyEnv} onChange={event => setApiKeyEnv(event.target.value)} placeholder="API_KEY" /></label>
        <label className="field">API 密钥<input type="password" autoComplete="new-password" value={apiKey} onChange={event => { setApiKey(event.target.value); setClearApiKey(false) }} placeholder={previous?.provider === provider ? '留空保留已保存的密钥' : '可选，优先使用主机环境变量'} /></label>
        {previous?.provider === provider && <label className="inline-check"><input type="checkbox" checked={clearApiKey} onChange={event => { setClearApiKey(event.target.checked); setApiKey('') }} />清除已保存的密钥</label>}
      </fieldset>}
      {provider === 'custom-cli' && <fieldset className="form-stack boxed-fieldset"><legend>自定义命令</legend>
        <label className="field">命令<input required value={command} onChange={event => setCommand(event.target.value)} placeholder="例如：my-agent" /></label>
        <label className="field">参数（每行一个）<textarea rows={4} value={args} onChange={event => setArgs(event.target.value)} placeholder={'--model\n{{model}}\n--sandbox\n{{sandboxMode}}'} /></label>
        <div className="form-grid"><label className="field">只读映射值<input value={readMode} onChange={event => setReadMode(event.target.value)} placeholder="read-only" /></label><label className="field">工作区可写映射值<input value={writeMode} onChange={event => setWriteMode(event.target.value)} placeholder="workspace-write" /></label></div>
        <p className="notice">自定义命令负责执行沙箱参数。模板可使用 <code>{'{{model}}'}</code>、<code>{'{{cwd}}'}</code>、<code>{'{{profileDir}}'}</code> 和 <code>{'{{sandboxMode}}'}</code>。</p>
        <label className="inline-check"><input type="checkbox" checked={operatorAuthorized} onChange={event => setOperatorAuthorized(event.target.checked)} />
          我确认该命令已授权，并会执行收到的沙箱模式</label>
      </fieldset>}
      <div className="form-footer"><CdsButton tone="ghost" onClick={onClose}>取消</CdsButton><CdsButton tone="primary" type="submit" disabled={busy || !hostId || !name.trim()}>{previous ? '保存账号' : '添加账号'}</CdsButton></div>
    </form>
  </Dialog>
    {showWorkspacePicker && hostId && <WorkspacePickerDialog mesh={mesh} hosts={mesh.state.hosts} allowedHostIds={[hostId]}
      initialHostId={hostId} initialPath={cwd.trim()} notify={notify} close={() => setShowWorkspacePicker(false)} pick={path => {
        setCwd(path)
        setSandboxMode('workspace-write')
        setShowWorkspacePicker(false)
      }} />}
  </>
}

const authorizationUrl = (value?: string) => parseBrowserUrl(value)?.href

type AuthAction = 'check-auth' | 'login' | 'logout'
const codexMethods = [{ value: 'device', label: '设备码授权' }, { value: 'browser', label: '主控浏览器（中继）' }]
const remoteBrowserProviders: ReadonlySet<ProviderId> = new Set(['opencode', 'copilot', 'cursor', 'gemini', 'qwen', 'kimi'])
const loginIntents = [{ value: 'direct', label: '直接登录' }, { value: 'switch', label: '先注销旧号再换号' }]

export function LoginDialog({ mesh, id, action = 'login', initialRelogin = false, onClose, notify }: {
  mesh: Mesh; id: string; action?: AuthAction; initialRelogin?: boolean; onClose: () => void; notify: Notify
}) {
  const account = mesh.state.accounts.find(item => item.id === id)
  const host = mesh.state.hosts.find(item => item.id === account?.hostId)
  const canRelogin = CLI_SESSION_LOGOUT.some(provider => provider === account?.provider) && account?.authStatus !== 'api_key_ready'
  const [method, setMethod] = useState<LoginMethod>(account?.provider === 'codex' ? 'device' : 'default')
  const [relogin, setRelogin] = useState(initialRelogin)
  const [submission, setSubmission] = useState<LoginOptions | undefined>(() => action === 'check-auth' ? {} : undefined)
  const [requestId, setRequestId] = useState<string>()
  const [error, setError] = useState('')
  const [alreadyPending, setAlreadyPending] = useState(false)
  const log = useRef<HTMLDivElement>(null)
  const remoteOpen = useAction(notify)
  const { api } = mesh
  useEffect(() => {
    if (!submission) return
    const abort = new AbortController()
    void api<{ requestId: string; alreadyPending?: boolean }>(`/api/accounts/${idPath(id)}/${action}`, {
      method: 'POST', body: action === 'login' ? submission : undefined, signal: abort.signal,
    }).then(result => {
      if (abort.signal.aborted) return
      setRequestId(result.requestId)
      setAlreadyPending(!!result.alreadyPending)
    }).catch(reason => {
      if (abort.signal.aborted) return
      const message = reason instanceof Error ? reason.message : '请求授权失败。'
      setError(message); notify(message, 'error')
    })
    return () => abort.abort()
  }, [api, id, action, notify, submission])
  const activity = requestId ? mesh.state.auth[requestId] : undefined
  const code = activity?.events.findLast(event => event.type === 'verification' && !!event.code)
  const url = activity?.events.findLast(event => event.type === 'verification' && !!event.url)
  const callback = activity?.events.findLast(event => event.type === 'callback_relay')
  const logs = activity?.events.filter(event => event.type === 'progress') ?? []
  const codeValue = code?.type === 'verification' ? code.code : undefined
  const link = !callback && !activity?.result && url?.type === 'verification' ? authorizationUrl(url.url) : undefined
  const loginLink = !activity?.result && callback?.relayReady ? authorizationUrl(callback.url) : undefined
  const status = activity?.result ? authStatuses[activity.result.status] : undefined
  const title = action === 'logout' ? '注销退出' : action === 'check-auth' ? '刷新登录态' : initialRelogin ? '换号重登' : '登录授权'
  const remoteMethod = { value: 'remote_browser', label: host?.isLocal ? '本机弹浏览器' : '对方电脑弹浏览器' }
  const methods = account?.provider === 'codex' ? [...codexMethods, remoteMethod]
    : account && remoteBrowserProviders.has(account.provider) ? [{ value: 'default', label: '默认授权' }, remoteMethod] : undefined
  const authorizationButtons = (url: string) => <div className="auth-link-actions">
    <a className="btn btn-sm btn-primary" href={url} target="_blank" rel="noopener noreferrer">在当前电脑浏览器打开</a>
    {host && !host.isLocal && <CdsButton tone="secondary" size="sm" disabled={remoteOpen.busy || host.status !== 'online'} onClick={() => void remoteOpen.run(async () => {
      const result = await api<OpenUrlResult>(`/api/hosts/${idPath(host.id)}/open-url`, { method: 'POST', body: { url } })
      if (!result.ok) throw new Error(result.detail || '目标主机未能打开默认浏览器。')
      notify('已在目标主机拉起浏览器', 'success')
    })}>在对方电脑弹出浏览器</CdsButton>}
  </div>
  const submit = (options: LoginOptions) => {
    setError('')
    setRequestId(undefined)
    setAlreadyPending(false)
    setSubmission(options)
  }
  useEffect(() => { if (log.current) log.current.scrollTop = log.current.scrollHeight }, [activity])
  return <Dialog title={title} detail={account ? formatAccountOption(account, host ?? hostOriginFor(mesh.state.hosts, account.hostId)) : '账号已移除'}
    onClose={onClose} wide={account?.provider === 'codex' && action === 'login'}>
    <section className="form-stack">
      {!submission && action === 'login' && <div className="form-stack auth-options">
        {methods && <SegmentedControl label="授权方式" items={methods} value={method} onChange={value => setMethod(value as LoginMethod)} />}
        {canRelogin && <SegmentedControl label="账号操作" items={loginIntents} value={relogin ? 'switch' : 'direct'} onChange={value => setRelogin(value === 'switch')} />}
        {method === 'browser' && <p className="notice">请在 Hub 所在的主控电脑浏览器中完成厂商授权。</p>}
        {method === 'remote_browser' && <p className="notice">将在目标主机桌面上直接拉起系统默认浏览器，请前往该电脑点确认完成授权。</p>}
        {canRelogin && relogin && <p className="notice">将先注销目标主机上该 CLI 槽位的当前账号。共享槽位的账号会同步更新。请在厂商页面选择要切换到的账号。</p>}
      </div>}
      {!submission && action === 'logout' && <p className="notice">注销目标主机上该 CLI 槽位的当前账号。共享该登录槽位的账号会同步退出。</p>}
      {submission && <div className="auth-state"><KeyRound size={18} />{status ? <Badge dot tone={status[1]}>{status[0]}</Badge> : error ? <Badge dot tone="red">请求失败</Badge> : <Badge dot tone="blue">等待主机响应</Badge>}</div>}
      {error && <p className="notice error-notice">{error}</p>}
      {!error && alreadyPending && !status && <p className="notice">该账号已有授权请求。若设备码在打开窗口前已发出，窗口中可能没有这条消息。</p>}
      {!status && mesh.connection !== 'online' && <p className="notice">实时连接已中断，恢复后可刷新登录态。</p>}
      {!status && (link || codeValue) && <div className="device-card">{codeValue && <><span>设备授权码</span><strong className="device-code mono">{codeValue}</strong><CopyButton value={codeValue} label="复制设备码" notify={notify} className="btn btn-sm btn-secondary" /></>}
        {link && authorizationButtons(link)}</div>}
      {loginLink && callback && <div className="auth-relay-card">
        <strong>{host?.isLocal ? '本机回调已就绪' : '已建立跨机回调中继'}</strong>
        <p><code className="tnum">localhost:{callback.port}</code>{host && <> → {hostOriginBadge(host)}</>}。请在主控电脑浏览器中打开授权，完成后目标主机会自动登录。</p>
        {authorizationButtons(loginLink)}
      </div>}
      {callback?.relayReady === false && <div className="auth-relay-card" data-unavailable="true">
        <p>{callback.error ?? '回调中继不可用。'}</p>
        {account?.provider === 'codex' && <CdsButton size="sm" tone="secondary" onClick={() => submit({ method: 'device' })}>改用设备码授权</CdsButton>}
      </div>}
      {submission && <div className="auth-log" ref={log} aria-label="授权进度" tabIndex={0}>
        {logs.length ? logs.map((event, index) => <p key={index}>{translateDetail(event.message)}</p>) : <p className="mute">{status ? '授权请求已结束。' : '等待授权进度…'}</p>}
        {activity?.result?.detail && <p>{translateDetail(activity.result.detail)}</p>}
      </div>}
      <div className="form-footer">
        <CdsButton tone="ghost" onClick={onClose}>{status ? '完成' : submission ? '关闭窗口' : '取消'}</CdsButton>
        {!submission && action === 'login' && <CdsButton tone="primary" disabled={mesh.connection !== 'online'} onClick={() => submit({ method, relogin: canRelogin && relogin })}>
          {canRelogin && relogin ? '注销并开始授权' : '开始授权'}
        </CdsButton>}
        {!submission && action === 'logout' && <CdsButton tone="primary" disabled={mesh.connection !== 'online'} onClick={() => submit({})}>确认注销</CdsButton>}
      </div>
    </section>
  </Dialog>
}

export function InstallDialog({ mesh, host, provider, onClose, notify, onInstalled }: { mesh: Mesh; host: HostNode; provider: ProviderId; onClose: () => void; notify: Notify; onInstalled?: () => void }) {
  const [requestId, setRequestId] = useState<string>()
  const [error, setError] = useState('')
  const log = useRef<HTMLDivElement>(null)
  const { api } = mesh
  useEffect(() => {
    const abort = new AbortController()
    void api<{ requestId: string }>(`/api/hosts/${idPath(host.id)}/install-provider`, { method: 'POST', body: { provider }, signal: abort.signal }).then(result => {
      if (!abort.signal.aborted) setRequestId(result.requestId)
    }).catch(reason => {
      if (abort.signal.aborted) return
      const message = reason instanceof Error ? reason.message : '发起一键安装失败。'
      setError(message); notify(message, 'error')
    })
    return () => abort.abort()
  }, [api, host.id, provider, notify])
  const activity = requestId ? mesh.state.installs[requestId] : undefined
  const done = activity?.result
  useEffect(() => { if (log.current) log.current.scrollTop = log.current.scrollHeight }, [activity])
  useEffect(() => { if (done?.ok) onInstalled?.() }, [done?.ok, onInstalled])
  return <Dialog title={`一键安装 ${providers[provider].name}`} detail={`目标主机：${host.name} (${host.primaryIp || host.hostname})`} onClose={onClose}>
    <section className="form-stack">
      <div className="auth-state"><Download size={18} />{done ? <Badge dot tone={done.ok ? 'green' : 'red'}>{done.ok ? '安装完成并已重检' : '安装失败'}</Badge> : error ? <Badge dot tone="red">请求失败</Badge> : <Badge dot tone="blue">正在远程安装中…</Badge>}</div>
      {error && <p className="notice error-notice">{error}</p>}
      <div className="auth-log mono" ref={log} aria-label="安装日志" tabIndex={0}>
        {activity?.logs.length ? activity.logs.map((line, index) => <p key={index}>{line}</p>) : <p className="mute">{done ? '安装任务已结束。' : '等待目标主机返回安装日志…'}</p>}
        {done?.detail && <p>{done.detail}</p>}
      </div>
      <div className="form-footer"><CdsButton tone="primary" onClick={onClose}>{done ? '完成' : '后台继续'}</CdsButton></div>
    </section>
  </Dialog>
}

function Detection({ host, provider, account, onInstall }: { host: HostNode; provider: ProviderId; account?: AgentAccount; onInstall?: () => void }) {
  const detected = host.detectedProviders.find(entry => entry.provider === provider)
  const label = detected ? detected.installed ? detected.version || '可用' : '未安装' : '未探测'
  const auth = detected?.installed && detected.authStatus ? authStatuses[detected.authStatus] : undefined
  const canInstall = !detected?.installed && providers[provider].remoteInstallable && onInstall
  return <li className="detect-row"><span className="detect-host"><span className="cds-dot" data-kind={host.status === 'online' ? 'ready' : 'idle'} /><span className="detect-host-copy">
    {detected?.accountLabel ? <AccountDisplay account={{ ...account, provider, accountLabel: detected.accountLabel }} host={host} /> : <span className="tnum">{hostOriginBadge(host)}</span>}
  </span></span>
    <span className="detect-right">{auth && <Badge tone={auth[1]} dot>{auth[0]}</Badge>}<span className={`detect-version mono${detected?.installed ? '' : ' mute'}`} title={label}>{label}</span>
      {canInstall && <CdsButton size="xs" tone="ghost" icon={<Download size={11} />} onClick={onInstall}>一键安装</CdsButton>}</span></li>
}

export function Accounts({ mesh, notify, focusHostId }: { mesh: Mesh; notify: Notify; focusHostId?: string }) {
  const [editor, setEditor] = useState<AccountFormMode>()
  const [auth, setAuth] = useState<{ id: string; action: AuthAction; relogin?: boolean }>()
  const [installing, setInstalling] = useState<{ host: HostNode; provider: ProviderId }>()
  const [removing, setRemoving] = useState<AgentAccount>()
  const [onlyFocusedHost, setOnlyFocusedHost] = useState(true)
  const pageRef = useRef<HTMLDivElement>(null)
  const hosts = mesh.state.hosts.filter(host => host.status === 'online')
  useEffect(() => {
    if (!focusHostId) return
    const target = pageRef.current?.querySelector<HTMLElement>('[data-focus-host="true"]')
    target?.scrollIntoView({ block: 'center', behavior: 'smooth' })
  }, [focusHostId, mesh.state.accounts.length])
  useEffect(() => { setOnlyFocusedHost(true) }, [focusHostId])
  const startAuth = (id: string, action: AuthAction, relogin?: boolean) => {
    if (mesh.connection !== 'online') { notify('实时连接尚未建立，请在连接恢复后重试。', 'error'); return }
    setAuth({ id, action, relogin })
  }
  const focusedProviderIds = focusHostId && onlyFocusedHost
    ? providerIds.filter(provider => mesh.state.accounts.some(account => account.hostId === focusHostId && account.provider === provider))
    : providerIds
  return <div className="page" ref={pageRef}>
    <header className="page-head">
      <div className="page-head-copy">
        <span className="page-eyebrow">Provider matrix</span>
        <h1>多厂商账号与授权</h1>
        <p>查看各主机的 CLI 安装与登录状态，使用设备码或主控浏览器为远程账号授权。</p>
      </div>
      <div className="page-actions">
        <Badge dot tone={hosts.length ? 'green' : 'neutral'}>{hosts.length} 台在线主机</Badge>
        <CdsButton tone="primary" icon={<Plus size={15} />} onClick={() => setEditor({})}>添加厂商账号</CdsButton>
      </div>
    </header>

    {focusHostId && <div className="notice focus-filter-notice">
      <KeyRound size={13} />
      <span className="focus-filter-text">已定位到该来宾主机的账号：{hostOriginBadge(mesh.state.hosts.find(host => host.id === focusHostId), true)}。请点击「登录授权」完成 Codex 登录。</span>
      <CdsButton size="xs" tone="ghost" onClick={() => setOnlyFocusedHost(value => !value)}>
        {onlyFocusedHost ? '显示全部主机账号' : '仅看该虚拟主机'}
      </CdsButton>
    </div>}

    <div className="provider-grid">{focusedProviderIds.map(provider => {
      const meta = providers[provider]
      const providerAccounts = mesh.state.accounts.filter(account => account.provider === provider)
      const accounts = focusHostId && onlyFocusedHost ? providerAccounts.filter(account => account.hostId === focusHostId) : providerAccounts
      const visibleHosts = focusHostId && onlyFocusedHost ? hosts.filter(host => host.id === focusHostId) : hosts
      const installedOn = visibleHosts.filter(host => host.detectedProviders.find(entry => entry.provider === provider)?.installed === true).length
      const missing = visibleHosts.some(host => host.detectedProviders.find(entry => entry.provider === provider)?.installed !== true)
      return <section className="panel provider-card" key={provider}>
        <header className="provider-card-head">
          <ProviderMark provider={provider} />
          <div className="provider-card-title"><h2>{meta.name}</h2><span>{accounts.length} 个账号 · 在线安装 {installedOn}/{visibleHosts.length}</span></div>
          <button className="icon-btn" type="button" onClick={() => setEditor({ provider })} aria-label={`添加 ${meta.name} 账号`} title="添加账号"><Plus size={16} /></button>
        </header>
        <div className="detect-list"><h3><TerminalSquare size={12} />在线主机实时探测</h3>{visibleHosts.length ? <ul>{visibleHosts.map(host => <Detection key={host.id} host={host} provider={provider}
          account={providerAccounts.find(account => account.hostId === host.id && account.useDefaultHome)} onInstall={meta.remoteInstallable ? () => setInstalling({ host, provider }) : undefined} />)}</ul> : <p className="mute">暂无在线主机，接入节点后将实时探测安装与登录态。</p>}
          {meta.install && missing && (meta.remoteInstallable
            ? <div className="install-command"><code>{meta.install}</code><CopyButton value={meta.install} label="复制" notify={notify} className="btn btn-xs btn-ghost" /></div>
            : <p className="notice">{meta.install}</p>)}
        </div>
        <div className="account-list">{accounts.length ? accounts.map(account => {
          const host = mesh.state.hosts.find(item => item.id === account.hostId)
          const [state, tone] = authStatuses[account.authStatus]
          const sessionActions = authorized(account.authStatus) && CLI_SESSION_LOGOUT.some(id => id === provider)
          const offline = host?.status !== 'online'
          return <article className="account-row" data-focus-host={account.hostId === focusHostId ? 'true' : undefined} key={account.id}>
            <div className="account-line"><UserRound size={13} className="mute" />
              <AccountDisplay account={account} host={host ?? hostOriginFor(mesh.state.hosts, account.hostId)} includeLocalIp />
              <Badge tone={tone} dot>{state}</Badge>
              {!!account.availableModels?.length && <Badge tone="blue">已同步 {account.availableModels.length} 个模型</Badge>}</div>
            <p>{account.useDefaultHome ? '默认登录态' : '隔离槽位'} <b>·</b> {sandboxModes[account.sandboxMode]}</p>
            <div className="account-actions">
              <CdsButton size="xs" tone="ghost" icon={<KeyRound size={12} />} disabled={offline} onClick={() => startAuth(account.id, 'login')}>登录授权</CdsButton>
              <CdsButton size="xs" tone="ghost" icon={<RefreshCw size={12} />} disabled={offline} onClick={() => startAuth(account.id, 'check-auth')}>刷新登录态</CdsButton>
              {sessionActions && <>
                <CdsButton size="xs" tone="secondary" disabled={offline || account.authStatus === 'api_key_ready'} title={account.authStatus === 'api_key_ready' ? '请在目标主机调整环境变量' : undefined}
                  onClick={() => startAuth(account.id, 'login', true)}>换号重登</CdsButton>
                <CdsButton size="xs" tone="ghost" icon={<LogOut size={12} />} disabled={offline || account.authStatus === 'api_key_ready'}
                  onClick={() => startAuth(account.id, 'logout')}>注销退出</CdsButton>
              </>}
              <button className="icon-btn" type="button" onClick={() => setEditor({ account })} aria-label={`编辑 ${account.name}`} title="编辑账号"><Settings2 size={13} /></button>
              <button className="icon-btn danger" type="button" onClick={() => setRemoving(account)} aria-label={`删除 ${account.name}`} title="删除账号"><Trash2 size={13} /></button>
            </div>
            {account.authDetail && <details className="auth-detail"><summary><CircleHelp size={11} /> 授权详情</summary>{translateDetail(account.authDetail)}</details>}
          </article>
        }) : <p className="account-empty"><Shield size={13} />未配置账号</p>}</div>
      </section>
    })}</div>

    {focusHostId && onlyFocusedHost && !focusedProviderIds.length && <Empty icon={<Shield size={26} />} title="该虚拟主机下暂无账号"
      detail="点击上方「显示全部主机账号」查看其他主机，或先为该来宾主机添加厂商账号。" />}
    {!providerIds.length && <Empty icon={<TerminalSquare size={26} />} title="暂无厂商" detail="请联系维护者检查厂商注册表。" />}
    {editor && <AccountForm mesh={mesh} mode={editor} onClose={() => setEditor(undefined)} notify={notify} />}
    {auth && <LoginDialog mesh={mesh} id={auth.id} action={auth.action} initialRelogin={auth.relogin} onClose={() => setAuth(undefined)} notify={notify} />}
    {installing && <InstallDialog mesh={mesh} host={installing.host} provider={installing.provider} onClose={() => setInstalling(undefined)} notify={notify} />}
    {removing && <Confirm title="删除厂商账号" detail={`删除「${removing.name}」的调度配置。目标主机上的登录数据会保留。`} label="删除账号" onClose={() => setRemoving(undefined)} notify={notify} action={async () => {
      await mesh.api(`/api/accounts/${idPath(removing.id)}`, { method: 'DELETE' }); mesh.dropAccount(removing.id); setRemoving(undefined); notify('账号已删除。', 'success')
    }} />}
  </div>
}
