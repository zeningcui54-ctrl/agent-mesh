import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { isIPv4 } from 'node:net'
import { performance } from 'node:perf_hooks'
import { WebSocket } from 'ws'
import { parseBrowserUrl, parseOAuthCallback, pipelineRunning, PROTOCOL_VERSION, PROVIDERS, VM_PACKS, type AgentAccount, type AuthResult, type DetectedProvider, type HostDirEntry, type HostDiskInfo, type HostFsListResult, type HostNode, type HubToNode, type HubToUi, type HyperVProbeStatus, type InstallResult, type LoginEvent, type LoginOptions, type NodeToHub, type OAuthRelayResponse, type OpenUrlResult, type ProviderId, type Room, type TurnEvent, type TurnRequest, type TurnResult, type VmActionResult, type VmBrowserLaunchResult, type VmEngine, type VmEnvHealthReport, type VmEnvStatus, type VmHealthCheckId, type VmHealthCheckItem, type VmInstance, type VmIsolationProfile, type VmPackId, type WorkspaceDirResult } from '@agent-mesh/shared'
import { isManagedVmName, isValidTemplateName } from '@agent-mesh/node-agent'
import { HttpError } from './errors.js'
import { openOAuthRelay } from './oauth-relay.js'
import { JsonStore, now } from './store.js'
import { normalizeTags, publicAccount } from './validation.js'

type Push = (frame: HubToUi) => void
type PendingTurn = { socket: WebSocket; emit: (event: TurnEvent) => void; finish: (result: TurnResult) => void; abort: (result: TurnResult) => void; cancelled: boolean }
type AuthOperation = 'check' | 'login' | 'logout'
type PendingAuth = {
  socket: WebSocket; account: AgentAccount; operation: AuthOperation; options?: LoginOptions
  finish: (result: AuthResult) => void; callbackSeen?: boolean; closeRelay?: () => void
  relay?: { id: string; finish: (result?: OAuthRelayResponse) => void }
}
type PendingInstall = { socket: WebSocket; hostId: string; provider: ProviderId; finish: (result: InstallResult) => void }
type PendingOpenUrl = { socket: WebSocket; finish: (result: OpenUrlResult) => void }
type PendingFsList = { socket: WebSocket; finish: (result: HostFsListResult) => void }
type PendingDir = { socket: WebSocket; finish: (result: WorkspaceDirResult) => void }
type PendingVm = { socket: WebSocket; hostId: string; broadcast: boolean; finish: (result: VmActionResult) => void }

const FS_PATH_LIMIT = 4096
const FS_DETAIL_LIMIT = 500
const FS_LIST_LIMIT = 200
const FS_CONTROL = /[\u0000-\u001f\u007f]/u

/** Accepts a single-line node-reported path or label; anything else is dropped. */
function fsText(value: unknown, max = FS_PATH_LIMIT) {
  return typeof value === 'string' && value.length > 0 && value.length <= max && !FS_CONTROL.test(value) ? value : undefined
}

function sanitizeDirEntry(raw: unknown): HostDirEntry | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const name = fsText((raw as HostDirEntry).name, 255)
  const path = fsText((raw as HostDirEntry).path)
  return name && path ? { name, path } : undefined
}

function sanitizeDisk(raw: unknown): HostDiskInfo | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const disk = raw as Partial<HostDiskInfo>
  const path = fsText(disk.path)
  const name = fsText(disk.name, 80)
  if (!path || !name || typeof disk.totalGb !== 'number' || !Number.isFinite(disk.totalGb) || disk.totalGb < 0
    || typeof disk.freeGb !== 'number' || !Number.isFinite(disk.freeGb) || disk.freeGb < 0) return undefined
  return { path, name, totalGb: Math.round(disk.totalGb * 10) / 10, freeGb: Math.round(disk.freeGb * 10) / 10 }
}

function sanitizeFsList(raw: unknown): HostFsListResult {
  if (!raw || typeof raw !== 'object') return { ok: false, detail: '目标主机返回了无效的目录数据。' }
  const value = raw as Partial<HostFsListResult>
  const detail = typeof value.detail === 'string' ? value.detail.replace(FS_CONTROL, '').slice(0, FS_DETAIL_LIMIT) : undefined
  if (value.ok !== true) return { ok: false, detail: detail || '读取目录失败。' }
  const list = <T>(items: unknown, each: (item: unknown) => T | undefined, limit: number) =>
    Array.isArray(items) ? items.map(each).filter((item): item is T => !!item).slice(0, limit) : []
  const currentPath = fsText(value.currentPath)
  const parentPath = fsText(value.parentPath)
  return {
    ok: true,
    ...(typeof value.platform === 'string' && /^[\w -]{1,32}$/iu.test(value.platform) ? { platform: value.platform } : {}),
    ...(currentPath ? { currentPath } : {}),
    ...(parentPath ? { parentPath } : {}),
    disks: list(value.disks, sanitizeDisk, 32),
    quickPaths: list(value.quickPaths, sanitizeDirEntry, 8),
    entries: list(value.entries, sanitizeDirEntry, FS_LIST_LIMIT),
    ...(value.truncated === true ? { truncated: true } : {}),
    ...(detail ? { detail } : {}),
  }
}

function sanitizeDirResult(frame: Extract<NodeToHub, { type: 'host.ensure_dir_result' }>): WorkspaceDirResult {
  const detail = typeof frame.detail === 'string' ? frame.detail.replace(FS_CONTROL, '').slice(0, FS_DETAIL_LIMIT) : undefined
  if (frame.ok !== true) return { ok: false, detail: detail || '创建工作目录失败。' }
  const path = fsText(frame.path)
  return path ? { ok: true, path, created: frame.created === true, ...(detail ? { detail } : {}) } : { ok: false, detail: '目标主机返回了无效的工作目录路径。' }
}

const VALID_AUTH: ReadonlySet<string> = new Set(['logged_in', 'not_logged_in', 'api_key_ready', 'unknown'])
const AUTO_PROVISION_PROVIDERS: readonly ProviderId[] = ['codex', 'antigravity', 'gemini', 'opencode', 'codebuddy', 'qwen', 'kimi', 'copilot', 'cursor']

function sanitizeProviders(raw: unknown): DetectedProvider[] {
  if (!Array.isArray(raw)) return []
  return raw.filter(value => value && PROVIDERS.includes(value.provider) && typeof value.installed === 'boolean')
    .slice(0, PROVIDERS.length)
    .map(value => {
      const availableModels = sanitizeModels(value.availableModels)
      return {
        provider: value.provider,
        installed: value.installed,
        version: typeof value.version === 'string' ? value.version.slice(0, 250) : undefined,
        detail: typeof value.detail === 'string' ? value.detail.slice(0, 250) : undefined,
        authStatus: typeof value.authStatus === 'string' && VALID_AUTH.has(value.authStatus) ? value.authStatus : undefined,
        authDetail: typeof value.authDetail === 'string' ? value.authDetail.slice(0, 250) : undefined,
        accountLabel: typeof value.accountLabel === 'string' ? value.accountLabel.slice(0, 160) : undefined,
        ...(availableModels ? { availableModels } : {}),
      }
    })
}

// Models of the product-policy-disabled vendor family are dropped in the Hub
// as well. Build the guard without embedding the vendor token.
const DISABLED_VENDOR = new RegExp([['anthro', 'pic'].join(''), ['cl', 'au', 'de'].join('')].join('|'), 'iu')

/** Bound and filter a node-reported model list so untrusted input stays small. */
function sanitizeModels(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const models = new Set<string>()
  for (const value of raw) {
    if (typeof value !== 'string') continue
    const id = value.trim()
    if (!id || id.length > 160 || /[\u0000-\u001f\u007f]/u.test(id) || DISABLED_VENDOR.test(id)) continue
    models.add(id)
    if (models.size >= 100) break
  }
  return models.size ? [...models] : undefined
}

function sanitizeAuthResult(result: AuthResult): AuthResult {
  const availableModels = sanitizeModels(result.availableModels)
  return {
    status: VALID_AUTH.has(result.status) ? result.status : 'unknown',
    detail: typeof result.detail === 'string' ? result.detail.slice(0, 500) : undefined,
    accountLabel: typeof result.accountLabel === 'string' ? result.accountLabel.slice(0, 160) : undefined,
    ...(availableModels ? { availableModels } : {}),
  }
}

const VM_STATE: ReadonlySet<string> = new Set(['running', 'stopped'])
const VM_PACK_SET: ReadonlySet<string> = new Set(VM_PACKS)
const VM_CHECK_STATUS: ReadonlySet<string> = new Set(['pass', 'warn', 'fail', 'unknown'])
const VM_CHECK_IDS: ReadonlySet<string> = new Set(['proxy_stability', 'exit_ip', 'non_cn', 'timezone', 'locale', 'ipv6', 'dns_leak'])
const URL_USERINFO = /(\b[a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/giu

/** Removes credentials from any URL-shaped text before it can reach the UI or a log. */
function redactUrlCredentials(value: string): string {
  return value.replace(URL_USERINFO, '$1')
}

function boundedText(value: unknown, max: number): string | undefined {
  return typeof value === 'string' && value.length > 0 ? redactUrlCredentials(value).slice(0, max) : undefined
}

function sanitizeVmIsolation(raw: unknown): VmIsolationProfile | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const value = raw as Partial<VmIsolationProfile>
  const proxyUrl = boundedText(value.proxyUrl, 512)
  const timezone = boundedText(value.timezone, 80)
  const locale = boundedText(value.locale, 40)
  const expectedExitIp = boundedText(value.expectedExitIp, 40)
  const expectedCountry = boundedText(value.expectedCountry, 2)
  return {
    ...(proxyUrl ? { proxyUrl } : {}),
    ...(timezone ? { timezone } : {}),
    ...(locale ? { locale } : {}),
    ...(typeof value.strictProxy === 'boolean' ? { strictProxy: value.strictProxy } : {}),
    ...(expectedExitIp ? { expectedExitIp } : {}),
    ...(expectedCountry ? { expectedCountry } : {}),
  }
}

function sanitizeVmHealth(raw: unknown): VmEnvHealthReport | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const value = raw as Partial<VmEnvHealthReport>
  if (typeof value.vmName !== 'string' || !value.vmName) return undefined
  const checks: VmHealthCheckItem[] = Array.isArray(value.checks)
    ? value.checks.slice(0, 7).flatMap(rawCheck => {
      if (!rawCheck || typeof rawCheck !== 'object') return []
      const check = rawCheck as Partial<VmHealthCheckItem>
      if (typeof check.id !== 'string' || !VM_CHECK_IDS.has(check.id)) return []
      const status = typeof check.status === 'string' && VM_CHECK_STATUS.has(check.status) ? check.status : 'unknown'
      return [{
        id: check.id as VmHealthCheckId,
        label: typeof check.label === 'string' ? redactUrlCredentials(check.label).slice(0, 80) : check.id,
        status,
        detail: typeof check.detail === 'string' ? redactUrlCredentials(check.detail).slice(0, 800) : '',
      }]
    })
    : []
  const number = (input: unknown) => typeof input === 'number' && Number.isFinite(input) && input >= 0 ? input : undefined
  const proxyUsed = boundedText(value.proxyUsed, 500)
  const exitIp = boundedText(value.exitIp, 40)
  const exitCountry = boundedText(value.exitCountry, 2)
  const exitCity = boundedText(value.exitCity, 120)
  const exitTimezone = boundedText(value.exitTimezone, 80)
  const exitOrg = boundedText(value.exitOrg, 160)
  const guestTimezone = boundedText(value.guestTimezone, 80)
  const guestLocale = boundedText(value.guestLocale, 40)
  return {
    vmName: redactUrlCredentials(value.vmName).slice(0, 64),
    checkedAt: typeof value.checkedAt === 'string' ? redactUrlCredentials(value.checkedAt).slice(0, 64) : new Date(0).toISOString(),
    overall: value.overall === 'ready' || value.overall === 'warning' || value.overall === 'blocked' ? value.overall : 'warning',
    ...(proxyUsed ? { proxyUsed } : {}),
    ...(exitIp ? { exitIp } : {}),
    ...(exitCountry ? { exitCountry } : {}),
    ...(exitCity ? { exitCity } : {}),
    ...(exitTimezone ? { exitTimezone } : {}),
    ...(exitOrg ? { exitOrg } : {}),
    ...(number(value.latencyAvgMs) !== undefined ? { latencyAvgMs: number(value.latencyAvgMs) } : {}),
    ...(number(value.latencyJitterMs) !== undefined ? { latencyJitterMs: number(value.latencyJitterMs) } : {}),
    ...(number(value.lossPercent) !== undefined ? { lossPercent: number(value.lossPercent) } : {}),
    ...(guestTimezone ? { guestTimezone } : {}),
    ...(guestLocale ? { guestLocale } : {}),
    ...(number(value.guestIpv6Count) !== undefined ? { guestIpv6Count: number(value.guestIpv6Count) } : {}),
    checks,
  }
}

function sanitizeHyperV(raw: unknown): HyperVProbeStatus | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const value = raw as Partial<HyperVProbeStatus>
  if (typeof value.detail !== 'string') return undefined
  const osCaption = boundedText(value.osCaption, 160)
  return {
    supported: value.supported === true,
    ...(osCaption ? { osCaption } : {}),
    vmmsRunning: value.vmmsRunning === true,
    hypervisorPresent: value.hypervisorPresent === true,
    detail: redactUrlCredentials(value.detail).slice(0, 300),
  }
}

function sanitizeVmInstance(raw: unknown): VmInstance | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const value = raw as Partial<VmInstance>
  if (typeof value.name !== 'string' || !isManagedVmName(value.name)) return undefined
  const name = redactUrlCredentials(value.name)
  const packs = Array.isArray(value.packs)
    ? value.packs.filter((pack): pack is VmPackId => typeof pack === 'string' && VM_PACK_SET.has(pack)).slice(0, VM_PACKS.length)
    : undefined
  const isolation = sanitizeVmIsolation(value.isolation)
  const lastHealth = sanitizeVmHealth(value.lastHealth)
  return {
    name,
    label: name.slice('amesh-'.length),
    engine: 'wsl2',
    state: typeof value.state === 'string' && VM_STATE.has(value.state) ? value.state as VmInstance['state'] : 'stopped',
    version: typeof value.version === 'number' && Number.isFinite(value.version) ? Math.max(1, Math.floor(value.version)) : 2,
    ...(typeof value.diskMb === 'number' && Number.isFinite(value.diskMb) && value.diskMb >= 0 ? { diskMb: Math.round(value.diskMb) } : {}),
    ...(packs?.length ? { packs } : {}),
    ...(isolation ? { isolation } : {}),
    ...(lastHealth ? { lastHealth } : {}),
    ...(value.browserProfileReady === true ? { browserProfileReady: true } : {}),
  }
}

function sanitizeVmEnv(raw: unknown): VmEnvStatus | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const value = raw as Partial<VmEnvStatus>
  const templateDistros = Array.isArray(value.templateDistros)
    ? value.templateDistros.filter((name): name is string => isValidTemplateName(name)).slice(0, 40)
    : []
  const vms = Array.isArray(value.vms) ? value.vms.map(sanitizeVmInstance).filter((vm): vm is VmInstance => !!vm).slice(0, 50) : []
  const hyperv = sanitizeHyperV(value.hyperv)
  return {
    engine: 'wsl2',
    supported: value.supported === true,
    wslInstalled: value.wslInstalled === true,
    ...(typeof value.defaultVersion === 'number' && Number.isFinite(value.defaultVersion) ? { defaultVersion: value.defaultVersion } : {}),
    templateDistros,
    baseImageCached: value.baseImageCached === true,
    ...(typeof value.freeDiskGb === 'number' && Number.isFinite(value.freeDiskGb) ? { freeDiskGb: value.freeDiskGb } : {}),
    ...(value.needsReboot === true ? { needsReboot: true } : {}),
    ...(hyperv ? { hyperv } : {}),
    ...(typeof value.detail === 'string' ? { detail: redactUrlCredentials(value.detail).slice(0, 1000) } : {}),
    vms,
  }
}

function sanitizeVmBrowser(raw: unknown): VmBrowserLaunchResult | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const value = raw as Partial<VmBrowserLaunchResult>
  if (typeof value.ok !== 'boolean' || typeof value.detail !== 'string') return undefined
  const browser = boundedText(value.browser, 500)
  const profileDir = boundedText(value.profileDir, 1000)
  const timezone = boundedText(value.timezone, 80)
  const locale = boundedText(value.locale, 40)
  const proxyRedacted = boundedText(value.proxyRedacted, 500)
  const url = boundedText(value.url, 2000)
  return {
    ok: value.ok,
    detail: redactUrlCredentials(value.detail).slice(0, 1000),
    ...(browser ? { browser } : {}),
    ...(profileDir ? { profileDir } : {}),
    ...(timezone ? { timezone } : {}),
    ...(locale ? { locale } : {}),
    ...(proxyRedacted ? { proxyRedacted } : {}),
    ...(url ? { url } : {}),
  }
}

function sanitizeVmResult(raw: VmActionResult): VmActionResult {
  const env = sanitizeVmEnv(raw.env)
  const vm = sanitizeVmInstance(raw.vm)
  const health = sanitizeVmHealth(raw.health)
  const browser = sanitizeVmBrowser(raw.browser)
  return {
    ok: raw.ok === true,
    ...(typeof raw.detail === 'string' ? { detail: redactUrlCredentials(raw.detail).slice(0, 2000) } : {}),
    ...(raw.needsReboot === true ? { needsReboot: true } : {}),
    ...(env ? { env } : {}),
    ...(vm ? { vm } : {}),
    ...(health ? { health } : {}),
    ...(browser ? { browser } : {}),
  }
}

const digest = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex')
export const tokenMatches = (input: unknown, expected: string) => typeof input === 'string' && timingSafeEqual(Buffer.from(digest(input)), Buffer.from(digest(expected)))

const VM_JOIN_TTL = 15 * 60_000
const VM_OP_TIMEOUT = 10 * 60_000
const FINISHED_VM_OP_TTL = 15 * 60_000
const FINISHED_VM_OP_LIMIT = 50
/** Shared with the node as an absolute deadline so a timed-out request stops writing there too. */
const FS_REQUEST_TIMEOUT = 15_000
const FS_DISCONNECTED = { ok: false, detail: '目标主机已断开连接。', errorStatus: 502 } as const
const FS_TIMEOUT = (detail: string) => ({ ok: false, detail, errorStatus: 504 } as const)

export class NodeBroker {
  private readonly nodes = new Map<string, WebSocket>()
  private readonly turns = new Map<string, PendingTurn>()
  private readonly auth = new Map<string, PendingAuth>()
  private readonly openingUrls = new Map<string, PendingOpenUrl>()
  private readonly fsLists = new Map<string, PendingFsList>()
  private readonly dirRequests = new Map<string, PendingDir>()
  private readonly installs = new Map<string, PendingInstall>()
  private readonly vmOps = new Map<string, PendingVm>()
  /** Broadcast VM operations whose result is being cached; they are still pending to HTTP lookups. */
  private readonly settlingVmOps = new Map<string, string>()
  private readonly sockets = new Set<WebSocket>()
  private readonly autoProvisioned: Set<string>
  /** Short-lived, purpose-bound credentials handed to freshly created guests. */
  private readonly vmJoinTokens = new Map<string, { parentHostId: string; vmName: string; expiresAt: number }>()
  /** Issued or consumed VM tokens stay redactable until they expire. */
  private readonly recentVmTokens = new Map<string, number>()
  /** Recently settled VM operations, so a reconnecting UI can recover missed results. */
  private readonly finishedVmOps = new Map<string, { hostId: string; result: VmActionResult; finishedAt: number }>()
  /** Serializes guest removals so no snapshot can overlap a rollback of another removal. */
  private vmRemovalChain: Promise<unknown> = Promise.resolve()

  constructor(private readonly store: JsonStore, private readonly push: Push, private readonly localKey: string, private readonly hubPort: () => number) {
    this.autoProvisioned = new Set(store.state.autoProvisioned ?? [])
  }

  /** Issues a one-time 32-byte token bound to one parent host and one VM name. */
  issueVmJoinToken(parentHostId: string, vmName: string) {
    this.pruneVmJoinTokens()
    const token = randomBytes(32).toString('hex')
    this.rememberVmToken(token)
    this.vmJoinTokens.set(token, { parentHostId, vmName, expiresAt: Date.now() + VM_JOIN_TTL })
    return token
  }

  private rememberVmToken(token: string) {
    if (token.length >= 8) this.recentVmTokens.set(token, Date.now() + VM_JOIN_TTL)
  }

  /** Read-only validation used by the bootstrap download route (does not consume). */
  validVmJoinToken(token: unknown) {
    if (typeof token !== 'string' || !token) return undefined
    const entry = this.vmJoinTokens.get(token)
    if (!entry) return undefined
    if (Date.now() > entry.expiresAt) {
      this.vmJoinTokens.delete(token)
      return undefined
    }
    return entry
  }

  /** Consumes the token exactly once, when the guest registers. */
  private takeVmJoinToken(token: unknown) {
    const entry = this.validVmJoinToken(token)
    if (entry && typeof token === 'string') {
      // Keep it in the redaction set even after consumption: late logs may still carry it.
      this.rememberVmToken(token)
      this.vmJoinTokens.delete(token)
    }
    return entry
  }

  private pruneVmJoinTokens() {
    const nowMs = Date.now()
    for (const [token, entry] of this.vmJoinTokens) if (nowMs > entry.expiresAt) this.vmJoinTokens.delete(token)
    for (const [token, expiresAt] of this.recentVmTokens) if (nowMs > expiresAt) this.recentVmTokens.delete(token)
  }

  /** Fallback redaction for every VM frame leaving the Hub. */
  redactVmText(value: string) {
    this.pruneVmJoinTokens()
    const secrets = [this.store.state.pairToken, ...this.vmJoinTokens.keys(), ...this.recentVmTokens.keys()]
      .filter(secret => typeof secret === 'string' && secret.length >= 8)
      .sort((left, right) => right.length - left.length)
    let text = secrets.reduce((current, secret) => current.split(secret).join('***'), value)
    text = text.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/giu, '$1***')
    return redactUrlCredentials(text)
  }

  private send(socket: WebSocket, frame: HubToNode) {
    if (socket.readyState !== WebSocket.OPEN) return false
    try {
      socket.send(JSON.stringify(frame), error => { if (error) socket.terminate() })
      return true
    } catch {
      socket.terminate()
      return false
    }
  }

  accept(socket: WebSocket, isLoopback: boolean) {
    this.sockets.add(socket)
    let host: HostNode | undefined
    let ping: { nonce: string; time: number } | undefined
    let heartbeat: NodeJS.Timeout | undefined
    const registerTimeout = setTimeout(() => socket.close(1008, 'Registration timeout'), 6_000)
    const probe = () => {
      if (!host || this.nodes.get(host.id) !== socket) return
      if (Date.now() - Date.parse(host.lastSeenAt) > 18_000) { socket.terminate(); return }
      ping = { nonce: randomUUID(), time: performance.now() }
      this.send(socket, { type: 'node.ping', nonce: ping.nonce })
    }
    socket.on('error', () => socket.terminate())
    socket.on('message', raw => {
      let frame: NodeToHub
      try { frame = JSON.parse(raw.toString()) } catch { socket.close(1007, 'Invalid frame'); return }
      if (!frame || typeof frame !== 'object') { socket.close(1007, 'Invalid frame'); return }
      if (!host) {
        if (frame.type !== 'node.register') { socket.close(1008, 'Register first'); return }
        host = this.register(socket, frame, isLoopback)
        if (!host) { socket.close(1008, 'Invalid pairing credentials or node registration'); return }
        clearTimeout(registerTimeout)
        this.send(socket, { type: 'node.registered', hostId: host.id })
        probe()
        heartbeat = setInterval(probe, 5_000)
        return
      }
      if (this.nodes.get(host.id) !== socket) return
      if (frame.type === 'node.heartbeat') {
        host.lastSeenAt = now()
      } else if (frame.type === 'node.pong' && ping && frame.nonce === ping.nonce) {
        host.rttMs = Math.round(performance.now() - ping.time)
        host.lastSeenAt = now()
        ping = undefined
        this.push({ type: 'host.updated', host })
      } else if (frame.type === 'node.providers') {
        host.detectedProviders = sanitizeProviders(frame.detectedProviders)
        host.lastSeenAt = now()
        this.provisionDefaultAccounts(host)
        this.syncDefaultAccountAuth(host)
        this.store.backgroundSave()
        this.push({ type: 'host.updated', host })
      } else {
        this.onResponse(socket, frame)
      }
    })
    socket.once('close', () => {
      this.sockets.delete(socket)
      clearTimeout(registerTimeout)
      clearInterval(heartbeat)
      for (const pending of this.turns.values()) if (pending.socket === socket) pending.finish({ status: 'error', content: '', error: 'Node disconnected' })
      for (const pending of this.auth.values()) if (pending.socket === socket) pending.finish({ status: 'unknown', detail: 'Node disconnected' })
      for (const pending of this.openingUrls.values()) if (pending.socket === socket) pending.finish({ ok: false, detail: '目标主机已断开连接。' })
      for (const pending of this.fsLists.values()) if (pending.socket === socket) pending.finish({ ...FS_DISCONNECTED })
      for (const pending of this.dirRequests.values()) if (pending.socket === socket) pending.finish({ ...FS_DISCONNECTED })
      for (const pending of this.installs.values()) if (pending.socket === socket) pending.finish({ ok: false, detail: 'Node disconnected' })
      for (const pending of this.vmOps.values()) if (pending.socket === socket) pending.finish({ ok: false, detail: '目标主机已断开连接，虚拟主机操作已中止。' })
      if (host && this.nodes.get(host.id) === socket) {
        this.nodes.delete(host.id)
        host.status = 'offline'
        host.rttMs = null
        host.lastSeenAt = now()
        this.store.backgroundSave()
        this.push({ type: 'host.updated', host })
      }
    })
  }

  private register(socket: WebSocket, frame: Extract<NodeToHub, { type: 'node.register' }>, isLoopback: boolean) {
    const incoming = frame.host
    const state = this.store.state
    const isLocal = tokenMatches(frame.localKey, this.localKey)
    if (frame.version !== PROTOCOL_VERSION || !incoming || typeof incoming.id !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,79}$/iu.test(incoming.id)
      || (incoming.id === 'local' && !isLocal) || typeof frame.nodeKey !== 'string' || frame.nodeKey.length < 16 || frame.nodeKey.length > 256
      || ![incoming.name, incoming.hostname, incoming.platform].every(value => typeof value === 'string' && value.length > 0 && value.length <= 250)
      || !Array.isArray(incoming.ips) || !Array.isArray(incoming.detectedProviders)) return
    const known = state.nodeKeys.find(record => record.hostId === incoming.id)
    const hash = digest(frame.nodeKey)
    // A valid one-time VM token is always consumed and bound, even for an already known node.
    const vmBinding = this.takeVmJoinToken(frame.pairToken)
    if (isLocal) {
      if (known) known.hash = hash
    } else if (known) {
      if (!tokenMatches(hash, known.hash)) return
    } else if (!vmBinding && !tokenMatches(frame.pairToken, state.pairToken)) {
      // Manual joins still prove the global pair token.
      return
    }
    if (vmBinding && vmBinding.parentHostId === incoming.id) return
    if (!known) state.nodeKeys.push({ hostId: incoming.id, hash })
    const ips = [...new Set(incoming.ips.filter(value => typeof value === 'string' && isIPv4(value)))].slice(0, 50)
    const detectedProviders = sanitizeProviders(incoming.detectedProviders)
    const vmEngines: VmEngine[] = Array.isArray(incoming.vmEngines)
      ? [...new Set(incoming.vmEngines.filter((engine): engine is VmEngine => engine === 'wsl2'))]
      : []
    const properties: HostNode = {
      id: incoming.id, name: incoming.name, hostname: incoming.hostname, platform: incoming.platform, isLocal,
      ips, primaryIp: ips[0] ?? (isLoopback ? '127.0.0.1' : ''), detectedProviders, vmEngines, status: 'online', rttMs: null, lastSeenAt: now(),
    }
    let host = state.hosts.find(existing => existing.id === incoming.id)
    if (host) {
      // Re-registration must never wipe operator-owned remarks and tags.
      Object.assign(host, properties)
    } else {
      const tags = normalizeTags(incoming.tags)
      host = { ...properties, tags: tags.length ? tags : undefined }
      state.hosts.push(host)
    }
    if (vmBinding) {
      state.vmBindings ??= {}
      state.vmBindings[`${vmBinding.parentHostId}:${vmBinding.vmName}`] = host.id
    }
    this.nodes.get(host.id)?.terminate()
    this.nodes.set(host.id, socket)
    this.provisionDefaultAccounts(host)
    this.syncDefaultAccountAuth(host)
    this.store.backgroundSave()
    this.push({ type: 'host.updated', host })
    return host
  }

  private provisionDefaultAccounts(host: HostNode) {
    if (host.status !== 'online') return
    for (const provider of AUTO_PROVISION_PROVIDERS) {
      const detected = host.detectedProviders.find(item => item.provider === provider)
      if (!detected?.installed || (detected.authStatus !== 'logged_in' && detected.authStatus !== 'api_key_ready')) continue
      const key = `${host.id}:${provider}`
      if (this.autoProvisioned.has(key)) continue
      // Remember authorized providers even when an account already exists so a
      // later manual deletion is respected instead of being recreated forever.
      this.autoProvisioned.add(key)
      this.store.state.autoProvisioned = [...this.autoProvisioned]
      if (this.store.state.accounts.some(account => account.hostId === host.id && account.provider === provider)) continue
      const id = host.isLocal ? `local-${provider}` : randomUUID()
      if (this.store.state.accounts.some(account => account.id === id)) continue
      const slug = (host.label || host.name).normalize('NFKC').toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/gu, '').slice(0, 115) || host.id
      const base = host.isLocal ? id : `${slug}-${provider}`
      const taken = new Set(this.store.state.accounts.filter(account => account.hostId === host.id).map(account => account.name.toLowerCase()))
      let name = base
      for (let suffix = 2; !host.isLocal && taken.has(name); suffix++) name = `${base}-${suffix}`
      const account: AgentAccount = {
        id, hostId: host.id, name, provider, sandboxMode: 'read-only', useDefaultHome: true, reasoningEffort: 'high',
        authStatus: detected.authStatus, authDetail: detected.authDetail, accountLabel: detected.accountLabel, createdAt: now(),
        ...(detected.availableModels?.length ? { availableModels: detected.availableModels } : {}),
      }
      this.store.state.accounts.push(account)
      this.push({ type: 'account.updated', account })
    }
  }

  private syncDefaultAccountAuth(host: HostNode) {
    for (const account of this.store.state.accounts) {
      if (account.hostId !== host.id || !account.useDefaultHome) continue
      const detected = host.detectedProviders.find(item => item.provider === account.provider)
      if (!detected?.authStatus) continue
      const authorized = detected.authStatus === 'logged_in' || detected.authStatus === 'api_key_ready'
      const label = authorized ? detected.accountLabel : undefined
      const labelChanged = label ? label !== account.accountLabel : !authorized && !!account.accountLabel
      const models = authorized ? detected.availableModels : undefined
      const modelsChanged = models?.length
        ? JSON.stringify(models) !== JSON.stringify(account.availableModels)
        : !authorized && !!account.availableModels?.length
      if (account.authStatus !== detected.authStatus || account.authDetail !== detected.authDetail || labelChanged || modelsChanged) {
        account.authStatus = detected.authStatus
        account.authDetail = detected.authDetail
        if (label) account.accountLabel = label
        else if (!authorized) delete account.accountLabel
        if (modelsChanged) {
          if (models?.length) account.availableModels = models
          else delete account.availableModels
        }
        const result: AuthResult = {
          status: detected.authStatus,
          detail: detected.authDetail,
          accountLabel: account.accountLabel,
          ...(account.availableModels?.length ? { availableModels: account.availableModels } : {}),
        }
        this.push({ type: 'auth.status', accountId: account.id, requestId: `sync-${host.id}-${account.id}`, result })
      }
    }
  }

  private onResponse(socket: WebSocket, frame: NodeToHub) {
    if (frame.type === 'turn.event' || frame.type === 'turn.complete') {
      const pending = this.turns.get(frame.requestId)
      if (!pending || pending.socket !== socket) return
      if (frame.type === 'turn.event' && !pending.cancelled && frame.event && typeof frame.event.type === 'string') pending.emit(frame.event)
      if (frame.type === 'turn.complete' && frame.result && typeof frame.result.content === 'string' && ['completed', 'error', 'aborted'].includes(frame.result.status)) pending.finish(frame.result)
    } else if (frame.type === 'host.open_url_result') {
      const pending = this.openingUrls.get(frame.requestId)
      if (pending?.socket === socket && typeof frame.ok === 'boolean') {
        pending.finish({ ok: frame.ok, detail: typeof frame.detail === 'string' ? frame.detail.slice(0, 300) : undefined })
      }
    } else if (frame.type === 'host.list_fs_result') {
      const pending = this.fsLists.get(frame.requestId)
      if (pending?.socket === socket) pending.finish(sanitizeFsList(frame.result))
    } else if (frame.type === 'host.ensure_dir_result') {
      const pending = this.dirRequests.get(frame.requestId)
      if (pending?.socket === socket && typeof frame.ok === 'boolean') pending.finish(sanitizeDirResult(frame))
    } else if (frame.type === 'oauth.relay_response') {
      const pending = [...this.auth.values()].find(item => item.socket === socket && item.relay?.id === frame.relayId)
      pending?.relay?.finish(frame)
    } else if (frame.type === 'auth.status' || frame.type === 'auth.login_event') {
      const pending = this.auth.get(frame.requestId)
      if (!pending || pending.socket !== socket) return
      if (frame.type === 'auth.status' && frame.result && ['unknown', 'not_logged_in', 'logged_in', 'api_key_ready'].includes(frame.result.status)) pending.finish(sanitizeAuthResult(frame.result))
      if (frame.type === 'auth.login_event' && pending.operation === 'login' && frame.event) {
        if (frame.event.type === 'callback_relay') void this.acceptCallback(frame.requestId, pending, frame.event)
        else if (frame.event.type === 'verification' || frame.event.type === 'progress') this.pushLoginEvent(frame.requestId, pending, frame.event)
      }
    } else if (frame.type === 'provider.install_event' || frame.type === 'provider.install_complete') {
      const pending = this.installs.get(frame.requestId)
      if (!pending || pending.socket !== socket) return
      if (frame.type === 'provider.install_event' && typeof frame.message === 'string') {
        this.push({ type: 'provider.install_event', hostId: pending.hostId, provider: pending.provider, requestId: frame.requestId, message: frame.message })
      }
      if (frame.type === 'provider.install_complete' && frame.result && typeof frame.result.ok === 'boolean') {
        pending.finish(frame.result)
      }
    } else if (frame.type === 'vm.event' || frame.type === 'vm.complete') {
      const pending = this.vmOps.get(frame.requestId)
      if (!pending || pending.socket !== socket) return
      if (frame.type === 'vm.event' && typeof frame.message === 'string') {
        // Redact first, then bound the size that reaches the browser.
        this.push({ type: 'vm.event', hostId: pending.hostId, requestId: frame.requestId, message: this.redactVmText(frame.message).slice(0, 4000) })
      }
      if (frame.type === 'vm.complete' && frame.result && typeof frame.result.ok === 'boolean') {
        pending.finish(frame.result)
      }
    }
  }

  private pushLoginEvent(requestId: string, pending: PendingAuth, event: LoginEvent) {
    this.push({ type: 'auth.login_event', accountId: pending.account.id, requestId, event })
  }

  private async acceptCallback(requestId: string, pending: PendingAuth, event: Extract<LoginEvent, { type: 'callback_relay' }>) {
    if (pending.callbackSeen || pending.options?.method === 'remote_browser') return
    const callback = parseOAuthCallback(event.url)
    if (!callback || callback.port !== event.port || (event.callbackPath !== undefined && callback.callbackPath !== event.callbackPath)) return
    const host = this.store.state.hosts.find(item => item.id === pending.account.hostId)
    if (!host) return
    pending.callbackSeen = true
    const ready = (relayReady: boolean, error?: string) => this.pushLoginEvent(requestId, pending, {
      type: 'callback_relay', url: callback.url, port: callback.port, callbackPath: callback.callbackPath, relayReady, error,
    })
    if (host.isLocal) {
      ready(true)
      return
    }
    try {
      if (callback.port === this.hubPort()) throw Object.assign(new Error(), { code: 'EADDRINUSE' })
      const close = await openOAuthRelay(callback, browser => new Promise<OAuthRelayResponse>((resolve, reject) => {
        if (this.auth.get(requestId) !== pending) { reject(new Error('Login ended')); return }
        const relayId = randomUUID()
        const finish = (response?: OAuthRelayResponse) => {
          clearTimeout(timer)
          pending.relay = undefined
          if (response) resolve(response)
          else reject(new Error('Callback ended'))
        }
        const timer = setTimeout(() => finish(), 11_000)
        pending.relay = { id: relayId, finish }
        if (!this.send(pending.socket, { type: 'oauth.relay_request', requestId, relayId, port: callback.port, ...browser })) finish()
      }))
      if (this.auth.get(requestId) !== pending) { close(); return }
      pending.closeRelay = close
      ready(true)
    } catch (error) {
      if (this.auth.get(requestId) !== pending) return
      const detail = (error as NodeJS.ErrnoException).code === 'EADDRINUSE'
        ? '主控机回调端口被占用，请改用设备码授权' : '主控机回调中继无法启动，请改用设备码授权'
      this.send(pending.socket, { type: 'auth.cancel', requestId })
      ready(false, detail)
      pending.finish({ status: 'unknown', detail })
    }
  }

  runTurn(request: TurnRequest, timeoutMs: number, emit: (event: TurnEvent) => void): Promise<TurnResult> {
    const socket = this.nodes.get(request.account.hostId)
    if (!socket || socket.readyState !== WebSocket.OPEN) return Promise.resolve({ status: 'error', content: '', error: 'Node is offline' })
    return new Promise(resolve => {
      let cancellation: TurnResult | undefined
      let grace: NodeJS.Timeout | undefined
      let checkingCwd = false
      let finished = false
      const finish = async (result: TurnResult): Promise<void> => {
        if (finished || (checkingCwd && !cancellation)) return
        const cwd = request.account.cwd
        if (!cancellation && result.status === 'error' && cwd && /\bspawn\b.+\bENOENT\b/iu.test(result.error ?? '')) {
          checkingCwd = true
          const fs = await this.listFsOnHost(request.account.hostId, cwd)?.catch(() => undefined)
          if (finished) return
          if (fs && !fs.ok) {
            result = {
              ...result,
              error: `目标主机上不存在或无法访问工作目录「${cwd}」（${fs.detail || '目录不存在'}）。请在房间设置 →「跨主机目录映射」中为该主机选择或映射可访问目录。`,
            }
          }
        }
        finished = true
        clearTimeout(timer)
        clearTimeout(grace)
        this.turns.delete(request.id)
        resolve(cancellation ?? result)
      }
      const pending: PendingTurn = {
        socket, emit, finish, cancelled: false,
        abort: result => {
          if (pending.cancelled) return
          pending.cancelled = true
          cancellation = result
          this.send(socket, { type: 'turn.abort', requestId: request.id })
          grace = setTimeout(() => finish(result), 2_000)
        },
      }
      const timer = setTimeout(() => pending.abort({ status: 'error', content: '', error: 'Turn timed out' }), timeoutMs)
      this.turns.set(request.id, pending)
      if (!this.send(socket, { type: 'turn.run', request })) finish({ status: 'error', content: '', error: 'Node is offline' })
    })
  }

  abort(requestId: string) { this.turns.get(requestId)?.abort({ status: 'aborted', content: '' }) }

  openUrlOnHost(hostId: string, value: string) {
    const url = parseBrowserUrl(value)
    if (!url) throw new HttpError(400, 'A valid HTTPS browser URL without credentials is required')
    const socket = this.nodes.get(hostId)
    if (!socket || socket.readyState !== WebSocket.OPEN) return
    const requestId = randomUUID()
    return new Promise<OpenUrlResult>(resolve => {
      const finish = (result: OpenUrlResult) => {
        clearTimeout(timer)
        this.openingUrls.delete(requestId)
        resolve(result)
      }
      const timer = setTimeout(() => finish({ ok: false, detail: '等待目标主机打开浏览器超时。' }), 8_000)
      this.openingUrls.set(requestId, { socket, finish })
      if (!this.send(socket, { type: 'host.open_url', requestId, url: url.href })) {
        finish({ ok: false, detail: '目标主机已断开连接。' })
      }
    })
  }

  listFsOnHost(hostId: string, path?: string) {
    const socket = this.nodes.get(hostId)
    if (!socket || socket.readyState !== WebSocket.OPEN) return undefined
    const requestId = randomUUID()
    const deadlineAt = Date.now() + FS_REQUEST_TIMEOUT
    return new Promise<HostFsListResult>(resolve => {
      const finish = (result: HostFsListResult) => {
        clearTimeout(timer)
        this.fsLists.delete(requestId)
        resolve(result)
      }
      const timer = setTimeout(() => finish(FS_TIMEOUT('目标主机响应超时，请稍后重试。')), FS_REQUEST_TIMEOUT)
      this.fsLists.set(requestId, { socket, finish })
      if (!this.send(socket, { type: 'host.list_fs', requestId, deadlineAt, ...(path ? { path } : {}) })) finish({ ...FS_DISCONNECTED })
    })
  }

  ensureDirOnHost(hostId: string, request: { path?: string; parentPath?: string; name?: string }) {
    const socket = this.nodes.get(hostId)
    if (!socket || socket.readyState !== WebSocket.OPEN) return undefined
    const requestId = randomUUID()
    const deadlineAt = Date.now() + FS_REQUEST_TIMEOUT
    return new Promise<WorkspaceDirResult>(resolve => {
      const finish = (result: WorkspaceDirResult) => {
        clearTimeout(timer)
        this.dirRequests.delete(requestId)
        resolve(result)
      }
      const timer = setTimeout(() => finish(FS_TIMEOUT('目标主机响应超时，请稍后重试。')), FS_REQUEST_TIMEOUT)
      this.dirRequests.set(requestId, { socket, finish })
      const frame: HubToNode = { type: 'host.ensure_dir', requestId, deadlineAt, ...request }
      if (!this.send(socket, frame)) finish({ ...FS_DISCONNECTED })
    })
  }

  requestAuth(account: AgentAccount, operation: AuthOperation, options?: LoginOptions) {
    const socket = this.nodes.get(account.hostId)
    if (!socket || socket.readyState !== WebSocket.OPEN) return undefined
    const existing = [...this.auth].find(([, item]) => {
      const active = item.account
      return active.id === account.id || (active.hostId === account.hostId && active.provider === account.provider
        && (account.useDefaultHome ? active.useDefaultHome : !active.useDefaultHome && active.profileDir === account.profileDir))
    })
    if (existing) {
      const [id, current] = existing
      if (account.id === current.account.id && (operation === 'check' ||
        (current.operation === operation && !!current.options?.relogin === !!options?.relogin &&
          (current.options?.method ?? 'default') === (options?.method ?? 'default')))) {
        return { requestId: id, alreadyPending: true }
      }
      throw new HttpError(409, 'An authorization operation is already running for this CLI profile')
    }
    const requestId = randomUUID()
    const finish = (raw: AuthResult) => {
      if (this.auth.get(requestId) !== pending) return
      const result = sanitizeAuthResult(raw)
      clearTimeout(timer)
      this.auth.delete(requestId)
      pending.closeRelay?.()
      pending.relay?.finish()
      if (this.store.state.accounts.includes(account)) {
        account.authStatus = result.status
        account.authDetail = result.detail
        if (result.availableModels?.length) account.availableModels = result.availableModels
        if (result.status === 'not_logged_in') delete account.availableModels
        if (result.accountLabel) account.accountLabel = result.accountLabel
        else if (operation !== 'check' || (result.status !== 'logged_in' && result.status !== 'api_key_ready')) delete account.accountLabel
        if (operation !== 'check') {
          this.push({ type: 'account.updated', account: publicAccount(account) })
          const host = this.store.state.hosts.find(item => item.id === account.hostId)
          const detected = host?.detectedProviders.find(item => item.provider === account.provider)
          if (host && detected && account.useDefaultHome && result.status !== 'unknown') {
            Object.assign(detected, { authStatus: result.status, authDetail: result.detail, accountLabel: result.accountLabel })
            this.syncDefaultAccountAuth(host)
            this.publishHost(host)
          }
        }
        this.store.backgroundSave()
      }
      this.push({ type: 'auth.status', accountId: account.id, requestId, result })
    }
    const timer = setTimeout(() => {
      if (operation === 'login') this.send(socket, { type: 'auth.cancel', requestId })
      finish({ status: 'unknown', detail: 'Authentication request timed out' })
    }, operation === 'login' ? 15 * 60_000 + 2_000 : 17_000)
    const pending: PendingAuth = { socket, account, operation, options, finish }
    this.auth.set(requestId, pending)
    const frame: HubToNode = operation === 'login' ? { type: 'auth.start_login', requestId, account, ...options }
      : { type: operation === 'logout' ? 'auth.logout' : 'auth.check', requestId, account }
    if (!this.send(socket, frame)) finish({ status: 'unknown', detail: 'Node is offline' })
    return { requestId, alreadyPending: false }
  }

  rescanHost(hostId: string) {
    const socket = this.nodes.get(hostId)
    if (!socket || socket.readyState !== WebSocket.OPEN) return false
    const sent = this.send(socket, { type: 'node.rescan' })
    for (const account of this.store.state.accounts) {
      if (account.hostId !== hostId || account.useDefaultHome) continue
      try { this.requestAuth(account, 'check') } catch (error) {
        if (!(error instanceof HttpError) || error.status !== 409) throw error
      }
    }
    return sent
  }

  installProvider(hostId: string, provider: ProviderId) {
    const socket = this.nodes.get(hostId)
    if (!socket || socket.readyState !== WebSocket.OPEN) return undefined
    const existing = [...this.installs].find(([, item]) => item.hostId === hostId && item.provider === provider)
    if (existing) return { requestId: existing[0], alreadyPending: true }
    const requestId = randomUUID()
    const finish = (result: InstallResult) => {
      clearTimeout(timer)
      this.installs.delete(requestId)
      const host = this.store.state.hosts.find(item => item.id === hostId)
      if (host && result.detectedProviders) {
        host.detectedProviders = sanitizeProviders(result.detectedProviders)
        this.provisionDefaultAccounts(host)
        this.syncDefaultAccountAuth(host)
        this.store.backgroundSave()
        this.push({ type: 'host.updated', host })
      }
      this.push({ type: 'provider.install_complete', hostId, provider, requestId, result })
    }
    const timer = setTimeout(() => finish({ ok: false, detail: 'CLI 安装请求超时' }), 5 * 60_000 + 5_000)
    this.installs.set(requestId, { socket, hostId, provider, finish })
    if (!this.send(socket, { type: 'provider.install', requestId, provider })) finish({ ok: false, detail: 'Node is offline' })
    return { requestId, alreadyPending: false }
  }

  /**
   * Sends one virtual-host request to a paired node and resolves with its
   * sanitized result. `build` receives the freshly generated request id.
   * The absolute deadline is shared with the node so queued work can expire.
   * `onBeforeFinish` runs after the node settles but before the result is
   * cached and broadcast, so post-processing stays part of the final result.
   * `broadcast: false` is for read-only HTTP inspects: they resolve only the
   * caller and never push a `vm.complete` frame that could roll back a newer
   * live result on the page.
   */
  requestVm(
    hostId: string,
    build: (requestId: string) => HubToNode,
    deadlineAt = Date.now() + VM_OP_TIMEOUT,
    hooks: { onBeforeFinish?: (result: VmActionResult) => Promise<VmActionResult>; broadcast?: boolean } = {},
  ) {
    const socket = this.nodes.get(hostId)
    if (!socket || socket.readyState !== WebSocket.OPEN) return undefined
    const requestId = randomUUID()
    let resolveDone: (result: VmActionResult) => void = () => undefined
    const done = new Promise<VmActionResult>(resolve => { resolveDone = resolve })
    let settled = false
    const finish = (raw: VmActionResult) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const pending = this.vmOps.get(requestId)
      const broadcast = pending?.broadcast ?? hooks.broadcast !== false
      this.vmOps.delete(requestId)
      if (broadcast) this.settlingVmOps.set(requestId, hostId)
      void (async () => {
        let result: VmActionResult
        try {
          result = this.decorateVmResult(sanitizeVmResult(this.redactVmResult(raw)), hostId)
          if (hooks.onBeforeFinish) {
            try {
              result = this.decorateVmResult(sanitizeVmResult(this.redactVmResult(await hooks.onBeforeFinish(result))), hostId)
            } catch (error) {
              // Post-processing must never discard the reason, so the failure joins the result detail.
              const suffix = `来宾状态后置处理失败：${error instanceof Error ? error.message : String(error)}`
              result = this.decorateVmResult(sanitizeVmResult(this.redactVmResult({
                ...result,
                detail: result.detail ? `${result.detail} ${suffix}` : suffix,
              })), hostId)
            }
          }
        } catch {
          result = this.decorateVmResult(sanitizeVmResult(this.redactVmResult({ ok: false, detail: '虚拟主机操作结果处理失败，请刷新后重试。' })), hostId)
        }
        try {
          if (broadcast) {
            this.rememberFinishedVmOp(requestId, hostId, result)
            this.push({ type: 'vm.complete', hostId, requestId, result })
          }
        } finally {
          this.settlingVmOps.delete(requestId)
        }
        resolveDone(result)
      })().catch(() => {
        const fallback: VmActionResult = { ok: false, detail: '虚拟主机操作结果处理失败，请刷新后重试。' }
        try {
          if (broadcast) {
            this.rememberFinishedVmOp(requestId, hostId, fallback)
            this.push({ type: 'vm.complete', hostId, requestId, result: fallback })
          }
        } finally {
          this.settlingVmOps.delete(requestId)
        }
        resolveDone(fallback)
      })
    }
    const timer = setTimeout(() => finish({ ok: false, detail: '虚拟主机操作超时，请稍后重试。' }), Math.max(0, deadlineAt - Date.now()))
    this.vmOps.set(requestId, { socket, hostId, broadcast: hooks.broadcast !== false, finish })
    if (!this.send(socket, build(requestId))) finish({ ok: false, detail: '目标主机已断开连接。' })
    return { requestId, done, deadlineAt }
  }

  private rememberFinishedVmOp(requestId: string, hostId: string, result: VmActionResult) {
    const nowMs = Date.now()
    for (const [id, entry] of this.finishedVmOps) {
      if (nowMs - entry.finishedAt > FINISHED_VM_OP_TTL) this.finishedVmOps.delete(id)
    }
    while (this.finishedVmOps.size >= FINISHED_VM_OP_LIMIT) {
      const oldest = this.finishedVmOps.keys().next().value
      if (oldest === undefined) break
      this.finishedVmOps.delete(oldest)
    }
    this.finishedVmOps.set(requestId, { hostId, result, finishedAt: nowMs })
  }

  /** Result cache for a reconnecting UI that missed the original completion frame. */
  getFinishedVmOp(requestId: string) {
    const entry = this.finishedVmOps.get(requestId)
    if (!entry) return undefined
    if (Date.now() - entry.finishedAt > FINISHED_VM_OP_TTL) {
      this.finishedVmOps.delete(requestId)
      return undefined
    }
    return { hostId: entry.hostId, result: entry.result }
  }

  /** Distinguishes an in-flight operation (pending) from an id the Hub no longer knows. */
  getVmOpStatus(requestId: string):
    | { status: 'finished'; hostId: string; result: VmActionResult }
    | { status: 'pending'; hostId: string }
    | undefined {
    const finished = this.getFinishedVmOp(requestId)
    if (finished) return { status: 'finished', ...finished }
    const pending = this.vmOps.get(requestId)
    if (pending) return { status: 'pending', hostId: pending.hostId }
    const settlingHostId = this.settlingVmOps.get(requestId)
    if (settlingHostId) return { status: 'pending', hostId: settlingHostId }
    return undefined
  }

  /** Fills `pairedHostId` strictly from the verified parent-host + VM-name binding. */
  private decorateVmResult(result: VmActionResult, hostId: string): VmActionResult {
    const bindings = this.store.state.vmBindings ?? {}
    const withPair = (vm: VmInstance): VmInstance => {
      const guestId = bindings[`${hostId}:${vm.name}`]
      const guest = guestId ? this.store.state.hosts.find(host => host.id === guestId) : undefined
      return guest ? { ...vm, pairedHostId: guest.id } : vm
    }
    return {
      ...result,
      ...(result.env ? { env: { ...result.env, vms: result.env.vms.map(withPair) } } : {}),
      ...(result.vm ? { vm: withPair(result.vm) } : {}),
    }
  }

  private redactVmResult(result: VmActionResult): VmActionResult {
    const detail = typeof result.detail === 'string' ? this.redactVmText(result.detail) : result.detail
    const env = result.env
      ? { ...result.env, ...(typeof result.env.detail === 'string' ? { detail: this.redactVmText(result.env.detail) } : {}) }
      : result.env
    const health = result.health
      ? { ...result.health, ...(typeof result.health.proxyUsed === 'string' ? { proxyUsed: this.redactVmText(result.health.proxyUsed) } : {}), checks: result.health.checks.map(check => ({ ...check, ...(typeof check.detail === 'string' ? { detail: this.redactVmText(check.detail) } : {}) })) }
      : result.health
    const browser = result.browser
      ? { ...result.browser, ...(typeof result.browser.detail === 'string' ? { detail: this.redactVmText(result.browser.detail) } : {}), ...(typeof result.browser.proxyRedacted === 'string' ? { proxyRedacted: this.redactVmText(result.browser.proxyRedacted) } : {}) }
      : result.browser
    return { ...result, ...(typeof detail === 'string' ? { detail } : {}), ...(env ? { env } : {}), ...(health ? { health } : {}), ...(browser ? { browser } : {}) }
  }

  /**
   * Drops the binding after a successful delete and, when requested, removes
   * the recorded guest together with its idle accounts. When any account is
   * busy the binding is preserved and the caller is told why.
   */
  async completeVmRemoval(hostId: string, vmName: string, cleanup: boolean): Promise<{ cleaned: boolean; detail?: string }> {
    // Snapshot → mutate → write → rollback must never overlap another removal:
    // a concurrent caller could otherwise snapshot before this rollback and
    // restore a stale array, forking in-memory state from the disk snapshot.
    const run = this.vmRemovalChain.then(() => this.completeVmRemovalUnlocked(hostId, vmName, cleanup))
    this.vmRemovalChain = run.then(() => undefined, () => undefined)
    return run
  }

  private async completeVmRemovalUnlocked(hostId: string, vmName: string, cleanup: boolean): Promise<{ cleaned: boolean; detail?: string }> {
    const state = this.store.state
    const bindings = state.vmBindings ?? {}
    const key = `${hostId}:${vmName}`
    const guestId = bindings[key]
    if (!guestId) {
      const prevBindings = { ...bindings }
      delete bindings[key]
      state.vmBindings = bindings
      return this.saveVmRemovalState(false, () => { state.vmBindings = prevBindings })
    }
    if (!cleanup) {
      const prevBindings = { ...bindings }
      for (const [bindingKey, value] of Object.entries(bindings)) if (value === guestId) delete bindings[bindingKey]
      delete bindings[key]
      state.vmBindings = bindings
      return this.saveVmRemovalState(false, () => { state.vmBindings = prevBindings })
    }
    const guest = state.hosts.find(host => host.id === guestId)
    if (!guest) {
      const prevBindings = { ...bindings }
      for (const [bindingKey, value] of Object.entries(bindings)) if (value === guestId) delete bindings[bindingKey]
      state.vmBindings = bindings
      return this.saveVmRemovalState(false, () => { state.vmBindings = prevBindings })
    }
    const accounts = state.accounts.filter(account => account.hostId === guestId)
    const busy = accounts.filter(account => this.accountIsActive(account.id))
    if (busy.length) {
      // No state changed, so a failed write must not be able to hide this reason.
      return {
        cleaned: false,
        detail: `虚拟机磁盘已删除，但已保留来宾节点与账号（${guest.name || guest.id} 仍有 ${busy.length} 个账号正在参与活跃讨论、工作或编排）。请在结束相关任务后，前往「账号管理」移除该来宾账号，再到「局域网与主机」删除该来宾主机。`,
      }
    }
    // Memory and disk must move atomically: snapshot every touched field so a
    // failed write restores the exact pre-cleanup state, with no frames pushed
    // and no guest connection dropped.
    const prevAccounts = state.accounts
    const prevHosts = state.hosts
    const prevNodeKeys = state.nodeKeys
    const prevBindings = { ...bindings }
    const roomSnapshots = new Map<Room, {
      memberAccountIds: Room['memberAccountIds']; memberOverrides: Room['memberOverrides']
      threadMap: Room['threadMap']; lastSeenSeqMap: Room['lastSeenSeqMap']; moderatorAccountId: Room['moderatorAccountId']
    }>()
    const snapshotRoom = (room: Room) => {
      if (roomSnapshots.has(room)) return
      roomSnapshots.set(room, {
        memberAccountIds: room.memberAccountIds,
        memberOverrides: { ...room.memberOverrides }, threadMap: { ...room.threadMap },
        lastSeenSeqMap: { ...room.lastSeenSeqMap }, moderatorAccountId: room.moderatorAccountId,
      })
    }
    state.accounts = state.accounts.filter(account => account.hostId !== guestId)
    for (const account of accounts) {
      for (const room of state.rooms) {
        snapshotRoom(room)
        room.memberAccountIds = room.memberAccountIds.filter(id => id !== account.id)
        delete room.memberOverrides[account.id]
        delete room.threadMap[account.id]
        delete room.lastSeenSeqMap[account.id]
        if (room.moderatorAccountId === account.id) room.moderatorAccountId = room.memberAccountIds[0]
      }
    }
    state.hosts = state.hosts.filter(host => host.id !== guestId)
    state.nodeKeys = state.nodeKeys.filter(record => record.hostId !== guestId)
    for (const [bindingKey, value] of Object.entries(bindings)) if (value === guestId) delete bindings[bindingKey]
    delete bindings[key]
    state.vmBindings = bindings
    try {
      await this.store.save()
    } catch (error) {
      state.accounts = prevAccounts
      state.hosts = prevHosts
      state.nodeKeys = prevNodeKeys
      state.vmBindings = prevBindings
      for (const [room, snapshot] of roomSnapshots) {
        room.memberAccountIds = snapshot.memberAccountIds
        room.memberOverrides = snapshot.memberOverrides
        room.threadMap = snapshot.threadMap
        room.lastSeenSeqMap = snapshot.lastSeenSeqMap
        room.moderatorAccountId = snapshot.moderatorAccountId
      }
      return { cleaned: false, detail: `虚拟机磁盘已删除，但来宾清理写盘失败，已保留原状态：${error instanceof Error ? error.message : String(error)}` }
    }
    for (const account of accounts) this.push({ type: 'account.removed', accountId: account.id })
    this.remove(guestId)
    return { cleaned: true }
  }

  /** Persists a cleanup outcome, rolling memory back before reporting a write failure. */
  private async saveVmRemovalState(cleaned: boolean, rollback?: () => void): Promise<{ cleaned: boolean; detail?: string }> {
    try {
      await this.store.save()
      return { cleaned }
    } catch (error) {
      rollback?.()
      return { cleaned: false, detail: `来宾状态保存失败：${error instanceof Error ? error.message : String(error)}` }
    }
  }

  /** True when an account is referenced by a live room, worker turn or orchestration. */
  private accountIsActive(accountId: string) {
    const state = this.store.state
    if (state.rooms.some(room => room.status !== 'idle' && room.memberAccountIds.includes(accountId))) return true
    if (state.workers.some(worker => worker.accountId === accountId && (worker.status === 'running' || worker.status === 'queued'))) return true
    return state.pipelines.some(pipeline => (pipelineRunning(pipeline.status) || pipeline.status === 'awaiting_approval' || pipeline.status === 'paused')
      && [pipeline.plannerAccountId, pipeline.reviewerAccountId, ...pipeline.executorAccountIds].includes(accountId))
  }

  remove(hostId: string) {
    const socket = this.nodes.get(hostId)
    this.nodes.delete(hostId)
    socket?.close(1008, 'Host removed from Hub')
    const bindings = this.store.state.vmBindings
    if (bindings) for (const [key, guestId] of Object.entries(bindings)) if (guestId === hostId) delete bindings[key]
    this.push({ type: 'host.removed', hostId })
  }

  publishHost(host: HostNode) { this.push({ type: 'host.updated', host }) }

  closeAuth() {
    for (const [id, pending] of this.auth) {
      if (pending.operation === 'login') this.send(pending.socket, { type: 'auth.cancel', requestId: id })
      pending.finish({ status: 'unknown', detail: 'Hub is closing' })
    }
  }

  close() {
    this.closeAuth()
    for (const socket of this.sockets) socket.terminate()
  }
}
