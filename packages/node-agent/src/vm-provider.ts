import { VM_PACKS, type VmActionResult, type VmCreateOptions, type VmEngine, type VmEnvStatus, type VmIsolationProfile, type VmPackId } from '@agent-mesh/shared'

/** Lowercase slug accepted for a managed guest name. */
export const VM_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/u
/** Only distros owned by AgentMesh may be started, stopped or unregistered. */
export const MANAGED_VM_PATTERN = /^amesh-[a-z0-9][a-z0-9-]{0,31}$/u
export const MANAGED_VM_PREFIX = 'amesh-'
const PROXY_PROTOCOLS = new Set(['http:', 'https:', 'socks5:'])
const PROXY_SCHEMES = new Set(['http://', 'https://', 'socks5://'])

export type VmEmitter = (message: string) => void

export interface VmOperationContext {
  /** Hub endpoint reachable from inside the guest. */
  hubUrl: string
  /** One-time, VM-scoped join token; only ever forwarded to the guest through environment variables. */
  pairToken: string
  /** SHA-256 of the exact `join-linux.sh` payload the guest must verify before executing. */
  scriptSha256?: string
  /** Absolute deadline after which queued work must not start. */
  deadlineAt?: number
  packs?: VmPackId[]
  proxyUrl?: string
  /** Hub-issued cancellation signal for long-running steps. */
  signal?: AbortSignal
}

/**
 * Lightweight extension point: phase one ships `WslVmProvider`, later phases can
 * register Hyper-V or harness providers without touching the Hub or UI.
 */
export interface VmProvider {
  readonly engine: VmEngine
  inspect(signal?: AbortSignal): Promise<VmEnvStatus>
  setup(emit: VmEmitter, distro?: string, signal?: AbortSignal): Promise<VmActionResult>
  create(options: VmCreateOptions, context: VmOperationContext, emit: VmEmitter, signal?: AbortSignal): Promise<VmActionResult>
  start(name: string, context: VmOperationContext, emit: VmEmitter, signal?: AbortSignal): Promise<VmActionResult>
  stop(name: string, emit: VmEmitter, signal?: AbortSignal): Promise<VmActionResult>
  remove(name: string, emit: VmEmitter, signal?: AbortSignal): Promise<VmActionResult>
  healthCheck(name: string, emit: VmEmitter, signal?: AbortSignal): Promise<VmActionResult>
  applyIsolation(name: string, profile: VmIsolationProfile, emit: VmEmitter, signal?: AbortSignal): Promise<VmActionResult>
  launchBrowser(name: string, url: string, emit: VmEmitter, signal?: AbortSignal): Promise<VmActionResult>
  /** Releases host-side resources such as keepalive child processes. */
  dispose?(): void | Promise<void>
}

/**
 * Accepts a bare slug or an already prefixed name and returns the canonical
 * managed name. Anything outside the strict lowercase slug allowlist throws.
 */
export function normalizeVmName(raw: string): string {
  if (typeof raw !== 'string') throw new Error('虚拟主机名称必须是字符串。')
  const trimmed = raw.trim().toLowerCase()
  const slug = trimmed.startsWith(MANAGED_VM_PREFIX) ? trimmed.slice(MANAGED_VM_PREFIX.length) : trimmed
  if (!VM_NAME_PATTERN.test(slug)) {
    throw new Error('虚拟主机名称只能使用小写字母、数字和短横线，长度 1-32，且以字母或数字开头。')
  }
  return `${MANAGED_VM_PREFIX}${slug}`
}

/** Guards every destructive WSL operation against user-owned distros such as `Ubuntu`. */
export function isManagedVmName(name: string): boolean {
  return typeof name === 'string' && MANAGED_VM_PATTERN.test(name)
}

export function validateProxyUrl(raw?: string | null): string | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'string') throw new Error('代理地址必须是字符串。')
  if (!raw.trim()) return undefined
  // Validate the raw value first: a trailing newline must never be trimmed away.
  if (/[\s'"]/u.test(raw) || /[\u0000-\u001f\u007f]/u.test(raw)) {
    throw new Error('代理地址不能包含空白、换行、引号或控制字符。')
  }
  if (![...PROXY_SCHEMES].some(scheme => raw.toLowerCase().startsWith(scheme))) {
    throw new Error('代理地址必须以 http://、https:// 或 socks5:// 开头。')
  }
  let url: URL
  try { url = new URL(raw) } catch { throw new Error('代理地址必须是合法的 URL。') }
  if (!PROXY_PROTOCOLS.has(url.protocol) || !url.hostname) throw new Error('代理地址仅支持 http、https 或 socks5 协议，且必须包含主机名。')
  return url.href
}

/**
 * Shared template-distro contract for the Hub and the node. Distro names may
 * contain spaces (for example `Ubuntu 22.04 LTS`) but must stay a single argv
 * token without control characters and must not look like a CLI option.
 */
export function isValidTemplateName(raw: unknown): raw is string {
  return typeof raw === 'string' && raw.length > 0 && raw.length <= 64 && raw.trim() === raw
    && !raw.startsWith('-') && !/[\u0000-\u001f\u007f]/u.test(raw)
}

/** Strict allowlist for one-click WSL distro installation. */
export const INSTALL_DISTRO_PATTERN = /^[A-Za-z0-9._-]{1,40}$/u

export function isInstallDistroName(raw: unknown): raw is string {
  return typeof raw === 'string' && INSTALL_DISTRO_PATTERN.test(raw)
}

/** Only declarative `VM_PACKS` entries may be installed inside a guest. */
export function validatePacks(raw?: unknown): VmPackId[] {
  if (raw === undefined || raw === null) return []
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(',') : undefined
  if (!list) throw new Error('预装套件必须是数组或逗号分隔字符串。')
  const packs: VmPackId[] = []
  for (const item of list) {
    if (typeof item !== 'string') throw new Error('预装套件必须由字符串组成。')
    const id = item.trim()
    if (!id) continue
    if (!VM_PACKS.some(pack => pack === id)) throw new Error(`不支持的预装套件：${id}`)
    if (!packs.includes(id as VmPackId)) packs.push(id as VmPackId)
  }
  return packs
}
