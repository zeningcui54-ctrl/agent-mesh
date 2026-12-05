import type { AgentAccount, AuthStatus, HostNode, ProviderId, Room, SandboxMode, WorkerDispatch } from '@agent-mesh/shared'

export const providers = {
  codex: { name: 'OpenAI Codex', short: 'Codex', initials: 'CX', color: '#5f8f7a', install: 'npm i -g @openai/codex', remoteInstallable: true },
  antigravity: { name: 'Google Antigravity', short: 'Antigravity', initials: 'AG', color: '#c08a5a', install: '安装 Google Antigravity 后在终端运行 agy 登录', remoteInstallable: false },
  gemini: { name: 'Google Gemini', short: 'Gemini', initials: 'GE', color: '#6a8caf', install: 'npm i -g @google/gemini-cli', remoteInstallable: true },
  opencode: { name: 'OpenCode', short: 'OpenCode', initials: 'OC', color: '#8a8f6e', install: 'npm i -g opencode-ai', remoteInstallable: true },
  codebuddy: { name: 'WorkBuddy / CodeBuddy', short: 'CodeBuddy', initials: 'CB', color: '#6f9a8d', install: 'npm i -g @tencent-ai/codebuddy-code', remoteInstallable: true },
  qwen: { name: '阿里 Qwen Code', short: 'Qwen', initials: 'QW', color: '#9a7f52', install: 'npm i -g @qwen-code/qwen-code', remoteInstallable: true },
  kimi: { name: 'Kimi CLI', short: 'Kimi', initials: 'KI', color: '#b07a52', install: 'uv tool install --python 3.13 kimi-cli==0.88', remoteInstallable: true },
  copilot: { name: 'GitHub Copilot', short: 'Copilot', initials: 'CP', color: '#6e879c', install: 'npm i -g @github/copilot', remoteInstallable: true },
  cursor: { name: 'Cursor', short: 'Cursor', initials: 'CR', color: '#7f9468', install: 'cursor-agent（见官网安装）', remoteInstallable: false },
  'openai-compat': { name: 'OpenAI 兼容直连', short: '兼容直连', initials: 'API', color: '#8b7f74', install: '', remoteInstallable: false },
  'custom-cli': { name: '自定义 CLI', short: '自定义', initials: 'CLI', color: '#a1748a', install: '', remoteInstallable: false },
} satisfies Record<ProviderId, { name: string; short: string; initials: string; color: string; install: string; remoteInstallable: boolean }>

/** The nine CLI families surfaced per LAN address on the radar. */
export const cliProviders = (Object.keys(providers) as ProviderId[]).filter(id => providers[id].install)

export type ModelOption = { value: string; label: string }

/** Common models per provider, shown as presets in every model picker. */
export const providerModels: Record<ProviderId, readonly ModelOption[]> = {
  codex: [
    { value: 'gpt-6.2-sol', label: 'GPT-6.2 Sol' },
    { value: 'gpt-6.2-astra', label: 'GPT-6.2 Astra' },
    { value: 'gpt-6.1-terra', label: 'GPT-6.1 Terra' },
    { value: 'gpt-6.1-sol', label: 'GPT-6.1 Sol' },
    { value: 'gpt-6-astra', label: 'GPT-6 Astra' },
    { value: 'gpt-6-sol', label: 'GPT-6 Sol' },
    { value: 'gpt-6-luna', label: 'GPT-6 Luna' },
    { value: 'gpt-5.6-sol', label: 'GPT-5.6 Sol' },
    { value: 'gpt-5.6-terra', label: 'GPT-5.6 Terra' },
    { value: 'gpt-5.6-luna', label: 'GPT-5.6 Luna' },
  ],
  codebuddy: [
    { value: 'deepseek-v4.1-flash', label: 'DeepSeek V4.1 Flash' }, { value: 'deepseek-v4', label: 'DeepSeek V4' },
    { value: 'glm-5.4', label: 'GLM 5.4' }, { value: 'kimi-k2.5', label: 'Kimi K2.5' }, { value: 'hunyuan-t1', label: 'Hunyuan T1' },
  ],
  antigravity: [
    { value: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon XHigh' }, { value: 'gemini-4-neon-high', label: 'Gemini 4 Neon High' },
    { value: 'gemini-4-neon-medium', label: 'Gemini 4 Neon Medium' }, { value: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen High' },
    { value: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon High' }, { value: 'gemini-3.8-flash-high', label: 'Gemini 3.8 Flash High' },
    { value: 'gpt-oss-120b-medium', label: 'GPT-OSS 120B Medium' },
  ],
  gemini: [
    { value: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro' }, { value: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash' },
  ],
  opencode: [
    { value: 'opencode/big-pickle', label: 'OpenCode Big Pickle' }, { value: 'openai/gpt-5', label: 'OpenAI GPT-5' },
    { value: 'google/gemini-2.5-pro', label: 'Google Gemini 2.5 Pro' }, { value: 'deepseek/deepseek-reasoner', label: 'DeepSeek Reasoner' },
    { value: 'moonshot/kimi-k2', label: 'Kimi K2' }, { value: 'zhipu/glm-4.5', label: '智谱 GLM 4.5' },
    { value: 'github-copilot/gpt-4.1', label: 'Copilot GPT-4.1' }, { value: 'xai/grok-4', label: 'xAI Grok 4' },
  ],
  qwen: [
    { value: 'qwen3-coder-plus', label: 'Qwen3 Coder Plus' }, { value: 'qwen3-coder-flash', label: 'Qwen3 Coder Flash' },
    { value: 'qwq-plus', label: 'QwQ Plus' },
  ],
  kimi: [
    { value: 'kimi-k2.5', label: 'Kimi K2.5' }, { value: 'kimi-k2-thinking', label: 'Kimi K2 Thinking' },
    { value: 'kimi-k2-0905-preview', label: 'Kimi K2 Preview' },
  ],
  copilot: [
    { value: 'gpt-5', label: 'GPT-5' }, { value: 'gpt-4.1', label: 'GPT-4.1' }, { value: 'o4-mini', label: 'o4-mini' },
  ],
  cursor: [
    { value: 'auto', label: 'Auto' }, { value: 'gpt-5', label: 'GPT-5' }, { value: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro' },
  ],
  'openai-compat': [
    { value: 'deepseek-v4.1-flash-1017', label: 'DeepSeek V4.1 Flash 1017' },
    { value: 'deepseek-v4.1-flash-economy', label: 'DeepSeek V4.1 Flash Economy' },
    { value: 'deepseek-reasoner', label: 'DeepSeek Reasoner' }, { value: 'deepseek-chat', label: 'DeepSeek Chat' },
    { value: 'glm-4.5', label: '智谱 GLM 4.5' }, { value: 'kimi-k2-0905-preview', label: 'Kimi K2' },
    { value: 'qwen3-coder-plus', label: 'Qwen3 Coder Plus' },
  ],
  'custom-cli': [],
}

export const openCodePresets = [
  { name: 'OpenCode 官方订阅', prefix: 'opencode/', hint: 'opencode/big-pickle' },
  { name: 'OpenAI (ChatGPT)', prefix: 'openai/', hint: 'openai/gpt-5' },
  { name: 'Google Gemini', prefix: 'google/', hint: 'google/gemini-2.5-pro' },
  { name: 'DeepSeek', prefix: 'deepseek/', hint: 'deepseek/deepseek-reasoner' },
  { name: 'Kimi (Moonshot)', prefix: 'moonshot/', hint: 'moonshot/kimi-k2' },
  { name: '智谱 GLM', prefix: 'zhipu/', hint: 'zhipu/glm-4.5' },
  { name: 'GitHub Copilot', prefix: 'github-copilot/', hint: 'github-copilot/gpt-4.1' },
  { name: 'xAI Grok', prefix: 'xai/', hint: 'xai/grok-4' },
]

import type { ReasoningEffort } from '@agent-mesh/shared'

export const apiPresets = [
  { name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', env: 'DEEPSEEK_API_KEY' },
  { name: '智谱 GLM', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', env: 'ZHIPUAI_API_KEY' },
  { name: 'Kimi', baseUrl: 'https://api.moonshot.cn/v1', env: 'MOONSHOT_API_KEY' },
  { name: '通义千问', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', env: 'DASHSCOPE_API_KEY' },
  { name: '豆包', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', env: 'ARK_API_KEY' },
  { name: 'xAI Grok', baseUrl: 'https://api.x.ai/v1', env: 'XAI_API_KEY' },
  { name: '本地 Ollama', baseUrl: 'http://127.0.0.1:11434/v1', env: '' },
]

export const roomModes = { round_robin: '自由接力', mention_first: '@点名优先', moderator: '主持总结' } as const
export const roomStatuses: Record<Room['status'], [string, string]> = {
  running: ['运行中', 'green'], paused: ['已暂停', 'amber'], idle: ['空闲', 'neutral'],
}
export const workerStatuses: Record<WorkerDispatch['status'], [string, string]> = {
  queued: ['排队中', 'amber'], running: ['运行中', 'blue'], completed: ['已完成', 'green'], failed: ['失败', 'red'], aborted: ['已中止', 'amber'],
}
export const authStatuses: Record<AuthStatus, [string, string]> = {
  logged_in: ['已授权', 'green'], api_key_ready: ['密钥已配置', 'green'], not_logged_in: ['未授权', 'amber'], unknown: ['待检查', 'neutral'],
}
export const sandboxModes: Record<SandboxMode, string> = { 'read-only': '只读', 'workspace-write': '工作区可写（免确认）' }

const CWD_STORAGE_KEY = 'agent-mesh:last-pipeline-cwd'
const CWD_HISTORY_KEY = 'agent-mesh:cwd-history'
const CWD_HISTORY_LIMIT = 6

export const storedCwd = () => {
  try { return localStorage.getItem(CWD_STORAGE_KEY) ?? '' } catch { return '' }
}

export const readCwdHistory = () => {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(CWD_HISTORY_KEY) ?? '[]')
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string' && !!item).slice(0, CWD_HISTORY_LIMIT) : []
  } catch { return [] }
}

export const rememberCwd = (cwd: string) => {
  const path = cwd.trim()
  if (!path) return
  try {
    localStorage.setItem(CWD_STORAGE_KEY, path)
    localStorage.setItem(CWD_HISTORY_KEY, JSON.stringify([path, ...readCwdHistory().filter(item => item !== path)].slice(0, CWD_HISTORY_LIMIT)))
  } catch { /* 浏览器禁用存储时忽略。 */ }
}

export const reasoningEfforts: Record<ReasoningEffort, string> = { low: '低 · low', medium: '中 · medium', high: '高 · high', xhigh: '极高 · xhigh' }
export const rolePresets = {
  架构师: '你是架构师。关注接口边界、数据一致性、可演进性和交付成本，给出可验证的技术方案。',
  挑刺评审: '你是挑刺评审。反查前提、异常路径和回归风险，明确指出证据缺口，给出可复现的验收方法。',
  产品经理: '你是产品经理。围绕用户场景澄清目标、优先级和验收标准，说明各方案对交付的影响。',
  务实工程师: '你是务实工程师。提出可实施的步骤和最小改动，明确关键边界、风险与测试。',
  主持人: '你是主持人。追踪分歧和待决事项，邀请合适的成员发言，在达成共识时给出总结。',
}

export const hostLabel = (host?: { label?: string; name?: string }) => host?.label || host?.name || '未知主机'

export type HostOrigin = Partial<Pick<HostNode, 'id' | 'isLocal' | 'label' | 'name' | 'primaryIp' | 'ips'>>
export type DisplayAccount = Partial<Pick<AgentAccount, 'name' | 'provider' | 'model' | 'accountLabel'>> & { reasoningEffort?: ReasoningEffort }

const hostIp = (host?: HostOrigin) => host?.primaryIp || host?.ips?.[0]
const originPrefix = (host?: HostOrigin) => host?.isLocal ? '本机' : hostIp(host) || (host ? '远程' : '未知主机')

export function hostOriginBadge(host?: HostOrigin, includeLocalIp = false) {
  const origin = originPrefix(host)
  const badge = host?.isLocal && includeLocalIp ? `${origin}（${host.primaryIp || '127.0.0.1'}）` : origin
  const name = host?.label || (!host?.isLocal ? host?.name : undefined)
  return name && name !== origin ? `${badge} · ${name}` : badge
}

export function hostOriginGroup(host?: HostOrigin) {
  if (!host) return '未知主机'
  if (host.isLocal) return hostOriginBadge({ ...host, label: undefined }, true)
  const ip = hostIp(host)
  const name = host.label || host.name
  return `远程主机${ip ? ` · ${ip}` : ''}${name && name !== ip ? `（${name}）` : ''}`
}

export function hostOriginFor(hosts: HostNode[], id?: string, snapshot?: Pick<HostOrigin, 'name' | 'primaryIp'>): HostOrigin | undefined {
  const host = hosts.find(item => item.id === id)
  if (host) return !hostIp(host) && snapshot?.primaryIp ? { ...host, primaryIp: snapshot.primaryIp } : host
  if (id || snapshot?.primaryIp || snapshot?.name) return { ...snapshot, id, isLocal: id === 'local' }
}

export const accountModel = (model?: string) => model?.trim() || '默认模型'
export const accountProduct = (provider?: ProviderId) => provider ? providers[provider].name : '未知产品'

export function accountIdentity(account: DisplayAccount, host?: HostOrigin) {
  const { name, provider, accountLabel } = account
  if (!accountLabel) return name || '未识别账号'
  if (!provider || !name || name === accountLabel) return accountLabel
  const automaticNames = host?.isLocal ? [`local-${provider}`] : [host?.label, host?.name, host?.id].flatMap(value => {
    const slug = value?.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/gu, '').slice(0, 115)
    return slug ? [`${slug}-${provider}`] : []
  })
  const auto = automaticNames.some(base => name === base || (!host?.isLocal && name.startsWith(`${base}-`) && /^\d+$/u.test(name.slice(base.length + 1))))
  return auto ? accountLabel : `${accountLabel} · ${name}`
}

export function formatAccountOption(account: DisplayAccount, host?: HostOrigin) {
  return `[${originPrefix(host)}] ${accountProduct(account.provider)} · ${accountModel(account.model)} · ${accountIdentity(account, host)}`
}

export const localHostsFirst = (hosts: HostNode[]) => hosts.toSorted((a, b) => Number(b.isLocal) - Number(a.isLocal))

export function groupAccountsByHost(accounts: AgentAccount[], hosts: HostNode[]) {
  const byHost = new Map<string, AgentAccount[]>()
  for (const account of accounts) {
    const group = byHost.get(account.hostId)
    if (group) group.push(account)
    else byHost.set(account.hostId, [account])
  }
  const ids = new Set([...hosts.map(host => host.id), ...byHost.keys()])
  return [...ids].flatMap(id => {
    const group = byHost.get(id)
    return group ? [{ id, host: hostOriginFor(hosts, id), accounts: group }] : []
  }).sort((a, b) => Number(!!b.host?.isLocal) - Number(!!a.host?.isLocal))
}

export const presetHostTags = ['主控机', 'Win11虚拟机', '备用电脑', 'Plus副号', '高性能主机']
export const idPath = (id: string) => encodeURIComponent(id)
export const duration = (ms: number) => ms < 1000 ? `${ms} 毫秒` : `${(ms / 1000).toFixed(1)} 秒`
const timeFormat = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
const dateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short', hour12: false })
export const clockTime = (date: string) => Number.isFinite(Date.parse(date)) ? timeFormat.format(new Date(date)) : '—'
export const dateTime = (date: string) => Number.isFinite(Date.parse(date)) ? dateFormat.format(new Date(date)) : '—'
