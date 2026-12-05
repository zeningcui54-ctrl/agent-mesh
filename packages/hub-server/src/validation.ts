import { PROVIDERS, REASONING_EFFORTS, type AgentAccount, type ApiConfig, type CustomCliConfig, type HostNode, type LoginOptions, type PipelineConfig, type ReasoningEffort, type Room, type RoomMemberOverride, type RoomMode, type SandboxMode, type VmCreateOptions, type VmIsolationProfile, type VmPackId } from '@agent-mesh/shared'
import { isInstallDistroName, isValidTemplateName, normalizeVmName, validateBrowserUrl, validateIsolationProfile, validatePacks, validateProxyUrl } from '@agent-mesh/node-agent'
import { HttpError } from './errors.js'

export const badRequest = (message: string): never => { throw new HttpError(400, message) }

export function loginOptions(value: unknown): LoginOptions {
  const { relogin, method } = value === undefined ? {} : record(value)
  if (relogin !== undefined && typeof relogin !== 'boolean') return badRequest('relogin must be a boolean')
  if (method !== undefined && method !== 'default' && method !== 'device' && method !== 'browser' && method !== 'remote_browser') return badRequest('Unsupported login method')
  return { relogin, method }
}

export function record(value: unknown, field = 'Request body'): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return badRequest(`${field} must be an object`)
  return value as Record<string, unknown>
}

export function text(value: unknown, field: string, maxLength = 8192): string {
  if (typeof value !== 'string' || !value.trim() || value.length > maxLength || value.includes('\0')) return badRequest(`${field} must be a nonempty string of at most ${maxLength} characters`)
  return value
}

export function optionalText(value: unknown, field: string, maxLength?: number) {
  return value === undefined || value === null ? undefined : text(value, field, maxLength)
}

/** Lenient normalisation for node registrations and peer adverts. */
export function normalizeTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const tags: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const tag = item.trim()
    if (!tag || tag.length > 32 || tags.includes(tag)) continue
    tags.push(tag)
    if (tags.length >= 12) break
  }
  return tags
}

/** Strict parser for the operator-facing PATCH /api/hosts/:id endpoint. */
export function parseTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) return badRequest('tags must be an array of strings')
  if (raw.length > 12) return badRequest('tags must contain at most 12 entries')
  const tags: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') return badRequest('tags must contain strings')
    const tag = item.trim()
    if (!tag) continue
    if (tag.length > 32) return badRequest('each tag must be at most 32 characters')
    if (!tags.includes(tag)) tags.push(tag)
  }
  return tags
}

export function parseHostLabel(raw: unknown): string | undefined {
  if (raw === null || raw === undefined) return undefined
  if (typeof raw !== 'string') return badRequest('label must be a string or null')
  const label = raw.trim()
  if (label.length > 80) return badRequest('label must be at most 80 characters')
  if (label.includes('\0')) return badRequest('label must not contain control characters')
  return label || undefined
}

export function vmName(raw: unknown): string {
  if (typeof raw !== 'string') return badRequest('虚拟主机名称必须是字符串。')
  try { return normalizeVmName(raw) } catch (error) {
    return badRequest(error instanceof Error ? error.message : '虚拟主机名称不合法。')
  }
}

export function vmPacks(raw: unknown): VmPackId[] {
  try { return validatePacks(raw) } catch (error) {
    return badRequest(error instanceof Error ? error.message : '预装套件不合法。')
  }
}

export function vmProxyUrl(raw: unknown): string | undefined {
  if (raw !== undefined && raw !== null && typeof raw !== 'string') return badRequest('proxyUrl 必须是字符串。')
  try { return validateProxyUrl(raw as string | undefined) } catch (error) {
    return badRequest(error instanceof Error ? error.message : '代理地址不合法。')
  }
}

export function vmDistro(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined
  if (!isValidTemplateName(raw)) return badRequest('templateDistro 必须是合法的 WSL 发行版名称')
  return raw
}

/** Strict allowlist for the one-click WSL install endpoint; never accepts spaces or options. */
export function validateInstallDistro(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined
  if (!isInstallDistroName(raw)) return badRequest('distro 只允许字母、数字、点、下划线和短横线，长度 1-40。')
  return raw
}

export function vmCreateOptions(input: Record<string, unknown>): VmCreateOptions {
  const name = vmName(input.name)
  const packs = vmPacks(input.packs)
  const proxyUrl = vmProxyUrl(input.proxyUrl)
  const templateDistro = vmDistro(input.templateDistro)
  if (input.autoStart !== undefined && typeof input.autoStart !== 'boolean') return badRequest('autoStart 必须是布尔值')
  return {
    name,
    ...(templateDistro ? { templateDistro } : {}),
    ...(packs.length ? { packs } : {}),
    ...(proxyUrl ? { proxyUrl } : {}),
    autoStart: input.autoStart as boolean | undefined,
  }
}

export function vmIsolationProfile(raw: unknown): VmIsolationProfile {
  try { return validateIsolationProfile(raw) } catch (error) {
    return badRequest(error instanceof Error ? error.message : '隔离配置不合法。')
  }
}

export function vmBrowserUrl(raw: unknown): string | undefined {
  try { return validateBrowserUrl(typeof raw === 'string' ? raw : undefined) } catch (error) {
    return badRequest(error instanceof Error ? error.message : '浏览器地址不合法。')
  }
}

function sandbox(value: unknown): SandboxMode {
  if (value === 'read-only' || value === 'workspace-write') return value
  return badRequest('sandboxMode must be read-only or workspace-write')
}

function apiConfig(raw: unknown, previous?: ApiConfig): ApiConfig | undefined {
  if (raw === null) return undefined
  const input = record(raw, 'apiConfig')
  const baseUrl = text(input.baseUrl ?? previous?.baseUrl, 'apiConfig.baseUrl', 2000)
  let url: URL
  try { url = new URL(baseUrl) } catch { return badRequest('apiConfig.baseUrl must be an HTTP URL') }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) return badRequest('apiConfig.baseUrl must be an HTTP URL without credentials or fragment')
  const apiKey = Object.hasOwn(input, 'apiKey') ? optionalText(input.apiKey, 'apiConfig.apiKey') : previous?.apiKey
  const apiKeyEnv = Object.hasOwn(input, 'apiKeyEnv') ? optionalText(input.apiKeyEnv, 'apiConfig.apiKeyEnv', 250) : previous?.apiKeyEnv
  if (apiKeyEnv && !/^[a-z_][a-z0-9_]*$/iu.test(apiKeyEnv)) return badRequest('apiConfig.apiKeyEnv must be an environment variable name')
  return { baseUrl, apiKey, apiKeyEnv }
}

function customConfig(raw: unknown, previous?: CustomCliConfig): CustomCliConfig | undefined {
  if (raw === null) return undefined
  const input = record(raw, 'customCliConfig')
  const command = text(input.command ?? previous?.command, 'customCliConfig.command', 2048)
  let args = previous?.args
  if (input.args === null) args = undefined
  if (input.args !== undefined && input.args !== null) {
    if (!Array.isArray(input.args) || !input.args.every(value => typeof value === 'string' && !value.includes('\0'))) return badRequest('customCliConfig.args must contain strings')
    args = input.args
  }
  let env = previous?.env
  if (input.env === null) env = undefined
  if (input.env !== undefined && input.env !== null) {
    const entries = Object.entries(record(input.env, 'customCliConfig.env'))
    if (!entries.every(([key, value]) => /^[a-z_][a-z0-9_]*$/iu.test(key) && typeof value === 'string' && !value.includes('\0'))) return badRequest('customCliConfig.env must contain valid environment variable names and string values')
    env = Object.fromEntries(entries) as Record<string, string>
  }
  let sandboxValues = previous?.sandboxValues
  if (input.sandboxValues === null) sandboxValues = undefined
  if (input.sandboxValues !== undefined && input.sandboxValues !== null) {
    const values = record(input.sandboxValues, 'customCliConfig.sandboxValues')
    sandboxValues = { 'read-only': text(values['read-only'], 'read-only custom mode'), 'workspace-write': text(values['workspace-write'], 'workspace-write custom mode') }
  }
  const operatorAuthorized = input.operatorAuthorized ?? previous?.operatorAuthorized
  if (operatorAuthorized !== undefined && typeof operatorAuthorized !== 'boolean') return badRequest('customCliConfig.operatorAuthorized must be a boolean')
  return { command, args, env, sandboxValues, operatorAuthorized }
}

export function publicAccount(account: AgentAccount): AgentAccount {
  return {
    ...account,
    apiConfig: account.apiConfig && { ...account.apiConfig, apiKey: undefined },
    customCliConfig: account.customCliConfig && { ...account.customCliConfig, env: undefined },
  }
}

function match<T extends { id: string; name: string }>(items: T[], value: string, kind: string) {
  const exact = items.find(item => item.id === value)
  if (exact) return exact
  const matches = items.filter(item => item.name.toLowerCase() === value.toLowerCase())
  if (matches.length > 1) throw new HttpError(409, `Ambiguous ${kind} name; specify an ID`)
  if (!matches[0]) throw new HttpError(404, `${kind} not found`)
  return matches[0]
}

export function findAccount(accounts: AgentAccount[], value: string, host?: HostNode) {
  return match(host ? accounts.filter(account => account.hostId === host.id) : accounts, value, 'Account')
}

export function findHost(hosts: HostNode[], value: string) { return match(hosts, value, 'Host') }

export function accountConfig(input: Record<string, unknown>, hosts: HostNode[], previous?: AgentAccount) {
  const hostReference = input.hostId ?? input.host
  const host = hostReference !== undefined ? findHost(hosts, text(hostReference, 'host'))
    : previous ? findHost(hosts, previous.hostId) : hosts.find(item => item.isLocal) ?? (hosts.length === 1 ? hosts[0] : undefined)
  if (!host) return badRequest('Select the host for this account')
  const provider = input.provider ?? previous?.provider
  if (!PROVIDERS.some(known => known === provider)) return badRequest('Unsupported provider')
  const name = text(input.name ?? previous?.name, 'name', 150).trim()
  const overrides = placement(input, true)
  const config = {
    ...previous,
    hostId: host.id, provider: provider as AgentAccount['provider'], name,
    sandboxMode: previous?.sandboxMode ?? 'read-only' as const, ...overrides,
    profileDir: Object.hasOwn(input, 'profileDir') ? optionalText(input.profileDir, 'profileDir', 4096) : previous?.profileDir,
    useDefaultHome: input.useDefaultHome ?? (Object.hasOwn(input, 'profileDir') ? !input.profileDir : previous?.useDefaultHome ?? true),
    apiConfig: Object.hasOwn(input, 'apiConfig') ? apiConfig(input.apiConfig, previous?.apiConfig) : previous?.apiConfig,
    customCliConfig: Object.hasOwn(input, 'customCliConfig') ? customConfig(input.customCliConfig, previous?.customCliConfig) : previous?.customCliConfig,
  }
  if (typeof config.useDefaultHome !== 'boolean') return badRequest('useDefaultHome must be a boolean')
  if (!config.useDefaultHome && !config.profileDir) return badRequest('Isolated accounts require profileDir')
  return { ...config, useDefaultHome: config.useDefaultHome }
}

function effort(value: unknown, field = 'reasoningEffort'): ReasoningEffort | undefined {
  if (value === undefined || value === null || value === '') return undefined
  const matched = REASONING_EFFORTS.find(known => known === value)
  return matched ?? badRequest(`${field} must be one of ${REASONING_EFFORTS.join(', ')}`)
}

export function placement(input: Record<string, unknown>, allowClear = false): Partial<RoomMemberOverride> {
  const result: Partial<RoomMemberOverride> = {}
  for (const field of ['model', 'cwd', 'rolePrompt'] as const) {
    if (Object.hasOwn(input, field) && (field !== 'rolePrompt' || allowClear)) result[field] = allowClear ? optionalText(input[field], field) : text(input[field], field)
  }
  if (Object.hasOwn(input, 'sandboxMode')) result.sandboxMode = sandbox(input.sandboxMode)
  if (Object.hasOwn(input, 'reasoningEffort')) {
    const value = effort(input.reasoningEffort)
    if (!allowClear && value === undefined) return badRequest('reasoningEffort is required when provided')
    result.reasoningEffort = value
  }
  return result
}

export function validateWorkspace(config: Partial<RoomMemberOverride>) {
  if (config.sandboxMode === 'workspace-write' && !config.cwd) badRequest('workspace-write requires cwd on the node')
}

export function pipelineConfig(input: Record<string, unknown>, accounts: AgentAccount[], previous?: PipelineConfig): PipelineConfig {
  const tier = input.tier ?? previous?.tier ?? 'standard'
  if (tier !== 'light' && tier !== 'standard' && tier !== 'max') return badRequest('Invalid pipeline tier')
  const resolve = (value: unknown, field: string) => findAccount(accounts, text(value, field)).id
  const plannerAccountId = resolve(input.plannerAccountId ?? previous?.plannerAccountId, 'plannerAccountId')
  const executors = input.executorAccountIds ?? previous?.executorAccountIds
  if (!Array.isArray(executors) || !executors.length || executors.length > 100) return badRequest('Supply between 1 and 100 executor accounts')
  const executorAccountIds = executors.map(value => resolve(value, 'executorAccountIds'))
  if (new Set(executorAccountIds).size !== executorAccountIds.length) return badRequest('Executor accounts must be distinct')
  const reviewer = Object.hasOwn(input, 'reviewerAccountId') ? input.reviewerAccountId : previous?.reviewerAccountId
  const reviewerAccountId = reviewer == null ? undefined : resolve(reviewer, 'reviewerAccountId')
  const requirePlanApproval = input.requirePlanApproval ?? previous?.requirePlanApproval ?? false
  if (typeof requirePlanApproval !== 'boolean') return badRequest('requirePlanApproval must be a boolean')
  const inheritedRounds = previous?.tier === tier ? previous.maxReworkRounds : undefined
  const maxReworkRounds = input.maxReworkRounds ?? inheritedRounds ?? (tier === 'max' ? 3 : tier === 'standard' ? 2 : 0)
  if (typeof maxReworkRounds !== 'number' || !Number.isInteger(maxReworkRounds) || maxReworkRounds < 0 || maxReworkRounds > 20) {
    return badRequest('maxReworkRounds must be an integer between 0 and 20')
  }
  const executorSandboxMode = sandbox(input.executorSandboxMode ?? previous?.executorSandboxMode ?? 'read-only')
  const optional = (field: 'cwd' | 'plannerPrompt' | 'executorPrompt' | 'reviewerPrompt', max?: number) =>
    Object.hasOwn(input, field) ? optionalText(input[field], field, max)?.trim() : previous?.[field]
  const cwd = optional('cwd', 4096)
  let hostCwds: Record<string, string> | undefined = previous?.hostCwds
  if (Object.hasOwn(input, 'hostCwds')) {
    hostCwds = undefined
    const value = input.hostCwds
    if (value !== null && value !== undefined) {
      const entries: [string, string][] = []
      for (const [key, raw] of Object.entries(record(value, 'hostCwds'))) {
        const hostId = key.trim()
        if (!hostId || hostId.length > 150) return badRequest('hostCwds keys must be valid host ids')
        const mapped = optionalText(raw, 'hostCwds', 4096)?.trim()
        if (mapped) entries.push([hostId, mapped])
      }
      hostCwds = entries.length ? Object.fromEntries(entries) : undefined
    }
  }
  if (executorSandboxMode === 'workspace-write') {
    for (const id of executorAccountIds) {
      const account = findAccount(accounts, id)
      if (!Boolean(hostCwds?.[account.hostId] || cwd)) return badRequest('workspace-write requires cwd on the node')
    }
  }
  const roleModel = (field: 'plannerModel' | 'reviewerModel') =>
    Object.hasOwn(input, field) ? optionalText(input[field], field, 200)?.trim() : previous?.[field]
  const roleEffort = (field: 'plannerEffort' | 'reviewerEffort') =>
    Object.hasOwn(input, field) ? effort(input[field], field) : previous?.[field]
  const plannerModel = roleModel('plannerModel')
  const reviewerModel = reviewerAccountId ? roleModel('reviewerModel') : undefined
  const plannerEffort = roleEffort('plannerEffort')
  const reviewerEffort = reviewerAccountId ? roleEffort('reviewerEffort') : undefined
  const executorOverrides = <T extends string>(
    field: 'executorModels' | 'executorEfforts',
    previousOverrides: Record<string, T> | undefined,
    parse: (value: unknown, field: string) => T | undefined,
  ): Record<string, T> | undefined => {
    if (!Object.hasOwn(input, field)) {
      const inherited = Object.entries(previousOverrides ?? {}).filter(([id]) => executorAccountIds.includes(id))
      return inherited.length ? Object.fromEntries(inherited) : undefined
    }
    const overrides = input[field]
    if (overrides === null || overrides === undefined) return undefined
    const entries: [string, T][] = []
    for (const [key, value] of Object.entries(record(overrides, field))) {
      const account = findAccount(accounts, key)
      if (!executorAccountIds.includes(account.id)) return badRequest(`${field} refers to an account that is not an executor`)
      if (value === null || value === undefined) continue
      const parsed = parse(value, field)
      if (parsed) entries.push([account.id, parsed])
    }
    return entries.length ? Object.fromEntries(entries) : undefined
  }
  const executorModels = executorOverrides('executorModels', previous?.executorModels, (value, field) => optionalText(value, field, 200)?.trim())
  const executorEfforts = executorOverrides('executorEfforts', previous?.executorEfforts, effort)
  return { tier, plannerAccountId, executorAccountIds, reviewerAccountId, requirePlanApproval, maxReworkRounds,
    cwd, hostCwds, executorSandboxMode, plannerPrompt: optional('plannerPrompt'), executorPrompt: optional('executorPrompt'), reviewerPrompt: optional('reviewerPrompt'),
    plannerModel, executorModels, reviewerModel, plannerEffort, executorEfforts, reviewerEffort }
}

function integer(value: unknown, field: string, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > max) return badRequest(`${field} must be an integer between 1 and ${max}`)
  return value
}

export function roomConfig(input: Record<string, unknown>, accounts: AgentAccount[], previous?: Room) {
  const name = text(input.name ?? previous?.name, 'name', 150).trim()
  const mode = input.mode ?? previous?.mode ?? 'round_robin'
  if (mode !== 'round_robin' && mode !== 'mention_first' && mode !== 'moderator') return badRequest('Invalid room mode')
  const members = input.memberAccountIds ?? input.members ?? previous?.memberAccountIds
  if (!Array.isArray(members) || members.length < 1 || members.length > 100) return badRequest('Supply between 1 and 100 room members')
  const memberAccountIds = [...new Set(members.map(value => findAccount(accounts, text(value, 'member')).id))]
  const moderator = input.moderatorAccountId ?? input.moderator ?? (mode === 'moderator' ? previous?.moderatorAccountId : undefined)
  const moderatorAccountId = moderator !== undefined ? findAccount(accounts, text(moderator, 'moderator')).id : mode === 'moderator' ? memberAccountIds[0] : undefined
  if (moderatorAccountId && !memberAccountIds.includes(moderatorAccountId)) return badRequest('Moderator must be a room member')
  const memberOverrides = Object.fromEntries(Object.entries(input.memberOverrides === undefined ? previous?.memberOverrides ?? {} : record(input.memberOverrides, 'memberOverrides'))
    .filter(([accountId]) => input.memberOverrides !== undefined || memberAccountIds.includes(accountId)).map(([accountId, value]) => {
      const account = findAccount(accounts, accountId)
      if (!memberAccountIds.includes(account.id)) return badRequest('An override refers to an account that is not a room member')
      const override = placement(record(value, 'member override'), true)
      validateWorkspace({ ...account, ...override })
      return [account.id, override]
    }))
  return { name, mode: mode as RoomMode, memberAccountIds, moderatorAccountId, memberOverrides,
    maxTurns: integer(input.maxTurns ?? previous?.maxTurns ?? 12, 'maxTurns', 1000),
    turnTimeoutSec: integer(input.turnTimeoutSec ?? previous?.turnTimeoutSec ?? 180, 'turnTimeoutSec', 3600),
  }
}
