import { execFile, spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { lstat, mkdir, open, readFile, readdir, realpath, rename, rm, stat, statfs, writeFile } from 'node:fs/promises'
import { createServer, isIPv4, isIPv6, type Server } from 'node:net'
import { homedir, networkInterfaces } from 'node:os'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { VmActionResult, VmCreateOptions, VmEngine, VmEnvStatus, VmInstance, VmPackId } from '@agent-mesh/shared'
import { readWindowsSystemProxy, type WindowsProxyConfig } from './windows-proxy.js'
import { buildCleanBrowserArgs, buildCleanBrowserPreferences, discoverWindowsBrowser, evaluateVmHealth, HEALTH_CHECK_SCRIPT, isPublicIpv4, localeToBrowserLang, parseHealthSample, probeHyperV, redactProxyUrl, redactUrlCredentials, validateBrowserUrl, validateIsolationProfile, type VmHealthSample } from './vm-isolation.js'
import { isInstallDistroName, isManagedVmName, isValidTemplateName, MANAGED_VM_PREFIX, normalizeVmName, validatePacks, validateProxyUrl, type VmEmitter, type VmOperationContext, type VmProvider } from './vm-provider.js'

export interface ExecRequest {
  env: NodeJS.ProcessEnv
  input?: string
  timeoutMs?: number
  signal?: AbortSignal
  /** `buffer` keeps raw bytes so UTF-16LE output can be decoded correctly. */
  encoding?: 'utf8' | 'buffer'
  onStdout?: (chunk: string) => void
  onStderr?: (chunk: string) => void
}

export interface ExecResult {
  stdout: string | Buffer
  stderr: string | Buffer
}

/** Injectable process runner; production uses `execFile`, tests use a stub. */
export type ExecRunner = (file: string, args: string[], request: ExecRequest) => Promise<ExecResult>

/** Injectable keepalive spawner; tests use it to observe options without starting WSL. */
export type KeepaliveSpawner = (file: string, args: string[], options: SpawnOptions) => ChildProcess

export type WslDistroState = 'running' | 'stopped' | 'installing' | 'exporting' | 'converting' | 'uninstalling'

export interface WslDistroEntry {
  name: string
  state: WslDistroState
  /** Original state token from `wsl --list --verbose` (e.g. `Exporting`), never normalised away. */
  rawState: string
  version?: number
  default: boolean
}

export interface WslVmProviderOptions {
  /** Managed data root; injectable so unit tests never touch the real profile. */
  root?: string
  run?: ExecRunner
  platform?: NodeJS.Platform
  systemProxy?: () => Promise<WindowsProxyConfig | undefined>
  /** Reads the Lxss registry BasePath for one distro; injectable so tests never touch the registry. */
  lxssBasePath?: (name: string) => Promise<string | undefined>
  /** Local adapter addresses; injectable so the local-vs-remote Hub decision is testable. */
  localAddresses?: () => string[]
  /** Replaces `spawn` for the hidden keepalive client; unit tests must not start real WSL. */
  spawnKeepalive?: KeepaliveSpawner
  /** Replaces `spawn` for the clean browser; tests must never open a GUI. */
  spawnBrowser?: KeepaliveSpawner
  /** Resolves whether a whitelisted browser exists; tests never probe real install paths. */
  browserExists?: (path: string) => boolean | Promise<boolean>
}

interface VmMeta {
  managedBy: 'agent-mesh'
  name: string
  packs: VmPackId[]
  installedPacks: VmPackId[]
  proxyUrl?: string
  createdAt: string
  /** Set until the cloned template identity and CLI login state have been removed. */
  needsCleanInit?: boolean
  /** Positive confirmation; `false`/missing on a clone is treated as "must clean". */
  identityCleaned?: boolean
  isolation?: import('@agent-mesh/shared').VmIsolationProfile
  lastHealth?: import('@agent-mesh/shared').VmEnvHealthReport
}

const DISTRO_STATE_ALIASES: ReadonlyMap<string, WslDistroState> = new Map([
  ['running', 'running'], ['stopped', 'stopped'], ['installing', 'installing'],
  ['exporting', 'exporting'], ['converting', 'converting'], ['uninstalling', 'uninstalling'],
])
const MIB = 1024 * 1024
const GiB = 1024 * 1024 * 1024
const WSL_TIMEOUT = 15_000
const LONG_TIMEOUT = 60 * 60_000
const LOCK_TIMEOUT = 10 * 60_000
/** Cloned images must lose both pairing identity and CLI login state before first boot. */
const IDENTITY_FILES = '/var/lib/agent-mesh/node-identity.json /root/.agent-mesh/node-identity.json /root/.codex/auth.json /home/*/.codex/auth.json'

/** Static guest bootstrap. Every dynamic value arrives through WSLENV env vars. */
const START_SCRIPT = [
  'set -eu',
  'HUB_URL="${AMESH_HUB_URL:?缺少 Hub 地址}"',
  'PAIR_TOKEN="${AMESH_PAIR_TOKEN:?缺少配对令牌}"',
  'SCRIPT_SHA256="${AMESH_SCRIPT_SHA256:?缺少引导脚本校验值}"',
  'export HUB_URL',
  'export AGENT_MESH_HUB="$HUB_URL"',
  'export AGENT_MESH_PAIR_TOKEN="$PAIR_TOKEN"',
  'export AMESH_VM_NAME="${AMESH_VM_NAME:-$(hostname)}"',
  'export AMESH_VM_TAGS="${AMESH_VM_TAGS:-虚拟主机,Linux}"',
  'export AMESH_VM_PACKS="${AMESH_VM_PACKS:-}"',
  'export NO_PROXY="${AMESH_NO_PROXY:-localhost,127.0.0.1,::1}"',
  'export no_proxy="$NO_PROXY"',
  'if [ -n "${AMESH_PROXY_URL:-}" ]; then',
  '  export HTTP_PROXY="$AMESH_PROXY_URL" HTTPS_PROXY="$AMESH_PROXY_URL" ALL_PROXY="$AMESH_PROXY_URL"',
  '  export http_proxy="$AMESH_PROXY_URL" https_proxy="$AMESH_PROXY_URL" all_proxy="$AMESH_PROXY_URL"',
  'fi',
  'if ! command -v curl >/dev/null 2>&1; then',
  '  if command -v apt-get >/dev/null 2>&1; then',
  '    DEBIAN_FRONTEND=noninteractive apt-get update -qq >/dev/null 2>&1 || true',
  '    DEBIAN_FRONTEND=noninteractive apt-get install -y -qq curl >/dev/null 2>&1 || true',
  '  fi',
  'fi',
  'if ! command -v curl >/dev/null 2>&1; then echo "虚拟机内缺少 curl，请先安装 curl 后重试。" >&2; exit 1; fi',
  'probe_hub() {',
  '  curl --noproxy \'*\' --proto \'=http,https\' --max-redirs 0 -fsS --connect-timeout 2 --max-time 4 "$1/api/health" 2>/dev/null | grep -q \'"status"[[:space:]]*:[[:space:]]*"ok"\'',
  '}',
  'printf \'%s\\n\' "[AgentMesh] 正在探测 Hub 连通性（$HUB_URL）…"',
  'if ! probe_hub "$HUB_URL"; then',
  '  HUB_AUTHORITY="${HUB_URL#*://}"',
  '  HUB_AUTHORITY="${HUB_AUTHORITY%%/*}"',
  '  case "$HUB_AUTHORITY" in',
  '    *:*) HUB_HOST="${HUB_AUTHORITY%:*}"; HUB_PORT="${HUB_AUTHORITY##*:}" ;;',
  '    *) HUB_HOST="$HUB_AUTHORITY"; case "$HUB_URL" in https://*) HUB_PORT=443 ;; *) HUB_PORT=80 ;; esac ;;',
  '  esac',
  '  HUB_SCHEME="${HUB_URL%%://*}"',
  '  case "$HUB_HOST" in',
  '    127.0.0.1|localhost|\\[::1\\]) HUB_LOOPBACK=1 ;;',
  '    *) HUB_LOOPBACK=0 ;;',
  '  esac',
  '  if [ "$HUB_LOOPBACK" = "1" ] || [ "${AMESH_ALLOW_GATEWAY_FALLBACK:-0}" = "1" ]; then',
  '    GATEWAY="$(ip route show default 2>/dev/null | awk \'{print $3; exit}\')"',
  '    if [ -n "$GATEWAY" ]; then',
  '      export NO_PROXY="${NO_PROXY:-},$GATEWAY"',
  '      export no_proxy="$NO_PROXY"',
  '    fi',
  '    if [ -n "$GATEWAY" ] && probe_hub "$HUB_SCHEME://$GATEWAY:$HUB_PORT"; then',
  '      HUB_URL="$HUB_SCHEME://$GATEWAY:$HUB_PORT"',
  '      export HUB_URL',
  '      export AGENT_MESH_HUB="$HUB_URL"',
  '      printf \'%s\\n\' "[AgentMesh] 主 Hub 地址不可达，已自动回退到 WSL 网关地址 $HUB_URL。"',
  '    else',
  '      printf \'%s\\n\' "[AgentMesh] Hub 地址 $HUB_URL 在虚拟机内不可达，WSL 网关回退也失败；请检查 Hub 监听地址、端口与 Windows 防火墙。" >&2',
  '      exit 1',
  '    fi',
  '  else',
  '    printf \'%s\\n\' "[AgentMesh] Hub 地址 $HUB_URL 在虚拟机内不可达；该地址不是本机 Hub，已跳过 WSL 网关回退，请检查 Hub 监听地址、端口与 Windows 防火墙。" >&2',
  '    exit 1',
  '  fi',
  'fi',
  'TMP_SCRIPT="$(mktemp)"',
  'trap \'rm -f "$TMP_SCRIPT"\' EXIT',
  'printf \'header = "Authorization: Bearer %s"\\n\' "$PAIR_TOKEN" | curl --proto \'=http,https\' --max-redirs 0 -fsSL --retry 3 -K - -o "$TMP_SCRIPT" -- "$HUB_URL/bootstrap/join-linux.sh"',
  'printf \'%s  %s\\n\' "$SCRIPT_SHA256" "$TMP_SCRIPT" | sha256sum -c - >/dev/null 2>&1 || { echo "引导脚本校验失败，已中止执行。" >&2; exit 1; }',
  'bash "$TMP_SCRIPT"',
  '',
].join('\n')

const STOP_SCRIPT = [
  'set +e',
  'if [ "$(id -u)" -eq 0 ] && command -v systemctl >/dev/null 2>&1; then',
  '  systemctl stop agent-mesh-node.service >/dev/null 2>&1 || true',
  'fi',
  'if [ -f /run/agent-mesh-node.pid ]; then',
  '  PID="$(cat /run/agent-mesh-node.pid 2>/dev/null)"',
  '  if [ -n "$PID" ] && kill -0 "$PID" 2>/dev/null; then',
  '    CMDLINE="$(tr \'\\0\' \' \' < "/proc/$PID/cmdline" 2>/dev/null || true)"',
  '    case "$CMDLINE" in',
  '      *packages/node-agent/dist/cli.js*) kill "$PID" 2>/dev/null ;;',
  '    esac',
  '  fi',
  '  rm -f /run/agent-mesh-node.pid',
  'fi',
  'exit 0',
  '',
].join('\n')

const defaultRunner: ExecRunner = (file, args, request) => new Promise((resolve, reject) => {
  const options = { env: request.env, windowsHide: true, maxBuffer: 64 * 1024 * 1024, timeout: request.timeoutMs, signal: request.signal }
  const done = (error: Error | null, stdout: string | Buffer, stderr: string | Buffer) => {
    if (error) {
      // Keep the whole message here; callers redact secrets first and only then bound the length.
      const detail = `${bufferText(stderr)}${bufferText(stdout)}`.trim() || error.message
      reject(new Error(`${file} 执行失败：${detail}`))
      return
    }
    resolve({ stdout: stdout ?? '', stderr: stderr ?? '' })
  }
  const child = request.encoding === 'buffer'
    ? execFile(file, args, { ...options, encoding: 'buffer' }, done)
    : execFile(file, args, { ...options, encoding: 'utf8' }, done)
  // Race note: execFile usually resolves before the final writeback can be
  // consumed, so health/apply consumers opt into stdout streaming below.
  child.stdout?.resume()
  child.stderr?.resume()
  child.stdout?.on('data', (chunk: Buffer | string) => request.onStdout?.(chunk.toString()))
  child.stderr?.on('data', (chunk: Buffer | string) => request.onStderr?.(chunk.toString()))
  child.stdin?.end(request.input ?? '')
})

const bufferText = (value: string | Buffer | undefined) => value === undefined ? '' : typeof value === 'string' ? value : value.toString('utf8')

/** Decodes raw wsl.exe bytes by BOM/NUL evidence instead of trusting a single codec. */
function decodeWslOutput(input: string | Buffer): string {
  if (typeof input === 'string') {
    if (!input.includes('\u0000')) return input.startsWith('\uFEFF') ? input.slice(1) : input
    // A latin1 view of UTF-16LE bytes; strip the BOM char before re-decoding.
    return decodeWslBytes(Buffer.from(input.replace(/^\uFEFF/u, ''), 'latin1'))
  }
  return decodeWslBytes(input)
}

function decodeWslBytes(bytes: Buffer): string {
  if (bytes.length >= 2 && bytes[0] === 0xFF && bytes[1] === 0xFE) return bytes.subarray(2).toString('utf16le')
  if (bytes.length >= 3 && bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF) return bytes.subarray(3).toString('utf8')
  let zeros = 0
  for (let index = 0; index < bytes.length; index++) if (bytes[index] === 0) zeros++
  if (bytes.length > 8 && zeros > bytes.length / 8) return bytes.toString('utf16le')
  return bytes.toString('utf8')
}

/**
 * Parses `wsl.exe --list --verbose` output. The state/version pair is anchored
 * on the right so distro names with spaces (including CJK names) survive, and
 * transitional states such as `Installing` are reported instead of dropped.
 */
export function parseWslListVerbose(output: string | Buffer): WslDistroEntry[] {
  const entries: WslDistroEntry[] = []
  if (typeof output !== 'string' && !Buffer.isBuffer(output)) return entries
  const text = decodeWslOutput(output).replace(/^\uFEFF/u, '').replace(/\r\n?/gu, '\n')
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim()
    if (!line) continue
    const isDefault = line.startsWith('*')
    const body = (isDefault ? line.slice(1) : line).trim()
    const withVersion = /^(.+?)\s+([A-Za-z]+)\s+(\d+)$/u.exec(body)
    const withoutVersion = withVersion ? undefined : /^(.+?)\s+([A-Za-z]+)$/u.exec(body)
    const match = withVersion ?? withoutVersion
    if (!match) continue
    const name = match[1]!.trim()
    const rawState = match[2]!
    const state = DISTRO_STATE_ALIASES.get(rawState.toLowerCase())
    if (!name || !state || /^name$/iu.test(name)) continue
    const version = withVersion ? Number(withVersion[3]) : undefined
    entries.push({ name, state, rawState, ...(version !== undefined ? { version } : {}), default: isDefault })
  }
  return entries
}

/**
 * Extracts one distro's `BasePath` from `reg.exe query ...\Lxss /s` output.
 * Blocks are separated by blank lines; names are matched case-insensitively.
 */
export function parseLxssBasePath(output: string | Buffer, name: string): string | undefined {
  const text = decodeWslOutput(output).replace(/^\uFEFF/u, '').replace(/\r\n?/gu, '\n')
  for (const block of text.split(/\n{2,}/u)) {
    const distro = /^\s*DistributionName\s+REG_SZ\s+(.+)$/imu.exec(block)?.[1]?.trim()
    if (!distro || distro.toLowerCase() !== name.toLowerCase()) continue
    const basePath = /^\s*BasePath\s+REG_SZ\s+(.+)$/imu.exec(block)?.[1]?.trim()
    if (basePath) return basePath
  }
  return undefined
}

/** Strips the Win32 long-path prefix and normalises separators/case for path comparison. */
function normalizeWindowsPath(value: string) {
  return value.replace(/^\\\\\?\\/u, '').replace(/\//gu, '\\').replace(/\\+$/u, '').toLowerCase()
}

const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex')
const stripNoise = (chunk: string) => chunk.replaceAll('\u0000', '').replace(/[\r\n]+/gu, ' ').trim()
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error)
/** Bounded text for paths that never carry credentials; the start path redacts before slicing. */
const boundedError = (error: unknown) => errorText(error).slice(0, 800)
const shellQuote = (value: string) => `'${value.replaceAll("'", "'\"'\"'")}'`


function strictProxyEndpoint(proxyUrl: string): { rawHost: string; port: string } {
  let url: URL
  try { url = new URL(proxyUrl) } catch { throw new Error('严格模式代理地址不合法。') }
  const rawHost = url.hostname.replace(/^\[|\]$/gu, '').toLowerCase()
  if (!rawHost) throw new Error('严格模式代理地址缺少主机名。')
  if (isIPv6(rawHost)) throw new Error('严格模式已禁用 IPv6，代理必须使用 IPv4 地址或可解析为 IPv4 的域名。')
  const port = url.port || (url.protocol === 'https:' ? '443' : url.protocol === 'http:' ? '80' : '1080')
  return { rawHost, port }
}

export async function resolveStrictProxyIpv4s(proxyUrl: string): Promise<string[]> {
  const { rawHost } = strictProxyEndpoint(proxyUrl)
  if (isIPv4(rawHost)) return [rawHost]

  const records = await lookup(rawHost, { family: 4, all: true }).catch(() => {
    throw new Error('严格模式无法解析代理域名的 IPv4 地址，已拒绝生成防火墙规则。')
  })
  const addresses = [...new Set(records.map(({ address }) => address))]
  if (!addresses.length || addresses.some((address) => !isIPv4(address))) {
    throw new Error('严格模式代理域名未返回有效的 IPv4 地址列表，已拒绝生成防火墙规则。')
  }
  return addresses
}

/** Builds the strict guest egress firewall: disable IPv6, install AMESH_ISOLATION. */
function strictProxyFirewallScript(proxyUrl: string, resolvedProxyIps?: string[]): string {
  return ['set -eu', ...strictProxyFirewallLines(proxyUrl, resolvedProxyIps)].join('\n')
}

function strictProxyFirewallLines(proxyUrl: string, resolvedProxyIps?: string[]): string[] {
  const { rawHost, port } = strictProxyEndpoint(proxyUrl)
  const proxyIps = resolvedProxyIps?.length ? [...new Set(resolvedProxyIps)] : isIPv4(rawHost) ? [rawHost] : []
  if (!proxyIps.length) throw new Error('严格模式域名代理必须先解析出具体 IPv4 地址。')
  if (proxyIps.some((address) => !isIPv4(address))) {
    throw new Error('严格模式代理目标必须是合法的 IPv4 地址。')
  }

  const safePort = shellQuote(port)
  const lines: string[] = [
    'command -v iptables >/dev/null 2>&1 || { echo "missing iptables" >&2; exit 1; }',
    'command -v ip >/dev/null 2>&1 || { echo "missing ip" >&2; exit 1; }',
    'sysctl -w net.ipv6.conf.all.disable_ipv6=1 net.ipv6.conf.default.disable_ipv6=1 >/dev/null 2>&1',
    'ipv6_out="$(ip -6 -o addr show scope global)"',
    'if [ -n "$(printf \'%s\' "$ipv6_out" | tr -d \'[:space:]\')" ]; then echo "检测到全局 IPv6 地址" >&2; exit 1; fi',
    'iptables -D OUTPUT -j AMESH_ISOLATION >/dev/null 2>&1 || true',
    'iptables -F AMESH_ISOLATION >/dev/null 2>&1 || true',
    'iptables -X AMESH_ISOLATION >/dev/null 2>&1 || true',
    'iptables -N AMESH_ISOLATION',
    'iptables -A AMESH_ISOLATION -o lo -j ACCEPT',
    'iptables -A AMESH_ISOLATION -p udp --dport 53 -j REJECT',
    'iptables -A AMESH_ISOLATION -p tcp --dport 53 -j REJECT',
    'iptables -A AMESH_ISOLATION -p udp --dport 853 -j REJECT',
    'iptables -A AMESH_ISOLATION -p tcp --dport 853 -j REJECT',
  ]
  for (const address of proxyIps) {
    const destination = shellQuote(`${address}/32`)
    lines.push(
      `iptables -A AMESH_ISOLATION -p tcp -d ${destination} --dport ${safePort} -j ACCEPT`,
      `iptables -A AMESH_ISOLATION -p udp -d ${destination} --dport ${safePort} -j ACCEPT`,
    )
  }
  for (const net of ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '169.254.0.0/16', '100.64.0.0/10']) {
    lines.push(`iptables -A AMESH_ISOLATION -d ${net} -j ACCEPT`)
  }
  lines.push(
    'iptables -A AMESH_ISOLATION -j REJECT',
    'iptables -I OUTPUT 1 -j AMESH_ISOLATION',
  )
  return lines
}

function mergeIsolationProfile(previous: VmInstance['isolation'], patch: VmInstance['isolation']): NonNullable<VmInstance['isolation']> {
  const merged: NonNullable<VmInstance['isolation']> = { ...previous }
  for (const key of Object.keys(patch ?? {}) as Array<keyof typeof merged>) {
    const value = patch?.[key]
    if (value === undefined) continue
    if (value === '') delete merged[key]
    else Object.assign(merged, { [key]: value })
  }
  return merged
}

/** Guest root isolation script: safe parent dirs + atomic same-directory writes. */
function buildIsolationScript(targetTimezone: string | undefined, locale: string, proxyUrl: string | undefined, strictProxy: boolean, resolvedProxyIps?: string[]): string {
  const tz = targetTimezone || 'UTC'
  const lines: string[] = [
    'set -eu',
    'localtime_tmp=""; timezone_tmp=""; locale_tmp=""; profile_tmp=""; no_ipv6_tmp=""',
    'trap \'rm -f "$localtime_tmp" "$timezone_tmp" "$locale_tmp" "$profile_tmp" "$no_ipv6_tmp" 2>/dev/null || true\' EXIT',
    '[ ! -L /etc ] && [ -d /etc ] || { echo "/etc 不可信，已拒绝写入" >&2; exit 1; }',
    'for d in /etc/default /etc/profile.d /etc/sysctl.d; do',
    '  if [ -e "$d" ]; then [ ! -L "$d" ] && [ -d "$d" ] || { echo "$d 是符号链接或非目录，已拒绝写入" >&2; exit 1; }; else mkdir -p "$d" && [ ! -L "$d" ] && [ -d "$d" ] || { echo "$d 创建失败" >&2; exit 1; }; fi',
    'done',
    `target_tz=${shellQuote(tz)}`,
    `[ -f "/usr/share/zoneinfo/$target_tz" ] || { echo "目标时区不存在" >&2; exit 1; }`,
    'localtime_tmp="$(mktemp -u /etc/.amesh-lt.XXXXXX)"',
    'ln -s "/usr/share/zoneinfo/$target_tz" "$localtime_tmp"',
    'mv -fT "$localtime_tmp" /etc/localtime',
    'localtime_tmp=""',
    'timezone_tmp="$(mktemp /etc/.amesh-tz.XXXXXX)"',
    `printf '%s\\n' "$target_tz" > "$timezone_tmp"`,
    'chmod 644 "$timezone_tmp"',
    'mv -fT "$timezone_tmp" /etc/timezone',
    'timezone_tmp=""',
    `locale=${shellQuote(locale)}`,
    'locale_tmp="$(mktemp /etc/default/.amesh-locale.XXXXXX)"',
    `printf 'LANG=%s\\nLC_ALL=%s\\n' "$locale" "$locale" > "$locale_tmp"`,
    'chmod 644 "$locale_tmp"',
    'mv -fT "$locale_tmp" /etc/default/locale',
    'locale_tmp=""',
    'profile_tmp="$(mktemp /etc/profile.d/.amesh-iso.XXXXXX)"',
    `printf 'export TZ=%s\\nexport LANG=%s\\nexport LC_ALL=%s\\nexport LANGUAGE=%s\\n' "$target_tz" "$locale" "$locale" "$locale" > "$profile_tmp"`,
    'chmod 644 "$profile_tmp"',
    'mv -fT "$profile_tmp" /etc/profile.d/agent-mesh-isolation.sh',
    'profile_tmp=""',
  ]
  if (strictProxy) {
    if (!proxyUrl) throw new Error('严格模式缺少可用代理，已拒绝写入净化配置。')
    lines.push(
      'no_ipv6_tmp="$(mktemp /etc/sysctl.d/.amesh-ipv6.XXXXXX)"',
      `printf 'net.ipv6.conf.all.disable_ipv6=1\\nnet.ipv6.conf.default.disable_ipv6=1\\n' > "$no_ipv6_tmp"`,
      'chmod 644 "$no_ipv6_tmp"',
      'mv -fT "$no_ipv6_tmp" /etc/sysctl.d/99-agent-mesh-no-ipv6.conf',
      'no_ipv6_tmp=""',
      ...strictProxyFirewallLines(proxyUrl, resolvedProxyIps),
    )
  } else {
    lines.push(
      'if command -v iptables >/dev/null 2>&1; then',
      '  iptables -D OUTPUT -j AMESH_ISOLATION >/dev/null 2>&1 || true',
      '  iptables -F AMESH_ISOLATION >/dev/null 2>&1 || true',
      '  iptables -X AMESH_ISOLATION >/dev/null 2>&1 || true',
      'fi',
    )
  }
  return lines.join('\n')
}
/** Keeps complete lines buffered so a secret split across chunks is still removed. */
class SecretRedactor {
  private readonly secrets: string[]

  constructor(secrets: Array<string | undefined>) {
    this.secrets = [...new Set(secrets.filter((secret): secret is string => typeof secret === 'string' && secret.length >= 8))]
      .sort((left, right) => right.length - left.length)
  }

  get maxLength() {
    return this.secrets[0]?.length ?? 0
  }

  text(value: string) {
    return this.secrets.reduce((current, secret) => current.split(secret).join('***'), value)
  }
}

/** Redacts complete lines and retains a safe overlap tail on oversized partial lines so split secrets/credentials never leak. */
function lineSink(redact: SecretRedactor, emit: VmEmitter, limit = 500) {
  let buffer = ''
  const clean = (line: string) => redactUrlCredentials(redact.text(stripNoise(line))).slice(0, limit)
  const overlap = Math.max(redact.maxLength, 128)
  return {
    push(chunk: string) {
      buffer += chunk
      let index = buffer.indexOf('\n')
      while (index >= 0) {
        const line = clean(buffer.slice(0, index))
        buffer = buffer.slice(index + 1)
        if (line) emit(line)
        index = buffer.indexOf('\n')
      }
      if (buffer.length > 16_384) {
        // Redact the whole buffered window before splitting so a token or URL credential straddling the cut is never exposed.
        const redacted = redactUrlCredentials(redact.text(buffer))
        const cut = Math.max(0, redacted.length - overlap)
        const line = clean(redacted.slice(0, cut))
        buffer = redacted.slice(cut)
        if (line) emit(line)
      }
    },
    flush() {
      const line = clean(buffer)
      buffer = ''
      if (line) emit(line)
    },
  }
}

function isInside(root: string, target: string) {
  const rel = relative(root, target)
  return !!rel && !isAbsolute(rel) && !rel.split(/[\\/]/u).includes('..')
}

/**
 * In-process FIFO queues keyed by the normalised data root. The Windows named
 * pipe below is the cross-process mutex; this chain only makes same-process
 * callers queue strictly in arrival order instead of racing on the pipe.
 */
const vmLockQueues = new Map<string, Promise<void>>()
const VM_LOCK_PIPE_PREFIX = '\\\\.\\pipe\\agent-mesh-vm-lock-'

/** Kernel-reclaimed mutex name: no lock file can ever go stale after a crash. */
const vmLockPipePath = (realRoot: string) => `${VM_LOCK_PIPE_PREFIX}${sha256(normalizeWindowsPath(realRoot)).slice(0, 24)}`

function abortSignalError(signal: AbortSignal) {
  return signal.reason instanceof Error ? signal.reason : new Error('虚拟主机操作已取消。')
}

/** Rejects as soon as the signal aborts, instead of waiting out a long critical section. */
function waitForAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(abortSignalError(signal))
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener('abort', onAbort)
      reject(abortSignalError(signal))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      value => { signal.removeEventListener('abort', onAbort); resolve(value) },
      error => { signal.removeEventListener('abort', onAbort); reject(error) },
    )
  })
}

async function withVmLockQueue<T>(key: string, work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const previous = vmLockQueues.get(key) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const tail = previous.then(() => gate)
  vmLockQueues.set(key, tail)
  const finish = () => {
    release()
    if (vmLockQueues.get(key) === tail) vmLockQueues.delete(key)
  }
  try {
    await waitForAbort(previous, signal)
  } catch (error) {
    // Hand the queue position to the next waiter even though this call gave up.
    void previous.then(finish, finish)
    throw error
  }
  if (signal?.aborted) {
    finish()
    throw abortSignalError(signal)
  }
  try {
    return await work()
  } finally {
    finish()
  }
}

/**
 * Opens an exclusive Windows named pipe server. `EADDRINUSE`/`EACCES` means
 * another process (or another privilege level) holds it; retry until the
 * deadline. When the holder dies the kernel closes the pipe immediately.
 */
async function acquireVmLockPipe(pipePath: string, signal?: AbortSignal): Promise<{ server: Server; close: () => Promise<void> }> {
  const deadline = Date.now() + LOCK_TIMEOUT
  for (;;) {
    if (signal?.aborted) throw abortSignalError(signal)
    try {
      return await new Promise<{ server: Server; close: () => Promise<void> }>((resolve, reject) => {
        const sockets = new Set<import('node:net').Socket>()
        const server = createServer(socket => {
          sockets.add(socket)
          socket.once('close', () => sockets.delete(socket))
          socket.destroy()
        })
        const close = () => new Promise<void>(done => {
          for (const socket of sockets) {
            try { socket.destroy() } catch { /* already gone */ }
          }
          sockets.clear()
          let finished = false
          const settle = () => { if (!finished) { finished = true; done() } }
          try { server.close(() => settle()) } catch { settle() }
          const timer = setTimeout(settle, 1000)
          timer.unref?.()
        })
        const onError = (error: NodeJS.ErrnoException) => {
          server.removeListener('listening', onListening)
          server.close(() => undefined)
          reject(error)
        }
        const onListening = () => {
          server.removeListener('error', onError)
          server.on('error', () => undefined)
          resolve({ server, close })
        }
        server.once('error', onError)
        server.once('listening', onListening)
        server.listen({ path: pipePath, exclusive: true })
      })
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'EADDRINUSE' && code !== 'EACCES') throw error
      if (Date.now() >= deadline) throw new Error('另一个进程正在操作虚拟主机目录，请稍后重试。')
      await delay(100, undefined, { signal })
    }
  }
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

/** Collects every address assigned to a local adapter (IPv4 and IPv6). */
function localInterfaceAddresses(): string[] {
  const addresses = new Set<string>()
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) addresses.add(entry.address.toLowerCase())
  }
  return [...addresses]
}

/**
 * A Hub on loopback or on any local adapter address can be reached through the
 * WSL2 NAT gateway when Windows Firewall blocks the LAN address. A remote Hub
 * must never have its pair token redirected to this machine's local gateway.
 */
export function isLocalHubUrl(hubUrl: string, localAddresses: () => string[] = localInterfaceAddresses) {
  let hostname: string
  try {
    hostname = new URL(hubUrl).hostname.toLowerCase()
  } catch {
    return false
  }
  if (LOOPBACK_HOSTS.has(hostname)) return true
  const normalized = hostname.replace(/^\[|\]$/gu, '')
  return localAddresses().some(address => address.replace(/^\[|\]$/gu, '').toLowerCase() === normalized)
}

const baseSlug = (distro: string) => distro.toLowerCase().replace(/[^a-z0-9.-]+/gu, '-').replace(/^-|-$/gu, '').slice(0, 40) || 'linux'
const exists = (path: string) => stat(path).then(() => true).catch(() => false)
const psQuote = (text: string) => `'${text.replaceAll("'", "''")}'`

export class WslVmProvider implements VmProvider {
  readonly engine: VmEngine = 'wsl2'
  private readonly root: string
  private readonly run: ExecRunner
  private readonly platform: NodeJS.Platform
  private readonly systemProxy: () => Promise<WindowsProxyConfig | undefined>
  private readonly lxssBasePath: (name: string) => Promise<string | undefined>
  private readonly localAddresses: () => string[]
  private readonly spawnKeepalive: KeepaliveSpawner
  private readonly spawnBrowser: KeepaliveSpawner
  private readonly browserExists: (path: string) => boolean | Promise<boolean>
  /** Only the real runner may execute the read-only Hyper-V probe; injected runners stay hermetic. */
  private readonly defaultRunner: boolean
  private readonly keepaliveEnabled: boolean
  private readonly keepalives = new Map<string, ChildProcess>()
  private readonly activeBrowsers = new Map<string, { child: ChildProcess; proxyServer: string }>()
  private exitListenerAttached = false
  private readonly onProcessExit = () => { this.dispose() }

  constructor(options: WslVmProviderOptions = {}) {
    this.root = options.root ?? join(process.env.LOCALAPPDATA || homedir(), 'AgentMesh', 'vms')
    this.run = options.run ?? defaultRunner
    this.platform = options.platform ?? process.platform
    this.systemProxy = options.systemProxy ?? readWindowsSystemProxy
    this.lxssBasePath = options.lxssBasePath ?? (name => this.readLxssBasePath(name))
    this.localAddresses = options.localAddresses ?? localInterfaceAddresses
    this.spawnKeepalive = options.spawnKeepalive ?? spawn
    this.spawnBrowser = options.spawnBrowser ?? spawn
    this.browserExists = options.browserExists ?? exists
    this.defaultRunner = options.run === undefined
    // A custom runner proves this is an isolated test instance; only an explicitly
    // injected spawner may create a keepalive there instead of touching real WSL.
    this.keepaliveEnabled = options.run === undefined || options.spawnKeepalive !== undefined
  }

  private get env(): NodeJS.ProcessEnv {
    return { ...process.env, WSL_UTF8: '1' }
  }

  /**
   * Reads the real registration BasePath via PowerShell + Base64(UTF-8).
   * Calling reg.exe directly corrupts non-ASCII user profile paths (e.g. CJK
   * usernames under CP936/GBK in GUI processes); Base64 is pure 7-bit ASCII.
   */
  private async readLxssBasePath(name: string): Promise<string | undefined> {
    if (this.platform !== 'win32') return undefined
    const script = [
      `$target = ${psQuote(name)}`,
      "$root = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss'",
      'if (-not (Test-Path -LiteralPath $root)) { exit 0 }',
      'foreach ($key in Get-ChildItem -LiteralPath $root -ErrorAction SilentlyContinue) {',
      '  $props = Get-ItemProperty -LiteralPath $key.PSPath -ErrorAction SilentlyContinue',
      '  if ($props.DistributionName -and [string]::Equals([string]$props.DistributionName, $target, [System.StringComparison]::OrdinalIgnoreCase)) {',
      '    if ($props.BasePath) { [Console]::Out.Write([System.Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes([string]$props.BasePath))) }',
      '    break',
      '  }',
      '}',
    ].join('; ')
    try {
      const { stdout } = await this.run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
        env: this.env, timeoutMs: WSL_TIMEOUT, encoding: 'utf8',
      })
      const encoded = bufferText(stdout).trim()
      if (!encoded || !/^[A-Za-z0-9+/=]+$/u.test(encoded)) return undefined
      return Buffer.from(encoded, 'base64').toString('utf8').trim() || undefined
    } catch {
      return undefined
    }
  }

  private async distroEntriesChecked(signal?: AbortSignal): Promise<{ ok: true; entries: WslDistroEntry[] } | { ok: false; error: string }> {
    try {
      const { stdout } = await this.run('wsl.exe', ['--list', '--verbose'], {
        env: this.env, timeoutMs: WSL_TIMEOUT, encoding: 'buffer', signal,
      })
      return { ok: true, entries: parseWslListVerbose(stdout) }
    } catch (error) {
      return { ok: false, error: boundedError(error) }
    }
  }

  private async distroEntries(signal?: AbortSignal): Promise<WslDistroEntry[]> {
    const result = await this.distroEntriesChecked(signal)
    return result.ok ? result.entries : []
  }

  async inspect(signal?: AbortSignal): Promise<VmEnvStatus> {
    const hyperv = this.platform === 'win32' && this.defaultRunner
      ? await probeHyperV(this.run as never, this.env, signal).catch(() => undefined)
      : undefined
    if (this.platform !== 'win32') {
      return { engine: 'wsl2', supported: false, wslInstalled: false, templateDistros: [], baseImageCached: false, hyperv,
        detail: '当前主机不是 Windows，暂不支持 WSL2 虚拟主机管理。', vms: [] }
    }
    let wslInstalled = false
    try {
      await this.run('wsl.exe', ['--version'], { env: this.env, timeoutMs: WSL_TIMEOUT, signal })
      wslInstalled = true
    } catch {
      // Very old inbox WSL has no `--version`; `--status` or a successful list still proves it exists.
      try {
        await this.run('wsl.exe', ['--status'], { env: this.env, timeoutMs: WSL_TIMEOUT, signal })
        wslInstalled = true
      } catch { /* wsl.exe missing or the WSL feature is unavailable. */ }
    }
    const distros = await this.distroEntries(signal)
    if (distros.length) wslInstalled = true
    const templateDistros = distros
      .filter(distro => !isManagedVmName(distro.name) && !/^docker-desktop/iu.test(distro.name))
      .map(distro => distro.name)
    const defaultEntry = distros.find(distro => distro.default)
    const vms: VmInstance[] = []
    for (const distro of distros) {
      if (!isManagedVmName(distro.name)) continue
      const dir = join(this.root, distro.name)
      const meta = await this.managedMeta(dir, distro.name)
      if (!meta) continue
      vms.push(await this.toInstance(distro, dir, meta))
    }
    // A distro may already be unregistered while its locked disk prevents the
    // directory delete. Keep that managed leftover visible so the UI can retry
    // the cleanup instead of hiding the card forever.
    const known = new Set(vms.map(vm => vm.name))
    try {
      for (const entry of await readdir(this.root, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue
        if (!isManagedVmName(entry.name) || !entry.name.startsWith(MANAGED_VM_PREFIX) || known.has(entry.name)) continue
        const dir = join(this.root, entry.name)
        const meta = await this.managedMeta(dir, entry.name)
        if (!meta) continue
        vms.push(await this.toInstance({ name: entry.name, state: 'stopped', rawState: 'Stopped', default: false }, dir, meta))
      }
    } catch {
      // The root may not exist yet; a missing leftover scan never hides real distros.
    }
    return {
      engine: 'wsl2', supported: true, wslInstalled,
      defaultVersion: defaultEntry?.version ?? distros.find(distro => typeof distro.version === 'number')?.version,
      templateDistros,
      baseImageCached: await this.baseImageCached(),
      freeDiskGb: await this.freeDiskGb(),
      hyperv,
      detail: !wslInstalled ? '尚未安装 WSL2，可一键初始化（需要管理员权限，可能需重启）。'
        : templateDistros.length ? undefined : 'WSL2 已安装，但还没有可用的 Linux 发行版，可一键初始化 Ubuntu。',
      vms,
    }
  }

  async setup(emit: VmEmitter, distro = 'Ubuntu', signal?: AbortSignal): Promise<VmActionResult> {
    if (!isInstallDistroName(distro)) return { ok: false, detail: '基础发行版名称不合法，仅允许字母、数字、点、下划线和短横线（1-40 个字符）。' }
    if (this.platform !== 'win32') return { ok: false, detail: '当前主机不是 Windows，无法安装 WSL2。' }
    const before = await this.inspect(signal)
    const installed = (await this.distroEntries(signal)).find(entry => entry.name === distro)
    if (installed) {
      if (installed.version !== 2) {
        return { ok: false, detail: `${distro} 当前为 WSL${installed.version ?? '?'}，请先在 Windows 中升级为 WSL2 后重试。`, env: before }
      }
      return { ok: true, detail: 'WSL2 环境已就绪。', env: before }
    }
    emit(`正在安装 WSL2 基础发行版 ${distro}…`)
    let failure: string | undefined
    let needsReboot = false
    try {
      await this.run('wsl.exe', ['--install', '-d', distro, '--no-launch'], {
        env: this.env, timeoutMs: 20 * 60_000, signal,
        onStdout: chunk => { const line = stripNoise(chunk); if (line) emit(line) },
        onStderr: chunk => { const line = stripNoise(chunk); if (line) emit(line) },
      })
    } catch (error) {
      failure = boundedError(error)
      emit(`直接安装未完成：${failure}`)
      try {
        // Pass the argv array separately so the distro name is never spliced into one command string.
        const command = `$meshWslArgs = @('--install', '-d', ${psQuote(distro)}, '--no-launch'); $p = Start-Process -FilePath 'wsl.exe' -ArgumentList $meshWslArgs -Verb RunAs -Wait -PassThru -ErrorAction Stop; exit $p.ExitCode`
        await this.run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { env: this.env, timeoutMs: 20 * 60_000, signal })
        emit('已通过管理员权限提交 WSL2 安装。')
      } catch (elevated) {
        failure = boundedError(elevated)
        emit(`管理员安装未能完成：${failure}`)
      }
    }
    const after = await this.inspect(signal)
    const rechecked = (await this.distroEntries(signal)).find(entry => entry.name === distro)
    if (rechecked?.version === 2) return { ok: true, detail: 'WSL2 环境已就绪。', env: after }
    if (rechecked) {
      return { ok: false, detail: `${distro} 已安装但不是 WSL2（WSL${rechecked.version ?? '?'}），请升级后重试。`, env: after }
    }
    needsReboot = needsReboot || /reboot|restart|重新启动|重启/iu.test(failure ?? '')
    const detail = needsReboot ? 'WSL2 安装需要重启 Windows 后生效，请重启后再次检测。' : failure ?? 'WSL2 安装未完成。'
    return { ok: false, needsReboot: needsReboot || undefined, detail, env: { ...after, needsReboot: needsReboot || undefined } }
  }

  async create(options: VmCreateOptions, context: VmOperationContext, emit: VmEmitter, signal?: AbortSignal): Promise<VmActionResult> {
    const name = normalizeVmName(options?.name ?? '')
    const packs = validatePacks(options?.packs)
    const proxyUrl = validateProxyUrl(options?.proxyUrl)
    if (options?.templateDistro !== undefined && !isValidTemplateName(options.templateDistro)) {
      return { ok: false, detail: '所选基础发行版不可用，请先在目标主机安装 Ubuntu 或选择其他模板。' }
    }
    const env = await this.inspect(signal)
    if (!env.supported) return { ok: false, detail: env.detail ?? '当前主机不支持 WSL2。', env }
    if (!env.wslInstalled) return { ok: false, detail: '尚未安装 WSL2，请先一键初始化 WSL2 环境。', env }
    if (env.vms.some(vm => vm.name === name)) return { ok: false, detail: `已存在同名虚拟主机 ${name}。`, env }
    const template = options?.templateDistro ?? env.templateDistros[0]
    if (!template || !env.templateDistros.includes(template)) return { ok: false, detail: '所选基础发行版不可用，请先在目标主机安装 Ubuntu 或选择其他模板。', env }
    const vmDir = join(this.root, name)
    return this.withVmLock(async () => {
      if (await exists(vmDir)) return { ok: false, detail: `已存在同名虚拟主机 ${name}。`, env }
      const baseTar = join(this.root, `base-${baseSlug(template)}-${sha256(template).slice(0, 8)}.tar`)
      if (!(await exists(baseTar))) {
        await mkdir(this.root, { recursive: true })
        emit(`正在导出母镜像 ${template}（首次创建需要数分钟）…`)
        try {
          await this.exportBase(template, baseTar, emit, signal)
        } catch (error) {
          return { ok: false, detail: `母镜像导出失败：${boundedError(error)}`, env }
        }
        emit('母镜像导出完成并已缓存。')
      } else {
        emit(`已复用本机缓存的母镜像 ${baseTar.slice(baseTar.lastIndexOf(sep) + 1)}。`)
      }
      await this.sweepStagingDirs()
      emit(`正在导入受管虚拟主机 ${name}…`)
      try {
        // Exclusive create: never adopt a directory this request did not create.
        await mkdir(vmDir)
      } catch {
        return { ok: false, detail: `实例目录已存在，拒绝覆盖 ${name}。`, env }
      }
      // Only a successful import may be rolled back by name; a failed import never owns the distro.
      let imported = false
      const meta: VmMeta = {
        managedBy: 'agent-mesh', name, packs, installedPacks: [], createdAt: new Date().toISOString(),
        ...(proxyUrl ? { proxyUrl } : {}),
      }
      try {
        await this.run('wsl.exe', ['--import', name, vmDir, baseTar, '--version', '2'], {
          env: this.env, timeoutMs: LONG_TIMEOUT, signal,
          onStdout: chunk => { const line = stripNoise(chunk); if (line) emit(line) },
          onStderr: chunk => { const line = stripNoise(chunk); if (line) emit(line) },
        })
        imported = true
        // The clone is not safe to boot until the template identity has been cleared.
        await this.writeMeta(vmDir, { ...meta, needsCleanInit: true, identityCleaned: false })
      } catch (error) {
        if (imported) {
          await this.run('wsl.exe', ['--unregister', name], { env: this.env, timeoutMs: 60_000 }).catch(() => undefined)
        }
        await rm(vmDir, { recursive: true, force: true }).catch(() => undefined)
        return { ok: false, detail: `虚拟主机导入失败：${boundedError(error)}`, env }
      }
      // A cloned base image may still carry the template's pairing identity and CLI login state.
      try {
        await this.clearTemplateIdentity(name, signal)
      } catch (error) {
        // Keep needsCleanInit on disk so a later start() retries instead of booting template identity.
        return { ok: false, detail: `清理克隆机模板身份失败，已中止启动：${boundedError(error)}`, env: await this.inspect(signal) }
      }
      try {
        await this.writeMeta(vmDir, { ...meta, identityCleaned: true })
      } catch (error) {
        return { ok: false, detail: `写入实例元数据失败，已中止启动：${boundedError(error)}`, env: await this.inspect(signal) }
      }
      emit(`${name} 已创建。`)
      if (options?.autoStart !== false) {
        // create() already holds the VM lock; re-entering it would deadlock.
        return this.startUnlocked(name, { ...context, packs, ...(proxyUrl ? { proxyUrl } : {}) }, emit, signal)
      }
      const after = await this.inspect(signal)
      return { ok: true, detail: `${name} 已创建。`, env: after, vm: after.vms.find(vm => vm.name === name) }
    }, signal)
  }

  async start(name: string, context: VmOperationContext, emit: VmEmitter, signal?: AbortSignal): Promise<VmActionResult> {
    return this.withVmLock(() => this.startUnlocked(name, context, emit, signal), signal)
  }

  private async startUnlocked(name: string, context: VmOperationContext, emit: VmEmitter, signal?: AbortSignal): Promise<VmActionResult> {
    if (!isManagedVmName(name)) return { ok: false, detail: '只能启动 AgentMesh 受管的 amesh- 虚拟主机。' }
    if (!context?.hubUrl || !context?.pairToken) return { ok: false, detail: '缺少 Hub 地址或接入凭据，无法自动接入。' }
    if (typeof context.scriptSha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(context.scriptSha256)) {
      return { ok: false, detail: '缺少引导脚本校验值，请升级 Hub 后重试。' }
    }
    const dir = join(this.root, name)
    let meta = await this.managedMeta(dir, name)
    if (!meta) return { ok: false, detail: `未找到受管虚拟主机 ${name}。` }
    emit(`正在验证虚拟主机 ${name} 所有权与环境…`)
    const env = await this.inspect(signal)
    if (!env.vms.some(vm => vm.name === name)) return { ok: false, detail: `未找到受管虚拟主机 ${name}。`, env }
    // Never run a root shell in a same-named distro the user registered elsewhere.
    const ownership = await this.verifyDistroOwnership(name, dir)
    if (!ownership.ok) return { ok: false, detail: ownership.detail, env }
    // Fail closed for clones that explicitly still need cleanup. Legacy
    // metadata without any marker is handled separately: a healthy old guest
    // may have installedPacks: [] but already own a newer node identity.
    const needsClean = meta.needsCleanInit === true || meta.identityCleaned === false
    const legacyCleanup = meta.identityCleaned === undefined && meta.needsCleanInit !== true && meta.installedPacks.length === 0
    if (needsClean || legacyCleanup) {
      try {
        if (needsClean) await this.clearTemplateIdentity(name, signal)
        else await this.clearStaleTemplateIdentity(name, meta.createdAt, signal)
      } catch (error) {
        return { ok: false, detail: `清理克隆机模板身份失败，已中止启动：${boundedError(error)}`, env }
      }
      const cleanMeta: VmMeta = { ...meta, identityCleaned: true }
      delete cleanMeta.needsCleanInit
      try {
        await this.writeMeta(dir, cleanMeta)
      } catch (error) {
        return { ok: false, detail: `更新实例元数据失败，已中止启动：${boundedError(error)}`, env }
      }
      meta = cleanMeta
    }
    let packs: VmPackId[]
    try { packs = context.packs?.length ? validatePacks(context.packs) : meta.packs } catch (error) { return { ok: false, detail: errorText(error), env } }
    let explicitProxy: string | undefined
    try { explicitProxy = validateProxyUrl(context.proxyUrl) ?? validateProxyUrl(meta.isolation?.proxyUrl) ?? validateProxyUrl(meta.proxyUrl) } catch (error) { return { ok: false, detail: errorText(error), env } }
    const strictProxy = meta.isolation?.strictProxy === true
    const redact = new SecretRedactor([context.pairToken])
    emit('正在检查宿主机代理与 WSL2 网络通路…')
    let proxy: { url?: string; noProxy: string[] }
    try {
      proxy = await this.resolveProxy(name, context.hubUrl, explicitProxy, signal, strictProxy)
    } catch (error) {
      return { ok: false, detail: `未能解析可用代理：${redact.text(boundedError(error))}`, env: await this.inspect(signal) }
    }

    if (strictProxy) {
      emit('正在安装严格防泄露网络加固…')
      const hardening = await this.applyStrictProxyHardening(name, proxy.url, emit, signal)
      if (!hardening.ok) return { ok: false, detail: hardening.detail, env }
    }

    const stdout = lineSink(redact, emit)
    const stderr = lineSink(redact, emit)
    emit(`正在启动 ${name} 并接入 Hub（${context.hubUrl}）…`)
    try {
      await this.run('wsl.exe', ['-d', name, '-u', 'root', '--', 'bash', '-s'], {
        env: this.guestEnv(context.hubUrl, context.pairToken, context.scriptSha256, name, packs, proxy),
        input: START_SCRIPT,
        timeoutMs: LONG_TIMEOUT,
        signal,
        onStdout: chunk => stdout.push(chunk),
        onStderr: chunk => stderr.push(chunk),
      })
    } catch (error) {
      if (strictProxy) this.releaseKeepalive(name)
      stdout.flush()
      stderr.flush()
      return { ok: false, detail: `启动失败：${redact.text(errorText(error)).slice(0, 800)}`, env: await this.inspect(signal) }
    }
    stdout.flush()
    stderr.flush()
    // Record installed packs before re-inspecting so the returned card never mixes planned packs in.
    await this.writeMeta(dir, { ...meta, installedPacks: packs, identityCleaned: true }).catch(error => emit(`写入实例元数据失败：${boundedError(error)}`))
    // WSL2 stops a headless distro ~8 seconds after the last foreground wsl.exe exits.
    // Hold one zero-CPU keepalive handle until stop() or remove() terminates it.
    this.ensureKeepalive(name)
    const after = await this.inspect(signal)

    const vm = after.vms.find(item => item.name === name)
    if (!vm || vm.state !== 'running') {
      return { ok: false, detail: `${name} 的启动命令已执行，但 WSL 状态仍不是运行中，请查看实时日志。`, env: after, vm }
    }
    const detail = `${name} 已启动并完成引导，正在等待来宾节点接入 Hub。`
    emit(detail)
    return { ok: true, detail, env: after, vm }
  }

  async stop(name: string, emit: VmEmitter, signal?: AbortSignal): Promise<VmActionResult> {
    return this.withVmLock(() => this.stopUnlocked(name, emit, signal), signal)
  }

  private async stopUnlocked(name: string, emit: VmEmitter, signal?: AbortSignal): Promise<VmActionResult> {
    if (!isManagedVmName(name)) return { ok: false, detail: '只能停止 AgentMesh 受管的 amesh- 虚拟主机。' }
    const dir = await this.resolveManagedDir(name)
    if (!dir) return { ok: false, detail: `未找到 ${name} 的可信受管目录或工厂记录，拒绝停止。` }
    emit(`正在检查虚拟主机 ${name} 运行状态…`)
    const env = await this.inspect(signal)
    if (!env.vms.some(vm => vm.name === name)) return { ok: false, detail: `未找到受管虚拟主机 ${name}。`, env }
    // Never terminate a same-named distro the user registered somewhere else.
    const ownership = await this.verifyDistroOwnership(name, dir)
    if (!ownership.ok) return { ok: false, detail: ownership.detail, env }
    emit(`正在停止 ${name} 内的 AgentMesh 节点…`)
    await this.run('wsl.exe', ['-d', name, '-u', 'root', '--', 'bash', '-s'], { env: this.env, input: STOP_SCRIPT, timeoutMs: 30_000, signal })
      .catch(() => undefined)
    emit(`正在终止 ${name} 以释放内存…`)
    this.releaseKeepalive(name)
    let terminateError: string | undefined
    await this.run('wsl.exe', ['--terminate', name], { env: this.env, timeoutMs: 30_000, signal })
      .catch(error => { terminateError = boundedError(error) })
    const after = await this.inspect(signal)
    const vm = after.vms.find(item => item.name === name)
    if (terminateError) return { ok: false, detail: terminateError, env: after, vm }
    const enumeration = await this.distroEntriesChecked(signal)
    if (!enumeration.ok) {
      return { ok: false, detail: `停止后无法确认 WSL 状态：${enumeration.error}`, env: after, vm }
    }
    const entry = enumeration.entries.find(item => item.name === name)
    if (!entry || entry.state !== 'stopped') {
      // Transitional states such as Exporting/Uninstalling are not "stopped".
      return { ok: false, detail: `${name} 当前状态为 ${entry?.rawState ?? '未知'}，尚未停止，请稍后重试。`, env: after, vm }
    }
    return { ok: true, detail: `${name} 已停止。`, env: after, vm }
  }

  async remove(name: string, emit: VmEmitter, signal?: AbortSignal): Promise<VmActionResult> {
    if (!isManagedVmName(name)) return { ok: false, detail: '只能删除 AgentMesh 受管的 amesh- 虚拟主机。' }
    const dir = await this.resolveManagedDir(name)
    if (!dir) return { ok: false, detail: `未找到 ${name} 的可信受管目录或工厂记录，拒绝删除。` }
    return this.withVmLock(async () => {
      // Enumeration first: a failed listing is unknown, never proof the distro is gone.
      const preEnum = await this.distroEntriesChecked(signal)
      if (!preEnum.ok) {
        return { ok: false, detail: `无法枚举 WSL 发行版，已拒绝注销：${preEnum.error}` }
      }
      const registered = preEnum.entries.some(entry => entry.name === name)
      if (registered) {
        const ownership = await this.verifyDistroOwnership(name, dir)
        if (!ownership.ok) return { ok: false, detail: ownership.detail }
        emit(`正在注销 ${name}…`)
        this.releaseKeepalive(name)
        await this.run('wsl.exe', ['--terminate', name], { env: this.env, timeoutMs: 30_000, signal }).catch(() => undefined)
        let unregisterError: string | undefined
        await this.run('wsl.exe', ['--unregister', name], { env: this.env, timeoutMs: 60_000, signal })
          .catch(error => { unregisterError = boundedError(error) })
        const enumeration = await this.distroEntriesChecked(signal)
        if (!enumeration.ok) {
          return { ok: false, detail: `注销后无法枚举 WSL 发行版，未清理磁盘目录：${enumeration.error}` }
        }
        const remaining = enumeration.entries.some(entry => entry.name === name)
        if (unregisterError || remaining) {
          return { ok: false, detail: unregisterError ?? '注销虚拟主机失败，发行版仍然存在，未清理磁盘目录。' }
        }
      }
      // An earlier retry may already have unregistered the distro; only the disk remains.
      try {
        // Re-check ownership right before the destructive delete (no symlink, inside root).
        const fresh = await this.resolveManagedDir(name)
        if (fresh) await this.removeManagedDirSafely(fresh, name)
        else if (await exists(dir)) return { ok: false, detail: '受管目录校验失败，未清理磁盘目录。' }
      } catch (error) {
        return { ok: false, detail: `发行版已注销，但受管目录清理失败：${boundedError(error)}` }
      }
      const after = await this.inspect(signal)
      return { ok: true, detail: `${name} 已删除并释放磁盘。`, env: after }
    }, signal)
  }

  /**
   * Deletes the bulky contents first, then atomically hides the whole managed
   * directory before meta.json is ever touched. If the directory is busy, the
   * rename throws while both dir and meta.json stay intact, so inspect() keeps
   * showing the card and a later DELETE still passes resolveManagedDir(). Once
   * the rename succeeds the managed name is gone atomically and the staging
   * directory is cleaned up on a best-effort basis.
   */
  private async removeManagedDirSafely(dir: string, name: string) {
    const entries = await readdir(dir)
    for (const entry of entries) {
      if (entry === 'meta.json') continue
      await this.removeManagedEntry(join(dir, entry))
    }
    const staging = join(this.root, `.deleting-${name}-${randomUUID()}`)
    await this.renameManagedDir(dir, staging)
    await rm(staging, { recursive: true, force: true }).catch(() => undefined)
    await this.sweepStagingDirs(staging)
  }

  /** Renames a managed directory to its hidden staging name; injectable for tests. */
  private async renameManagedDir(dir: string, staging: string) {
    await rename(dir, staging)
  }

  /** Best-effort cleanup of staging dirs left behind by an interrupted delete. */
  private async sweepStagingDirs(except?: string) {
    try {
      for (const entry of await readdir(this.root, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.isSymbolicLink() || !/^\.deleting-/u.test(entry.name)) continue
        const path = join(this.root, entry.name)
        if (path === except) continue
        // Never remove a staging directory without valid AgentMesh factory metadata.
        const meta = await this.readMeta(path)
        if (!meta || !entry.name.startsWith(`.deleting-${meta.name}-`)) continue
        await rm(path, { recursive: true, force: true }).catch(() => undefined)
      }
    } catch {
      // The root may not exist yet; a sweep is never fatal.
    }
  }

  /** Removes one managed-directory entry; any failure aborts before the rename. */
  private async removeManagedEntry(path: string) {
    await rm(path, { recursive: true, force: true })
  }

  /**
   * Fail-closed ownership proof: the registered Lxss BasePath must be the
   * managed directory (or its realpath). A missing entry rejects the action so
   * a same-named user distro can never be started, stopped or unregistered.
   */
  private async verifyDistroOwnership(name: string, dir: string): Promise<{ ok: true } | { ok: false; detail: string }> {
    if (this.platform !== 'win32') return { ok: true }
    const basePath = await this.lxssBasePath(name).catch(() => undefined)
    if (!basePath) {
      return { ok: false, detail: `无法从 Windows 注册表确认 ${name} 的 WSL 安装路径（BasePath），为防误操作用户发行版已拒绝执行。` }
    }
    const realDir = await realpath(dir).catch(() => dir)
    const trusted = new Set([normalizeWindowsPath(dir), normalizeWindowsPath(realDir)])
    let matched = trusted.has(normalizeWindowsPath(basePath))
    if (!matched) {
      const baseStat = await lstat(basePath).catch(() => undefined)
      if (baseStat && !baseStat.isSymbolicLink()) {
        const realBase = await realpath(basePath).catch(() => undefined)
        if (realBase) matched = trusted.has(normalizeWindowsPath(realBase))
      }
    }
    if (!matched) {
      return { ok: false, detail: `WSL 注册项的 BasePath 与受管目录不一致，已拒绝对 ${name} 执行操作。` }
    }
    return { ok: true }
  }

  /** Holds one hidden zero-CPU `wsl.exe` client so WSL2 does not idle-stop the headless distro. */
  private ensureKeepalive(name: string) {
    if (this.platform !== 'win32' || !this.keepaliveEnabled) return
    const existing = this.keepalives.get(name)
    if (existing && existing.exitCode === null && !existing.killed) return
    try {
      const child = this.spawnKeepalive('wsl.exe', ['-d', name, '-u', 'root', '--', 'sleep', 'infinity'], {
        env: this.env,
        windowsHide: true,
        stdio: 'ignore',
        detached: false,
      })
      child.once('exit', () => {
        if (this.keepalives.get(name) !== child) return
        this.keepalives.delete(name)
        if (!this.keepalives.size) this.detachProcessExitListener()
      })
      child.once('error', () => {
        if (this.keepalives.get(name) !== child) return
        this.keepalives.delete(name)
        if (!this.keepalives.size) this.detachProcessExitListener()
      })
      child.unref()
      this.keepalives.set(name, child)
      if (!this.exitListenerAttached) {
        process.once('exit', this.onProcessExit)
        this.exitListenerAttached = true
      }
    } catch {
      // Keepalive is best-effort; WSL2 may still be kept alive by interactive shells.
    }
  }

  private releaseKeepalive(name: string) {
    const child = this.keepalives.get(name)
    this.keepalives.delete(name)
    if (child && child.exitCode === null && !child.killed) {
      try { child.kill() } catch { /* ignore */ }
    }
    if (!this.keepalives.size) this.detachProcessExitListener()
  }

  /** Terminates every keepalive handle and removes the process-exit listener. */
  dispose(): void {
    for (const name of [...this.keepalives.keys()]) this.releaseKeepalive(name)
    this.detachProcessExitListener()
  }

  private detachProcessExitListener() {
    if (!this.exitListenerAttached) return
    process.off('exit', this.onProcessExit)
    this.exitListenerAttached = false
  }

  private guestEnv(hubUrl: string, pairToken: string, scriptSha256: string, vmName: string, packs: VmPackId[], proxy: { url?: string; noProxy: string[] }): NodeJS.ProcessEnv {
    const shared = ['AMESH_PAIR_TOKEN', 'AMESH_HUB_URL', 'AMESH_SCRIPT_SHA256', 'AMESH_VM_NAME', 'AMESH_VM_TAGS', 'AMESH_VM_PACKS', 'AMESH_PROXY_URL', 'AMESH_NO_PROXY', 'AMESH_ALLOW_GATEWAY_FALLBACK']
    const wslenv = [process.env.WSLENV, ...shared.map(name => `${name}/u`)].filter(Boolean).join(':')
    return {
      ...this.env,
      WSLENV: wslenv,
      AMESH_PAIR_TOKEN: pairToken,
      AMESH_HUB_URL: hubUrl,
      AMESH_SCRIPT_SHA256: scriptSha256,
      AMESH_VM_NAME: vmName,
      AMESH_VM_TAGS: '虚拟主机,Linux',
      AMESH_VM_PACKS: packs.join(','),
      AMESH_ALLOW_GATEWAY_FALLBACK: isLocalHubUrl(hubUrl, this.localAddresses) ? '1' : '0',
      ...(proxy.url ? { AMESH_PROXY_URL: proxy.url } : {}),
      AMESH_NO_PROXY: proxy.noProxy.join(','),
    }
  }

  private async resolveProxy(name: string, hubUrl: string, explicit?: string, signal?: AbortSignal, strictProxy = false): Promise<{ url?: string; noProxy: string[] }> {
    let hubHost = ''
    try { hubHost = new URL(hubUrl).hostname } catch { /* Hub URL is produced by the Hub itself. */ }
    const noProxy = new Set(['localhost', '127.0.0.1', '::1', hubHost].filter(Boolean))
    const system = await this.systemProxy().catch(() => undefined)
    for (const entry of system?.noProxy ?? []) if (entry) noProxy.add(entry)
    if (explicit) {
      const url = this.normalizeProxyUrl(explicit)
      const normalized = await this.proxyReachableAsGuest(name, url, signal, strictProxy)
      if (!normalized) throw new Error('固定代理地址无法从来宾访问，已按 Fail-Closed 拒绝回退直连。')
      const validated = validateProxyUrl(normalized)
      if (!validated) throw new Error('固定代理地址不合法，已按 Fail-Closed 拒绝回退直连。')
      return { url: validated, noProxy: [...noProxy] }
    }
    const candidate = system?.httpsProxy ?? system?.httpProxy ?? system?.allProxy
    if (!candidate) {
      if (strictProxy) throw new Error('严格单出口模式要求可用代理，已拒绝回退直连。')
      return { noProxy: [...noProxy] }
    }
    try {
      const url = this.normalizeProxyUrl(candidate)
      const normalized = await this.proxyReachableAsGuest(name, url, signal, strictProxy)
      if (!normalized) {
        if (strictProxy) throw new Error('宿主机代理无法从来宾访问，严格单出口模式已拒绝回退直连。')
        return { noProxy: [...noProxy] }
      }
      const validated = validateProxyUrl(normalized)
      if (!validated) {
        if (strictProxy) throw new Error('宿主机代理不合法，严格单出口模式已拒绝回退直连。')
        return { noProxy: [...noProxy] }
      }
      return { url: validated, noProxy: [...noProxy] }
    } catch (error) {
      if (strictProxy) throw error
      return { noProxy: [...noProxy] }
    }
  }

  private normalizeProxyUrl(raw: string): URL {
    let url: URL
    try { url = new URL(raw) } catch { throw new Error('代理地址必须是合法 URL。') }
    if (!['http:', 'https:', 'socks5:'].includes(url.protocol)) throw new Error('代理地址仅支持 http、https 或 socks5 协议。')
    if (!url.hostname) throw new Error('代理地址必须包含主机名。')
    return url
  }

  private async proxyReachableAsGuest(name: string, url: URL, signal?: AbortSignal, strictProxy = false): Promise<string | undefined> {
    const hostname = url.hostname.replace(/^\[|\]$/gu, '')
    if (hostname !== '::1' && !LOOPBACK_HOSTS.has(hostname)) return url.href
    const port = url.port || (url.protocol === 'https:' ? '443' : url.protocol === 'http:' ? '80' : '1080')
    const probeHost = isIPv6(hostname) ? hostname : '127.0.0.1'
    if (await this.guestReachable(name, probeHost, port, signal)) return url.href
    // NAT mode cannot reach the host loopback; mirrored mode can.
    const gateway = await this.wslGateway(name, signal)
    if (!gateway || !isIPv4(gateway) || !(await this.guestReachable(name, gateway, port, signal))) {
      if (strictProxy && hostname === '::1') {
        throw new Error('来宾无法访问 IPv6 回环代理 [::1]，也无法通过 WSL IPv4 网关连接代理端口，严格单出口模式已拒绝回退直连。')
      }
      return undefined
    }
    const gatewayUrl = new URL(url.href)
    gatewayUrl.hostname = gateway
    return gatewayUrl.href
  }

  private async guestReachable(name: string, host: string, port: string, signal?: AbortSignal) {
    if (!/^\d+$/u.test(port)) return false
    const ipv6 = isIPv6(host)
    if (!ipv6 && !isIPv4(host)) return false
    const probe = ipv6
      ? [
          'if command -v python3 >/dev/null 2>&1; then',
          `  exec timeout 3 python3 -c 'import socket, sys; socket.create_connection((sys.argv[1], int(sys.argv[2])), timeout=2).close()' ${shellQuote(host)} ${shellQuote(port)}`,
          'fi',
          `exec timeout 3 nc -6 -z ${shellQuote(host)} ${shellQuote(port)}`,
        ].join('\n')
      : `timeout 3 bash -c 'exec 3<>/dev/tcp/${host}/${port}'`
    try {
      await this.run('wsl.exe', ['-d', name, '-u', 'root', '--', 'bash', '-c', probe], { env: this.env, timeoutMs: 8_000, signal })
      return true
    } catch {
      return false
    }
  }

  private async wslGateway(name: string, signal?: AbortSignal): Promise<string | undefined> {
    try {
      const { stdout } = await this.run('wsl.exe', ['-d', name, '-u', 'root', '--', 'ip', 'route', 'show', 'default'], { env: this.env, timeoutMs: 20_000, signal })
      return /default\s+via\s+(\d{1,3}(?:\.\d{1,3}){3})/u.exec(bufferText(stdout).replaceAll('\u0000', ''))?.[1]
    } catch {
      return undefined
    }
  }

  private async applyStrictProxyHardening(name: string, proxyUrl: string | undefined, emit: VmEmitter, signal?: AbortSignal): Promise<{ ok: boolean; detail?: string }> {
    if (!proxyUrl) return { ok: false, detail: '严格模式缺少可用代理，已按 Fail-Closed 拒绝启动。' }
    const redactor = new SecretRedactor([proxyUrl])
    try {
      const proxyIps = await resolveStrictProxyIpv4s(proxyUrl)
      await this.run('wsl.exe', ['-d', name, '-u', 'root', '--', 'bash', '-s'], {
        env: this.guestProxyEnv(proxyUrl),
        input: strictProxyFirewallScript(proxyUrl, proxyIps),
        timeoutMs: 30_000,
        signal,
        onStdout: chunk => { const line = redactor.text(stripNoise(chunk)); if (line) emit(line.slice(0, 500)) },
        onStderr: chunk => { const line = redactor.text(stripNoise(chunk)); if (line) emit(line.slice(0, 500)) },
      })
      return { ok: true }
    } catch (error) {
      return { ok: false, detail: `严格防泄露网络加固失败：${redactor.text(boundedError(error)).slice(0, 800)}` }
    }
  }

  private guestProxyEnv(proxyUrl: string): NodeJS.ProcessEnv {
    const wslenv = [process.env.WSLENV, 'AMESH_PROXY_URL/u'].filter(Boolean).join(':')
    return { ...this.env, WSLENV: wslenv, AMESH_PROXY_URL: proxyUrl }
  }

  /** Exports to a unique temporary file, verifies it, then publishes it atomically. */
  private async exportBase(template: string, tar: string, emit: VmEmitter, signal?: AbortSignal) {
    const temporary = `${tar}.${randomUUID()}.tmp`
    let active = true
    const timer = setInterval(() => {
      if (!active) return
      void stat(temporary).then(info => emit(`母镜像导出中… ${Math.max(1, Math.round(info.size / MIB))} MB`)).catch(() => undefined)
    }, 2_500)
    timer.unref?.()
    try {
      await this.run('wsl.exe', ['--export', template, temporary], {
        env: this.env, timeoutMs: LONG_TIMEOUT, signal,
        onStdout: chunk => { const line = stripNoise(chunk); if (line) emit(line) },
        onStderr: chunk => { const line = stripNoise(chunk); if (line) emit(line) },
      })
      const info = await stat(temporary)
      if (!info.isFile() || info.size <= 0) throw new Error('母镜像导出结果为空。')
      await rename(temporary, tar)
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined)
      throw error
    } finally {
      active = false
      clearInterval(timer)
    }
  }

  private async clearTemplateIdentity(name: string, signal?: AbortSignal) {
    await this.run('wsl.exe', ['-d', name, '-u', 'root', '--', 'bash', '-c', `rm -f ${IDENTITY_FILES}`], {
      env: this.env, timeoutMs: 60_000, signal,
    })
  }

  /**
   * Legacy clones have no identity marker. Only remove files inherited from
   * the template image (mtime strictly earlier than the clone's creation in
   * milliseconds), so a guest that already generated its own node identity and
   * Codex login keeps them even within the same second as the clone.
   */
  private async clearStaleTemplateIdentity(name: string, createdAt: string, signal?: AbortSignal) {
    const createdMs = Date.parse(createdAt)
    if (!Number.isFinite(createdMs) || createdMs <= 0) {
      // An unknown creation time cannot distinguish template leftovers from
      // guest-owned files, so keep the fail-closed full cleanup.
      return this.clearTemplateIdentity(name, signal)
    }
    const script = [
      'set -eu',
      'CUTOFF_MS="$AMESH_CLEAN_CUTOFF_MS"',
      `for f in ${IDENTITY_FILES}; do`,
      '  [ -e "$f" ] || continue',
      '  MTIME_MS="$(date -r "$f" +%s%3N 2>/dev/null || true)"',
      '  case "$MTIME_MS" in',
      "    ''|*[!0-9]*) MTIME_MS=\"$(( $(stat -c %Y \"$f\" 2>/dev/null || echo 0) * 1000 ))\" ;;",
      '  esac',
      '  if [ "$MTIME_MS" -lt "$CUTOFF_MS" ]; then rm -f "$f"; fi',
      'done',
      '',
    ].join('\n')
    const wslenv = [process.env.WSLENV, 'AMESH_CLEAN_CUTOFF_MS/u'].filter(Boolean).join(':')
    await this.run('wsl.exe', ['-d', name, '-u', 'root', '--', 'bash', '-c', script], {
      env: { ...this.env, WSLENV: wslenv, AMESH_CLEAN_CUTOFF_MS: String(createdMs) },
      timeoutMs: 60_000,
      signal,
    })
  }

  /**
   * Process-local FIFO plus, on real Windows hosts, an exclusive named-pipe
   * mutex. The kernel destroys the pipe handle when its owner dies, so no
   * stale lock file (and no lock-recovery race) can ever exist.
   */
  private async withVmLock<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    await mkdir(this.root, { recursive: true })
    const realRoot = await realpath(this.root).catch(() => this.root)
    return withVmLockQueue(normalizeWindowsPath(realRoot), async () => {
      // A CI host may inject `platform: 'win32'` without real Windows pipes.
      if (process.platform !== 'win32') return work()
      const acquired = await acquireVmLockPipe(vmLockPipePath(realRoot), signal)
      // Never keep the process alive just because the mutex is held.
      acquired.server.unref()
      try {
        return await work()
      } finally {
        await acquired.close()
      }
    }, signal)
  }
  private async toInstance(distro: WslDistroEntry, dir: string, meta: VmMeta): Promise<VmInstance> {
    const diskMb = await stat(join(dir, 'ext4.vhdx')).then(info => Math.max(0, Math.round(info.size / MIB))).catch(() => undefined)
    // Only packs recorded as successfully installed are real; planned packs are never shown as installed.
    const packs = [...meta.installedPacks]
    return {
      name: distro.name,
      label: distro.name.slice(MANAGED_VM_PREFIX.length),
      engine: this.engine,
      state: distro.state === 'running' ? 'running' : 'stopped',
      version: distro.version ?? 2,
      ...(diskMb !== undefined ? { diskMb } : {}),
      ...(packs.length ? { packs } : {}),
      ...(meta.isolation ? { isolation: { ...meta.isolation, ...(meta.isolation.proxyUrl ? { proxyUrl: redactProxyUrl(meta.isolation.proxyUrl) } : {}) } } : {}),
      ...(meta.lastHealth ? { lastHealth: meta.lastHealth } : {}),
      ...(await exists(join(dir, 'browser-profile')) ? { browserProfileReady: true } : {}),
    }
  }

  async healthCheck(name: string, emit: VmEmitter, signal?: AbortSignal): Promise<VmActionResult> {
    if (!isManagedVmName(name)) return { ok: false, detail: '只能体检 AgentMesh 受管的 amesh- 虚拟主机。' }
    const dir = await this.resolveManagedDir(name)
    if (!dir) return { ok: false, detail: `未找到 ${name} 的可信受管目录或工厂记录，拒绝体检。` }
    return this.withVmLock(() => this.runHealthCheckLocked(name, dir, emit, signal), signal)
  }

  /** Caller already holds the VM lock; used by applyIsolation to avoid a nested-lock deadlock. */
  private async runHealthCheckLocked(
    name: string,
    dir: string,
    emit: VmEmitter,
    signal?: AbortSignal,
    options: { isolation?: NonNullable<VmInstance['isolation']>; persist?: boolean } = {},
  ): Promise<VmActionResult> {
    const meta = await this.managedMeta(dir, name)
    const isolation = options.isolation ?? meta?.isolation ?? {}
    const configuredProxy = isolation.proxyUrl ?? meta?.proxyUrl
    let redactor = new SecretRedactor([configuredProxy, meta?.proxyUrl])
    const snapshot = async () => {
      const env = await this.inspect(signal).catch(() => undefined)
      return { env, vm: env?.vms.find(item => item.name === name) }
    }
    const fail = async (reason: string): Promise<VmActionResult> => {
      const detail = redactUrlCredentials(redactor.text(reason)).slice(0, 800)
      const health = {
        ...evaluateVmHealth(parseHealthSample('{"exitIp":""}'), isolation, name),
        overall: 'blocked' as const,
        detail,
      }
      let resultDetail = detail
      if (meta && options.persist !== false) {
        try {
          await this.writeMeta(dir, { ...meta, lastHealth: health })
        } catch (error) {
          resultDetail += ` 体检结果保存失败：${redactUrlCredentials(redactor.text(boundedError(error))).slice(0, 300)}`
        }
      }
      return { ok: false, detail: resultDetail, ...await snapshot(), health }
    }

    if (!meta) return { ok: false, detail: '受管元数据校验失败，拒绝体检。' }
    if (meta.needsCleanInit === true || meta.identityCleaned === false) {
      return { ok: false, detail: '该克隆虚拟主机尚未完成首次模板身份清理，请先启动虚拟主机完成初始化后再执行此操作。' }
    }
    try {
      const ownership = await this.verifyDistroOwnership(name, dir)
      if (!ownership.ok) return { ok: false, detail: ownership.detail ?? 'WSL 发行版归属校验失败，拒绝体检。' }
      emit('正在通过代理检测出口 IP、延迟抖动与环境特征…')
      let proxy: { url?: string; noProxy: string[] }
      try {
        proxy = await this.resolveProxy(name, 'http://127.0.0.1:1', configuredProxy, signal, true)
      } catch (error) {
        return fail(`未能解析可用代理：${boundedError(error)}`)
      }
      if (!proxy.url) return fail('未能解析可用代理，已按 Fail-Closed 拒绝体检。')
      redactor = new SecretRedactor([proxy.url, configuredProxy, meta.proxyUrl])
      const guestEnv: NodeJS.ProcessEnv = { ...this.guestProxyEnv(proxy.url), AMESH_PROXY_URL: proxy.url }
      const forwarded = (guestEnv.WSLENV ?? '').split(':').filter((entry: string) => entry && entry.split('/')[0] !== 'AMESH_PROXY_URL')
      guestEnv.WSLENV = [...forwarded, 'AMESH_PROXY_URL/u'].join(':')

      const stdout = lineSink(redactor, emit)
      const stderr = lineSink(redactor, emit)
      const isPayload = (line: string) => line.trimStart().startsWith('{')
      let pendingStdout = ''
      const result = await this.run('wsl.exe', ['-d', name, '-u', 'root', '--', 'bash', '-s'], {
        env: guestEnv, input: HEALTH_CHECK_SCRIPT, timeoutMs: 60_000, signal, encoding: 'buffer',
        onStdout: chunk => {
          const lines = (pendingStdout + chunk).split('\n')
          pendingStdout = lines.pop() ?? ''
          for (const line of lines) {
            if (!isPayload(line)) stdout.push(`${line}\n`)
          }
        },
        onStderr: chunk => stderr.push(chunk),
      }).finally(() => {
        if (pendingStdout && !isPayload(pendingStdout)) stdout.push(pendingStdout)
        stdout.flush()
        stderr.flush()
      })
      const payload = bufferText(result.stdout).split('\n').reverse().find(isPayload)
      let sample: VmHealthSample
      try {
        if (!payload) throw new Error()
        JSON.parse(payload)
        sample = parseHealthSample(payload.trim())
      } catch {
        return fail('环境体检失败：标准输出缺少有效的体检 JSON。')
      }
      sample.proxyUsed = redactProxyUrl(proxy.url)
      const health = evaluateVmHealth(sample, isolation, name)
      if (options.persist !== false) await this.writeMeta(dir, { ...meta, lastHealth: health })
      return { ok: true, detail: `环境体检完成：${health.overall === 'ready' ? '环境就绪' : health.overall === 'warning' ? '需注意' : '存在泄露风险'}。`, ...await snapshot(), health }
    } catch (error) {
      return fail(`环境体检失败：${boundedError(error)}`)
    }
  }
  async applyIsolation(name: string, profile: VmInstance['isolation'], emit: VmEmitter, signal?: AbortSignal): Promise<VmActionResult> {
    let normalized: NonNullable<VmInstance['isolation']> | undefined
    try { normalized = validateIsolationProfile(profile) } catch (error) {
      return { ok: false, detail: error instanceof Error ? error.message : '隔离配置不合法。' }
    }
    if (!isManagedVmName(name)) return { ok: false, detail: '只能配置 AgentMesh 受管的 amesh- 虚拟主机。' }
    const dir = await this.resolveManagedDir(name)
    if (!dir) return { ok: false, detail: `未找到 ${name} 的可信受管目录或工厂记录，拒绝配置。` }
    return this.withVmLock(async () => {
      const meta = await this.managedMeta(dir, name)
      if (!meta) return { ok: false, detail: '受管元数据校验失败，拒绝配置。' }
      if (meta.needsCleanInit === true || meta.identityCleaned === false) {
        return { ok: false, detail: '该克隆虚拟主机尚未完成首次模板身份清理，请先启动虚拟主机完成初始化后再执行此操作。' }
      }
      const ownership = await this.verifyDistroOwnership(name, dir)
      if (!ownership.ok) return { ok: false, detail: ownership.detail }
      const merged = mergeIsolationProfile(meta.isolation, normalized)
      let targetTimezone = merged.timezone
      if (targetTimezone === 'auto') {
        emit('正在经代理探测出口时区…')
        const check = await this.runHealthCheckLocked(name, dir, emit, signal, { isolation: merged, persist: false })
        if (!check.ok || !check.health?.exitTimezone) return { ...check, ok: false, detail: check.ok && check.health ? '未能取得合法出口时区，已按 Fail-Closed 拒绝自动对齐。' : check.detail }
        targetTimezone = check.health.exitTimezone
      }
      const locale = merged.locale ?? 'en_US.UTF-8'
      emit(`正在为 ${name} 应用环境净化配置…`)
      let proxy: { url?: string; noProxy: string[] }
      try {
        proxy = await this.resolveProxy(name, 'http://127.0.0.1:1', merged.proxyUrl ?? meta.proxyUrl, signal, merged.strictProxy === true)
      } catch (error) {
        return { ok: false, detail: `环境净化配置失败：${boundedError(error)}`, env: await this.inspect(signal) }
      }
      const redactor = new SecretRedactor([proxy.url])
      const stdout = lineSink(redactor, emit)
      const stderr = lineSink(redactor, emit)
      try {
        let proxyIps: string[] | undefined
        if (merged.strictProxy === true) {
          if (!proxy.url) throw new Error('严格模式缺少可用代理，已拒绝应用配置。')
          proxyIps = await resolveStrictProxyIpv4s(proxy.url)
        }
        await this.run('wsl.exe', ['-d', name, '-u', 'root', '--', 'bash', '-s'], {
          env: proxy.url ? this.guestProxyEnv(proxy.url) : this.env,
          input: buildIsolationScript(targetTimezone, locale, proxy.url, merged.strictProxy === true, proxyIps),
          timeoutMs: 30_000,
          signal,
          onStdout: chunk => stdout.push(chunk),
          onStderr: chunk => stderr.push(chunk),
        })
        stdout.flush()
        stderr.flush()
        const appliedMeta = { ...meta, isolation: merged }
        delete appliedMeta.lastHealth
        await this.writeMeta(dir, appliedMeta)
        emit('净化配置已应用，正在复检环境…')
        return await this.runHealthCheckLocked(name, dir, emit, signal)
      } catch (error) {
        stdout.flush()
        stderr.flush()
        return { ok: false, detail: `环境净化配置失败：${redactor.text(boundedError(error)).slice(0, 800)}`, env: await this.inspect(signal) }
      }
    }, signal)
  }

  private async browserPathEntry(path: string) {
    try {
      return await lstat(path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
  }

  private async realBrowserDirectory(path: string, realParent: string): Promise<string> {
    const entry = await lstat(path)
    if (entry.isSymbolicLink() || !entry.isDirectory()) throw new Error('浏览器配置路径含有符号链接或非目录。')
    const resolved = await realpath(path)
    if (!isInside(realParent, resolved)) throw new Error('浏览器配置目录超出受管目录范围。')
    return resolved
  }

  private async ensureBrowserProfileDirs(vmDir: string, profileDir: string): Promise<string> {
    const realVmDir = await this.realBrowserDirectory(vmDir, await realpath(this.root))
    let realParent = realVmDir
    for (const target of [profileDir, join(profileDir, 'Default')]) {
      if (!await this.browserPathEntry(target)) await mkdir(target)
      realParent = await this.realBrowserDirectory(target, realParent)
    }
    return realVmDir
  }

  private async verifyBrowserProfileParents(vmDir: string, realVmDir: string, defaultDir: string): Promise<string> {
    const currentVmDir = await this.realBrowserDirectory(vmDir, await realpath(this.root))
    if (relative(realVmDir, currentVmDir) !== '') throw new Error('受管目录在浏览器启动期间发生变化。')
    const realProfileDir = await this.realBrowserDirectory(dirname(defaultDir), realVmDir)
    const realDefaultDir = await this.realBrowserDirectory(defaultDir, realProfileDir)
    if (!isInside(realVmDir, realDefaultDir)) throw new Error('浏览器默认配置目录超出受管目录范围。')
    return realDefaultDir
  }

  private async verifyBrowserPreferencesPath(vmDir: string, realVmDir: string, path: string) {
    const realDefaultDir = await this.verifyBrowserProfileParents(vmDir, realVmDir, dirname(path))
    const entry = await this.browserPathEntry(path)
    if (entry?.isSymbolicLink()) {
      throw new Error('浏览器 Preferences 路径不能为符号链接，已拒绝启动。')
    }
    if (entry && (!entry.isFile() || !isInside(realDefaultDir, await realpath(path)))) {
      throw new Error('浏览器 Preferences 路径不可信（超出受管目录或非普通文件），已拒绝启动。')
    }
    return { realDefaultDir, exists: entry !== undefined }
  }

  private async writeBrowserPreferencesAtomically(vmDir: string, realVmDir: string, path: string, content: string): Promise<void> {
    const { realDefaultDir } = await this.verifyBrowserPreferencesPath(vmDir, realVmDir, path)
    const temporary = join(realDefaultDir, `Preferences.${randomUUID()}.tmp`)
    const handle = await open(temporary, 'wx', 0o600)
    let renamed = false
    try {
      try {
        await handle.writeFile(content)
      } finally {
        await handle.close()
      }
      const rechecked = await this.verifyBrowserPreferencesPath(vmDir, realVmDir, path)
      if (relative(realDefaultDir, rechecked.realDefaultDir) !== '') throw new Error('浏览器默认配置目录在写入期间发生变化。')
      await rename(temporary, join(realDefaultDir, 'Preferences'))
      renamed = true
    } finally {
      if (!renamed) {
        const current = await this.verifyBrowserProfileParents(vmDir, realVmDir, dirname(path)).catch(() => undefined)
        if (current && relative(realDefaultDir, current) === '') await rm(temporary, { force: true }).catch(() => undefined)
      }
    }
  }

  private async browserProfileBusy(profileDir: string): Promise<boolean> {
    const pidPath = join(profileDir, '.amesh-browser-pid')
    const pidEntry = await this.browserPathEntry(pidPath)
    if (pidEntry) {
      if (pidEntry.isSymbolicLink() || !pidEntry.isFile()) throw new Error('浏览器 PID 文件路径不可信。')
      const text = (await readFile(pidPath, 'utf8')).trim()
      const pid = Number(text)
      if (/^[1-9]\d*$/.test(text) && Number.isSafeInteger(pid) && pid <= 0x7fffffff) {
        try {
          process.kill(pid, 0)
          return true
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code
          if (code === 'EPERM' || code === 'EACCES') return true
          if (code !== 'ESRCH') throw error
        }
      }
      await rm(pidPath, { force: true })
    }
    for (const lockFile of ['lockfile', 'SingletonLock']) {
      const lockPath = join(profileDir, lockFile)
      const entry = await this.browserPathEntry(lockPath)
      if (!entry?.isFile() || entry.isSymbolicLink()) continue
      try {
        const handle = await open(lockPath, 'r+')
        await handle.close()
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') return true
        if (code !== 'ENOENT') throw error
      }
    }
    return false
  }

  private async spawnBrowserDetached(browser: string, args: string[], options: SpawnOptions): Promise<ChildProcess> {
    const child = this.spawnBrowser(browser, args, options)
    if (typeof child.once !== 'function') return child
    return new Promise<ChildProcess>((resolve, reject) => {
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        try { child.kill() } catch { /* The child may have already exited. */ }
        reject(new Error('等待浏览器进程启动超时。'))
      }, 2000)
      child.once('spawn', () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(child)
      })
      child.once('error', (error: Error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(error)
      })
    })
  }

  async launchBrowser(name: string, url: string | undefined, emit: VmEmitter, signal?: AbortSignal): Promise<VmActionResult> {
    let targetUrl: string
    try { targetUrl = validateBrowserUrl(url) ?? 'https://browserleaks.com/ip' } catch (error) {
      return { ok: false, detail: error instanceof Error ? error.message : '浏览器地址不合法。' }
    }
    if (!isManagedVmName(name)) return { ok: false, detail: '只能为 AgentMesh 受管的 amesh- 虚拟主机启动浏览器。' }
    const dir = await this.resolveManagedDir(name)
    if (!dir) return { ok: false, detail: `未找到 ${name} 的可信受管目录或工厂记录，拒绝启动浏览器。` }
    return this.withVmLock(async () => {
      const meta = await this.managedMeta(dir, name)
      if (!meta) return { ok: false, detail: '受管元数据校验失败，拒绝启动浏览器。' }
      if (meta.needsCleanInit === true || meta.identityCleaned === false) {
        return { ok: false, detail: '该克隆虚拟主机尚未完成首次模板身份清理，请先启动虚拟主机完成初始化后再执行此操作。' }
      }
      const ownership = await this.verifyDistroOwnership(name, dir)
      if (!ownership.ok) return { ok: false, detail: ownership.detail }
      if (meta.lastHealth?.exitCountry === 'CN') return { ok: false, detail: '最近一次环境体检检测到出口为中国大陆，已拒绝启动洁净浏览器，请切换代理并重新体检通过。', env: await this.inspect(signal) }
      if (meta.isolation?.strictProxy === true && meta.lastHealth?.overall === 'blocked') return { ok: false, detail: '最近一次环境体检为泄露阻断态，已拒绝启动洁净浏览器，请重新体检通过后再试。', env: await this.inspect(signal) }
      const active = this.activeBrowsers.get(name)
      if (active && active.child.exitCode === null && !active.child.killed) return { ok: false, detail: '该虚拟主机的洁净浏览器仍在运行，为避免 Chromium 单实例沿用旧代理配置，请先关闭已打开的浏览器窗口后再重新启动。', env: await this.inspect(signal) }
      let proxy: { url?: string; noProxy: string[] }
      try {
        proxy = await this.resolveProxy(name, 'http://127.0.0.1:1', meta.isolation?.proxyUrl ?? meta.proxyUrl, signal, true)
      } catch (error) {
        return { ok: false, detail: `${boundedError(error)} 已拒绝启动浏览器。`, env: await this.inspect(signal) }
      }
      if (!proxy.url) return { ok: false, detail: '请先为该虚拟主机配置并验证固定代理地址，再启动洁净浏览器，以免泄露本机直连 IP。', env: await this.inspect(signal) }
      const browser = await discoverWindowsBrowser(this.browserExists)
      if (!browser) return { ok: false, detail: '未在系统白名单路径中发现 Chrome、Edge 或 Brave。', env: await this.inspect(signal) }
      const profileDir = join(dir, 'browser-profile')
      const defaultDir = join(profileDir, 'Default')
      const preferencesPath = join(defaultDir, 'Preferences')
      const locale = meta.isolation?.locale ?? 'en_US.UTF-8'
      const languages = localeToBrowserLang(locale)
      const timezone = meta.isolation?.timezone && meta.isolation.timezone !== 'auto' ? meta.isolation.timezone : meta.lastHealth?.exitTimezone ?? 'America/Los_Angeles'
      let child: ChildProcess | undefined
      try {
        const realVmDir = await this.ensureBrowserProfileDirs(dir, profileDir)
        if (await this.browserProfileBusy(profileDir)) return { ok: false, detail: '浏览器配置目录已被占用，为避免 Chromium 单实例沿用旧代理配置，请先关闭已打开的浏览器窗口后再重新启动。', env: await this.inspect(signal) }
        const { realDefaultDir, exists } = await this.verifyBrowserPreferencesPath(dir, realVmDir, preferencesPath)
        const preferences = exists ? await readFile(join(realDefaultDir, 'Preferences'), 'utf8') : undefined
        const args = buildCleanBrowserArgs({ profileDir, proxyUrl: proxy.url, ...languages, url: targetUrl })
        await this.writeBrowserPreferencesAtomically(dir, realVmDir, preferencesPath, buildCleanBrowserPreferences(preferences, languages))
        emit('正在启动独立洁净浏览器…')
        child = await this.spawnBrowserDetached(browser, args, { env: { ...this.env, TZ: timezone, LANG: locale, LC_ALL: locale }, detached: true, stdio: 'ignore' })
        if (child.pid !== undefined && Number.isSafeInteger(child.pid) && child.pid > 0) {
          const checkedDefaultDir = await this.verifyBrowserProfileParents(dir, realVmDir, defaultDir)
          if (relative(realDefaultDir, checkedDefaultDir) !== '') throw new Error('浏览器配置目录在进程启动期间发生变化。')
          await writeFile(join(dirname(checkedDefaultDir), '.amesh-browser-pid'), `${child.pid}\n`, { flag: 'wx', mode: 0o600 })
        } else if (typeof child.once === 'function') {
          throw new Error('浏览器进程未提供有效 PID。')
        }
      } catch (error) {
        try { child?.kill() } catch { /* The child may have already exited. */ }
        return { ok: false, detail: `启动洁净浏览器失败：${boundedError(error)}`, env: await this.inspect(signal).catch(() => undefined) }
      }
      child.unref?.()
      const entry: { child: ChildProcess; proxyServer: string } = { child, proxyServer: proxy.url }
      this.activeBrowsers.set(name, entry)
      child.once?.('exit', () => { if (this.activeBrowsers.get(name) === entry) this.activeBrowsers.delete(name) })
      child.once?.('error', () => { if (this.activeBrowsers.get(name) === entry) this.activeBrowsers.delete(name) })
      const browserResult: NonNullable<VmActionResult['browser']> = {
        ok: true,
        detail: `洁净浏览器已启动（已注入环境变量 TZ=${timezone} 与语言 ${languages.lang}，建议在检测页核验实际出口与时区）。`,
        browser,
        profileDir,
        timezone,
        locale,
        proxyRedacted: redactProxyUrl(proxy.url),
        url: targetUrl,
      }
      const env = await this.inspect(signal)
      const vm = env.vms.find(item => item.name === name)
      return { ok: true, detail: browserResult.detail, env, vm, browser: browserResult }
    }, signal)
  }

  private async freeDiskGb(): Promise<number | undefined> {
    try {
      let probe = this.root
      while (!(await exists(probe))) {
        const parent = dirname(probe)
        if (parent === probe) return undefined
        probe = parent
      }
      const info = await statfs(probe)
      return Math.round((Number(info.bavail) * Number(info.bsize) / GiB) * 10) / 10
    } catch {
      return undefined
    }
  }

  private async baseImageCached(): Promise<boolean> {
    try {
      const entries = await readdir(this.root, { withFileTypes: true })
      return entries.some(entry => entry.isFile() && /^base-.+\.tar$/u.test(entry.name))
    } catch {
      return false
    }
  }

  /** Ownership check: real directory inside root plus a factory `meta.json` that names it. */
  private async resolveManagedDir(name: string): Promise<string | undefined> {
    const dir = join(this.root, name)
    if (!isInside(this.root, join(this.root, name))) return undefined
    try {
      const entry = await lstat(dir)
      if (!entry.isDirectory() || entry.isSymbolicLink()) return undefined
      const [realRoot, realDir] = await Promise.all([realpath(this.root), realpath(dir)])
      if (!isInside(realRoot, realDir)) return undefined
      const meta = await this.managedMeta(dir, name)
      return meta ? realDir : undefined
    } catch {
      return undefined
    }
  }

  private async managedMeta(dir: string, name: string): Promise<VmMeta | undefined> {
    const meta = await this.readMeta(dir)
    if (!meta || meta.managedBy !== 'agent-mesh' || meta.name !== name) return undefined
    return meta
  }

  private async readMeta(dir: string): Promise<VmMeta | undefined> {
    try {
      // Never follow a link out of the managed root when reading factory metadata.
      const dirEntry = await lstat(dir)
      if (!dirEntry.isDirectory() || dirEntry.isSymbolicLink()) return undefined
      const metaPath = join(dir, 'meta.json')
      const metaEntry = await lstat(metaPath)
      if (!metaEntry.isFile() || metaEntry.isSymbolicLink()) return undefined
      const [realRoot, realDir, realMeta] = await Promise.all([realpath(this.root), realpath(dir), realpath(metaPath)])
      if (!isInside(realRoot, realDir) || !isInside(realRoot, realMeta)) return undefined
      const parsed = JSON.parse(await readFile(metaPath, 'utf8')) as Partial<VmMeta>
      if (parsed.managedBy !== 'agent-mesh' || typeof parsed.name !== 'string' || !isManagedVmName(parsed.name)) return undefined
      return {
        managedBy: 'agent-mesh',
        name: parsed.name,
        packs: Array.isArray(parsed.packs) ? parsed.packs.filter((pack): pack is VmPackId => pack === 'codex' || pack === 'lvs-haproxy') : [],
        installedPacks: Array.isArray(parsed.installedPacks) ? parsed.installedPacks.filter((pack): pack is VmPackId => pack === 'codex' || pack === 'lvs-haproxy') : [],
        ...(typeof parsed.proxyUrl === 'string' ? { proxyUrl: parsed.proxyUrl } : {}),
        ...(parsed.isolation ? { isolation: parsed.isolation } : {}),
        ...(parsed.lastHealth ? { lastHealth: parsed.lastHealth } : {}),
        createdAt: typeof parsed.createdAt === 'string' ? parsed.createdAt : new Date(0).toISOString(),
        ...(parsed.needsCleanInit === true ? { needsCleanInit: true } : {}),
        ...(typeof parsed.identityCleaned === 'boolean' ? { identityCleaned: parsed.identityCleaned } : {}),
      }
    } catch {
      return undefined
    }
  }

  private async writeMeta(dir: string, meta: VmMeta) {
    await writeFile(join(dir, 'meta.json'), JSON.stringify(meta, null, 2), { mode: 0o600 })
  }
}
