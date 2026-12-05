import { randomUUID } from 'node:crypto'
import type { HyperVProbeStatus, VmEnvHealthReport, VmHealthCheckId, VmHealthCheckItem, VmIsolationProfile } from '@agent-mesh/shared'
import { validateProxyUrl, type VmEmitter } from './vm-provider.js'

const TIMEZONE_PATTERN = /^[A-Za-z_]{1,24}(?:\/[A-Za-z0-9_+-]{1,32}){1,2}$/u
const LOCALE_PATTERN = /^[a-z]{2}_[A-Z]{2}(?:\.UTF-8)?$/u
const IPV4_PATTERN = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/u
const COUNTRY_PATTERN = /^[A-Z]{2}$/u
const BROWSER_HOST_PATTERN = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/iu
const CN_DNS_SERVERS = new Set(['114.114.114.114', '223.5.5.5', '223.6.6.6', '119.29.29.29', '180.76.76.76'])

export interface VmHealthSample {
  exitIp?: string
  exitIpSources?: number
  exitIpConflict?: boolean
  exitCountry?: string
  exitCity?: string
  exitTimezone?: string
  exitOrg?: string
  latenciesMs?: number[]
  probeTotal?: number
  guestTimezone?: string
  guestLocale?: string
  guestIpv6Count?: number
  dnsBlocked?: boolean | null
  resolvNameservers?: string[]
  proxyUsed?: string
}

export function validateIanaTimezone(raw?: string | null): string | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'string') throw new Error('目标时区必须是字符串。')
  const value = raw.trim()
  if (!value) return undefined
  if (value === 'auto' || value === 'UTC') return value
  if (raw !== value || !TIMEZONE_PATTERN.test(value) || value.includes('..')) {
    throw new Error('目标时区必须是合法 IANA 时区、UTC 或 auto。')
  }
  return value
}

export function validateLocale(raw?: string | null): string | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'string') throw new Error('语言区域必须是字符串。')
  const value = raw.trim()
  if (!value) return undefined
  if (raw !== value || !LOCALE_PATTERN.test(value)) throw new Error('语言区域格式必须是 en_US 或 en_US.UTF-8。')
  return value.endsWith('.UTF-8') ? value : `${value}.UTF-8`
}

export function validateIpv4(raw?: string | null): string | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'string') throw new Error('IPv4 地址必须是字符串。')
  const value = raw.trim()
  if (!value) return undefined
  if (raw !== value || !IPV4_PATTERN.test(value)) throw new Error('IPv4 地址格式不合法。')
  return value
}

export function isPublicIpv4(ip: string): boolean {
  if (!IPV4_PATTERN.test(ip)) return false
  const parts = ip.split('.').map(value => Number(value))
  const first = parts[0] ?? 0
  const second = parts[1] ?? 0
  const third = parts[2] ?? 0
  if (first === 0 || first === 10 || first === 127) return false
  if (first === 100 && second >= 64 && second <= 127) return false
  if (first === 169 && second === 254) return false
  if (first === 172 && second >= 16 && second <= 31) return false
  if (first === 192 && second === 0 && (third === 0 || third === 2)) return false
  if (first === 192 && second === 168) return false
  if (first === 198 && (second === 18 || second === 19)) return false
  if (first === 198 && second === 51 && third === 100) return false
  if (first === 203 && second === 0 && third === 113) return false
  return first < 224
}

export function validateCountryCode(raw?: string | null): string | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'string') throw new Error('国家代码必须是字符串。')
  const value = raw.trim().toUpperCase()
  if (!value) return undefined
  if (!COUNTRY_PATTERN.test(value)) throw new Error('国家代码必须是两位 ISO-2 字母。')
  if (value === 'CN') throw new Error('隔离出口目标地区不能设为中国大陆。')
  return value
}

export function validateIsolationProfile(raw: unknown): VmIsolationProfile {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('隔离配置必须是对象。')
  const input = raw as Partial<VmIsolationProfile>
  if (input.strictProxy !== undefined && typeof input.strictProxy !== 'boolean') throw new Error('strictProxy 必须是布尔值。')
  const profile = validateIsolationFields(input)
  if (Object.hasOwn(input, 'proxyUrl') && (input.proxyUrl === null || (typeof input.proxyUrl === 'string' && !input.proxyUrl.trim()))) {
    profile.proxyUrl = ''
  }
  if (Object.hasOwn(input, 'expectedExitIp') && (input.expectedExitIp === null || (typeof input.expectedExitIp === 'string' && !input.expectedExitIp.trim()))) {
    profile.expectedExitIp = ''
  }
  if (Object.hasOwn(input, 'expectedCountry') && (input.expectedCountry === null || (typeof input.expectedCountry === 'string' && !input.expectedCountry.trim()))) {
    profile.expectedCountry = ''
  }
  return profile
}

function validateIsolationFields(input: Partial<VmIsolationProfile>): VmIsolationProfile {
  const proxyUrl = validateProxyUrl(input.proxyUrl)
  const timezone = validateIanaTimezone(input.timezone)
  const locale = validateLocale(input.locale)
  const expectedExitIp = validateIpv4(input.expectedExitIp)
  const expectedCountry = validateCountryCode(input.expectedCountry)
  return {
    ...(proxyUrl ? { proxyUrl } : {}),
    ...(timezone ? { timezone } : {}),
    ...(locale ? { locale } : {}),
    ...(input.strictProxy !== undefined ? { strictProxy: input.strictProxy } : {}),
    ...(expectedExitIp ? { expectedExitIp } : {}),
    ...(expectedCountry ? { expectedCountry } : {}),
  }
}

export function redactUrlCredentials(value: string): string {
  if (value.includes('://')) {
    const stripped = value.replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/giu, '$1')
    if (stripped !== value) return stripped
  }
  try {
    const url = new URL(value)
    if (url.username || url.password) {
      url.username = ''
      url.password = ''
      return url.href
    }
  } catch {
    // Not URL-shaped; return the original text untouched.
  }
  return value
}

export function validateBrowserUrl(raw?: string | null): string | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'string') throw new Error('浏览器地址必须是字符串。')
  const value = raw.trim()
  if (!value) return undefined
  if (raw !== value || /[\u0000-\u0020]/u.test(value)) throw new Error('浏览器地址不能包含空白或控制字符。')
  let url: URL
  try { url = new URL(value) } catch { throw new Error('浏览器地址必须是合法 URL。') }
  const localHttp = url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname.toLowerCase())
  if (url.protocol !== 'https:' && !localHttp) throw new Error('浏览器地址仅允许 HTTPS 或本机 HTTP 地址。')
  if (url.username || url.password || url.hash || !BROWSER_HOST_PATTERN.test(url.hostname)) throw new Error('浏览器地址不合法。')
  return url.href
}

export function normalizeChromiumProxyServer(rawProxyUrl: string): { proxyServer: string; proxyHost: string } {
  if (typeof rawProxyUrl !== 'string' || !rawProxyUrl) throw new Error('洁净浏览器代理地址不能为空。')
  if (/[?#;,=\s\p{Cc}]/u.test(rawProxyUrl)) throw new Error('洁净浏览器代理地址不能包含查询参数、片段、注入字符、空白或控制字符。')
  const scheme = /^(?:https?|socks5):\/\//iu.exec(rawProxyUrl)?.[0]
  if (!scheme) throw new Error('洁净浏览器代理地址仅支持 http://、https:// 或 socks5://。')
  const authority = rawProxyUrl.slice(scheme.length).replace(/\/$/u, '')
  if (!authority || authority.includes('/') || authority.includes('\\')) throw new Error('洁净浏览器代理地址必须包含主机且不能包含路径。')
  let url: URL
  try { url = new URL(rawProxyUrl) } catch { throw new Error('洁净浏览器代理地址必须是合法 URL。') }
  if (!['http:', 'https:', 'socks5:'].includes(url.protocol)) throw new Error('洁净浏览器代理地址仅支持 http、https 或 socks5 协议。')
  if (url.username || url.password) throw new Error('洁净浏览器不支持带账号密码的代理地址（Chromium 手动代理参数不安全且不支持内嵌凭据），请改用本地无密代理端口')
  if (url.pathname && url.pathname !== '/') throw new Error('洁净浏览器代理地址不能包含路径。')
  if (url.search) throw new Error('洁净浏览器代理地址不能包含查询参数。')
  if (url.hash) throw new Error('洁净浏览器代理地址不能包含 hash。')
  const dnsHostnamePattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/iu
  const hostname = url.hostname
  const validHostname = IPV4_PATTERN.test(hostname)
    || /^\[[0-9A-Fa-f:]+\]$/u.test(hostname)
    || (hostname.length <= 253 && dnsHostnamePattern.test(hostname))
  const port = url.port ? Number(url.port) : undefined
  if (!url.hostname || !validHostname || (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535))) throw new Error('洁净浏览器代理主机或端口不合法。')
  return { proxyServer: `${url.protocol}//${url.host}`, proxyHost: url.hostname }
}

export function redactProxyUrl(raw?: string): string | undefined {
  if (!raw) return undefined
  try {
    const url = new URL(raw)
    url.username = ''
    url.password = ''
    return url.href
  } catch {
    return undefined
  }
}

const checkLabel: Record<VmHealthCheckId, string> = {
  proxy_stability: '代理稳定性',
  exit_ip: '出口 IP',
  non_cn: '出口地区',
  timezone: '时区对齐',
  locale: '语言区域',
  ipv6: 'IPv6 泄露',
  dns_leak: 'DNS 防泄露',
}

const item = (id: VmHealthCheckId, status: VmHealthCheckItem['status'], detail: string): VmHealthCheckItem => ({
  id, label: checkLabel[id], status, detail: redactUrlCredentials(detail).slice(0, 800),
})

const finiteNumber = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined

export function evaluateVmHealth(sample: VmHealthSample, profile: VmIsolationProfile, vmName: string): VmEnvHealthReport {
  const latencies = (sample.latenciesMs ?? []).filter(value => Number.isFinite(value) && value >= 0)
  const latencyAvgMs = latencies.length ? Math.round(latencies.reduce((sum, value) => sum + value, 0) / latencies.length) : undefined
  const latencyJitterMs = latencies.length ? Math.round(Math.max(...latencies) - Math.min(...latencies)) : undefined
  const probeTotal = finiteNumber(sample.probeTotal)
  const lossPercent = probeTotal === undefined ? undefined : Math.round((probeTotal - latencies.length) / probeTotal * 1000) / 10
  const checks: VmHealthCheckItem[] = []

  if (lossPercent === 0 && (latencyAvgMs ?? Number.POSITIVE_INFINITY) <= 1200 && (latencyJitterMs ?? Number.POSITIVE_INFINITY) <= 500) {
    checks.push(item('proxy_stability', 'pass', `平均延迟 ${latencyAvgMs}ms，抖动 ${latencyJitterMs}ms，丢包 0%。`))
  } else if ((lossPercent ?? 100) < 50 && (latencyAvgMs ?? 0) <= 1200 && (latencyJitterMs ?? 0) <= 500) {
    checks.push(item('proxy_stability', 'warn', `丢包 ${lossPercent}%，延迟 ${latencyAvgMs ?? '未知'}ms，抖动 ${latencyJitterMs ?? '未知'}ms。`))
  } else {
    checks.push(item('proxy_stability', 'fail', `网络稳定性不足：丢包 ${lossPercent ?? 100}%，延迟 ${latencyAvgMs ?? '未知'}ms，抖动 ${latencyJitterMs ?? '未知'}ms。`))
  }

  const exitIpConflict = sample.exitIpConflict === true
  const rawExitIp = exitIpConflict ? undefined : validateIpv4(sample.exitIp)
  const exitIp = rawExitIp && isPublicIpv4(rawExitIp) ? rawExitIp : undefined
  if (exitIpConflict) checks.push(item('exit_ip', 'fail', '多个独立来源返回了不同的公网 IPv4，无法确认出口。'))
  else if (!rawExitIp) checks.push(item('exit_ip', 'fail', '未取得有效公网 IPv4 出口。'))
  else if (!exitIp) checks.push(item('exit_ip', 'fail', `检测到非公网保留 IPv4（${rawExitIp}）。`))
  else if (sample.exitIpSources === 1) checks.push(item('exit_ip', 'warn', `仅一个来源返回公网 IPv4 ${exitIp}，尚未完成交叉核验。`))
  else if (profile.expectedExitIp && exitIp !== profile.expectedExitIp) checks.push(item('exit_ip', 'fail', `出口 IP 已漂移，基准为 ${profile.expectedExitIp}，当前为 ${exitIp}。`))
  else checks.push(item('exit_ip', 'pass', `当前出口 IPv4：${exitIp}。`))

  const country = typeof sample.exitCountry === 'string' ? sample.exitCountry.trim().toUpperCase() : ''
  if (country === 'CN') checks.push(item('non_cn', 'fail', '当前出口为中国大陆，已硬性阻断。'))
  else if (profile.expectedCountry && country && country !== profile.expectedCountry) checks.push(item('non_cn', 'fail', `出口国家不匹配：期望 ${profile.expectedCountry}，实际 ${country || '未知'}。`))
  else if (!country) checks.push(item('non_cn', profile.strictProxy ? 'fail' : 'warn', '未取得出口国家。'))
  else checks.push(item('non_cn', 'pass', `出口国家：${country}。`))

  const rawTimezone = typeof sample.exitTimezone === 'string' ? sample.exitTimezone.trim() : ''
  const detectedExitTimezone = rawTimezone && rawTimezone !== 'auto' ? validateIanaTimezone(rawTimezone) : undefined
  const targetTimezone = profile.timezone && profile.timezone !== 'auto' ? profile.timezone : detectedExitTimezone
  const guestTimezone = sample.guestTimezone?.trim()
  const guestSignalsChina = ['Asia/Shanghai', 'PRC', 'CST'].includes(guestTimezone ?? '')
  if (!targetTimezone) checks.push(item('timezone', 'warn', '未取得可对齐的出口时区。'))
  else if (!guestTimezone) checks.push(item('timezone', 'fail', '未能读取来宾时区。'))
  else if (guestTimezone !== targetTimezone || (guestSignalsChina && targetTimezone !== 'Asia/Shanghai')) {
    checks.push(item('timezone', 'fail', `来宾时区 ${guestTimezone} 与目标时区 ${targetTimezone} 不一致。`))
  } else checks.push(item('timezone', 'pass', `来宾时区与目标 ${targetTimezone} 一致。`))

  const targetLocale = profile.locale ?? 'en_US.UTF-8'
  const guestLocale = sample.guestLocale ?? ''
  if (/zh/iu.test(guestLocale) || !guestLocale.toLowerCase().startsWith(targetLocale.slice(0, 5).toLowerCase())) {
    checks.push(item('locale', 'fail', `来宾语言区域 ${guestLocale || '未知'} 未达到 ${targetLocale}。`))
  } else checks.push(item('locale', 'pass', `来宾语言区域：${guestLocale}。`))

  const ipv6Count = finiteNumber(sample.guestIpv6Count)
  if (ipv6Count === 0) checks.push(item('ipv6', 'pass', '未发现全局 IPv6 地址。'))
  else if (ipv6Count !== undefined) checks.push(item('ipv6', 'fail', `发现 ${ipv6Count} 个全局 IPv6 地址。`))
  else checks.push(item('ipv6', 'warn', '未能确认全局 IPv6 地址数量。'))

  const nameservers = sample.resolvNameservers ?? []
  if (sample.dnsBlocked === true) checks.push(item('dns_leak', 'pass', '公网 53 直连已被阻断。'))
  else if (nameservers.some(value => CN_DNS_SERVERS.has(value))) checks.push(item('dns_leak', 'fail', `DNS 配置包含国内公共服务器：${nameservers.filter(value => CN_DNS_SERVERS.has(value)).join(', ')}。`))
  else if (sample.dnsBlocked === null) checks.push(item('dns_leak', 'warn', '未能确认公网 53 直连是否被阻断，未将其判为通过。'))
  else checks.push(item('dns_leak', 'warn', '公网 53 直连未被确认阻断，请开启严格模式或使用洁净浏览器 DoH。'))

  const overall = checks.some(check => check.status === 'fail') ? 'blocked'
    : checks.some(check => check.status === 'warn' || check.status === 'unknown') ? 'warning' : 'ready'
  return {
    vmName,
    checkedAt: new Date().toISOString(),
    overall,
    proxyUsed: redactProxyUrl(sample.proxyUsed),
    ...(exitIp ? { exitIp } : {}),
    ...(country ? { exitCountry: country } : {}),
    ...(sample.exitCity ? { exitCity: redactUrlCredentials(String(sample.exitCity)).slice(0, 120) } : {}),
    ...(detectedExitTimezone ? { exitTimezone: redactUrlCredentials(detectedExitTimezone).slice(0, 120) } : {}),
    ...(sample.exitOrg ? { exitOrg: redactUrlCredentials(String(sample.exitOrg)).slice(0, 160) } : {}),
    ...(latencyAvgMs !== undefined ? { latencyAvgMs } : {}),
    ...(latencyJitterMs !== undefined ? { latencyJitterMs } : {}),
    ...(lossPercent !== undefined ? { lossPercent } : {}),
    ...(guestTimezone ? { guestTimezone: redactUrlCredentials(guestTimezone).slice(0, 120) } : {}),
    ...(guestLocale ? { guestLocale: redactUrlCredentials(guestLocale).slice(0, 120) } : {}),
    ...(ipv6Count !== undefined ? { guestIpv6Count: ipv6Count } : {}),
    checks,
  }
}

export function localeToBrowserLang(locale?: string): { lang: string; acceptLang: string } {
  let safe = 'en_US.UTF-8'
  try {
    const candidate = validateLocale(locale)
    // Browsers must never inherit a Chinese locale when isolation is requested.
    if (candidate && !/^zh/iu.test(candidate)) safe = candidate
  } catch {
    safe = 'en_US.UTF-8'
  }
  const [language, region] = safe.slice(0, 5).split('_')
  return { lang: `${language}-${region}`, acceptLang: `${language}-${region},${language};q=0.9` }
}

export function buildCleanBrowserPreferences(existingJson: string | undefined, opts: { lang: string; acceptLang: string }): string {
  let value: Record<string, unknown> = {}
  if (existingJson) {
    try { value = JSON.parse(existingJson) as Record<string, unknown> } catch { value = {} }
  }
  return JSON.stringify({
    ...value,
    intl: {
      ...(typeof value.intl === 'object' && value.intl ? value.intl as Record<string, unknown> : {}),
      accept_languages: opts.acceptLang,
      selected_languages: opts.lang,
    },
    translate: { ...readNested(value, 'translate'), enabled: false },
    webrtc: {
      ...readNested(value, 'webrtc'),
      ip_handling_policy: 'disable_non_proxied_udp',
      multiple_routes_enabled: false,
      nonproxied_udp_enabled: false,
    },
    dns_over_https: { ...readNested(value, 'dns_over_https'), mode: 'secure', templates: 'https://cloudflare-dns.com/dns-query' },
  }, null, 2)
}

function readNested(value: unknown, key: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const nested = (value as Record<string, unknown>)[key]
  return nested && typeof nested === 'object' && !Array.isArray(nested) ? nested as Record<string, unknown> : {}
}

export function buildCleanBrowserArgs(opts: { profileDir: string; proxyUrl: string; lang: string; acceptLang: string; url: string }): string[] {
  const normalized = normalizeChromiumProxyServer(opts.proxyUrl)
  const proxyHost = normalized.proxyHost
  return [
    `--user-data-dir=${opts.profileDir}`,
    `--lang=${opts.lang}`,
    `--accept-lang=${opts.acceptLang}`,
    `--proxy-server=${normalized.proxyServer}`,
    '--proxy-bypass-list=<-loopback>',
    `--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE ${proxyHost}`,
    '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
    '--disable-features=Translate,MediaRouter',
    '--no-first-run',
    '--no-default-browser-check',
    opts.url,
  ]
}

export const WINDOWS_BROWSER_PATHS = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/BraveSoftware/Brave-Browser/Application/brave.exe',
  'C:/Program Files (x86)/BraveSoftware/Brave-Browser/Application/brave.exe',
] as const

export async function discoverWindowsBrowser(existsFn: (path: string) => boolean | Promise<boolean>): Promise<string | undefined> {
  for (const path of WINDOWS_BROWSER_PATHS) {
    if (await existsFn(path)) return path
  }
  return undefined
}

export type HyperVRunner = (file: string, args: string[], request: { env: NodeJS.ProcessEnv; timeoutMs: number; signal?: AbortSignal }) => Promise<{ stdout: string | Buffer }>

export async function probeHyperV(run: HyperVRunner, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<HyperVProbeStatus> {
  if (process.platform !== 'win32' && env.AMESH_HYPERV_PLATFORM !== 'win32') {
    return { supported: false, vmmsRunning: false, hypervisorPresent: false, detail: '当前主机不是 Windows，未探测 Hyper-V。' }
  }
  const command = [
    '$os = Get-CimInstance Win32_OperatingSystem | Select-Object -First 1',
    '$service = Get-Service vmms -ErrorAction SilentlyContinue',
    '$system = Get-CimInstance Win32_ComputerSystem | Select-Object -First 1',
    '$data = [ordered]@{ caption = [string]$os.Caption; vmms = [string]$service.Status; hypervisor = [bool]$system.HypervisorPresent }',
    '$data | ConvertTo-Json -Compress',
  ].join('; ')
  try {
    const { stdout } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { env, timeoutMs: 8_000, signal })
    const parsed = JSON.parse(String(stdout).replaceAll('\u0000', '').trim()) as { caption?: string; vmms?: string; hypervisor?: boolean }
    const vmmsRunning = parsed.vmms === 'Running'
    const hypervisorPresent = parsed.hypervisor === true
    return {
      supported: vmmsRunning || hypervisorPresent,
      ...(parsed.caption ? { osCaption: parsed.caption.slice(0, 160) } : {}),
      vmmsRunning,
      hypervisorPresent,
      detail: vmmsRunning ? '运行中 · 已就绪' : '未开启',
    }
  } catch {
    return { supported: false, vmmsRunning: false, hypervisorPresent: false, detail: '未能只读探测 Hyper-V 状态。' }
  }
}

export const HEALTH_CHECK_SCRIPT = `set -eu
[ -n "\${AMESH_PROXY_URL:-}" ] || { echo "missing AMESH_PROXY_URL" >&2; exit 1; }
unset NO_PROXY no_proxy HTTP_PROXY HTTPS_PROXY ALL_PROXY http_proxy https_proxy all_proxy

base_url() { curl -q -fsS --connect-timeout 4 --max-time 6 --noproxy '' --proxy "$AMESH_PROXY_URL" "$1" 2>/dev/null || true; }
curl_probe() {
  method="$1"
  url="$2"
  case "$method" in
    GET) curl -q -fsS --connect-timeout 4 --max-time 6 --noproxy '' --proxy "$AMESH_PROXY_URL" "$url" 2>/dev/null ;;
    *) return 1 ;;
  esac
}

exit_ip_result="$(
  for entry in ipv4.icanhazip.com checkip.amazonaws.com whatismyip.akamai.com api.ipify.org ipv4.ident.me; do
    body="$(curl_probe GET "https://$entry")" || continue
    case "$body" in
      *[!0-9.]*|'') continue ;;
    esac
    printf '%s\\n' "$body"
  done | awk '
    function is_public_ipv4(ip, parts, i, first, second, third) {
      if (split(ip, parts, /[.]/) != 4) return 0
      for (i = 1; i <= 4; i++) {
        if (parts[i] !~ /^(0|[1-9][0-9]?[0-9]?)$/ || parts[i] + 0 > 255) return 0
      }
      first = parts[1] + 0
      second = parts[2] + 0
      third = parts[3] + 0
      if (first == 0 || first == 10 || first == 127 || first >= 224) return 0
      if (first == 100 && second >= 64 && second <= 127) return 0
      if (first == 169 && second == 254) return 0
      if (first == 172 && second >= 16 && second <= 31) return 0
      if (first == 192 && second == 0 && (third == 0 || third == 2)) return 0
      if (first == 192 && second == 168) return 0
      if (first == 198 && (second == 18 || second == 19)) return 0
      if (first == 198 && second == 51 && third == 100) return 0
      if (first == 203 && second == 0 && third == 113) return 0
      return 1
    }
    is_public_ipv4($0) {
      counts[$0]++
      total++
    }
    END {
      for (ip in counts) {
        distinct++
        if (counts[ip] >= 2) confirmed = ip
        else single = ip
      }
      if (distinct > 1) print total, "true", "-"
      else if (confirmed != "") print total, "false", confirmed
      else if (single != "") print total, "false", "-", single
      else print 0, "false", "-"
    }
  '
)"
read -r exit_ip_sources exit_ip_conflict exit_ip single_source_ip <<EOF
$exit_ip_result
EOF
if [ "$exit_ip" = "-" ]; then exit_ip=""; fi
probe_ip="\${exit_ip:-$single_source_ip}"

country=""; city=""; timezone=""; org=""
if [ -n "$probe_ip" ]; then
  geo="$(base_url "https://ipwho.is/$probe_ip")" || true
  country="$(printf '%s' "$geo" | sed -n 's/.*"country_code"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p' | head -n 1)"
  city="$(printf '%s' "$geo" | sed -n 's/.*"city"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p' | head -n 1)"
  org="$(printf '%s' "$geo" | sed -n 's/.*"org"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p' | head -n 1)"
  if command -v node >/dev/null 2>&1; then
    timezone="$(node -e 'let d="";process.stdin.resume();process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>{try{const j=JSON.parse(d);const t=j.timezone&&typeof j.timezone==="object"?j.timezone.id:j.timezone;console.log(typeof t==="string"?t:"")}catch{console.log("")}})' <<EOF
$geo
EOF
)"
  elif command -v python3 >/dev/null 2>&1; then
    timezone="$(printf '%s' "$geo" | python3 -c 'import sys,json; 
try:
  d=json.load(sys.stdin); t=d.get("timezone")
  print(t.get("id") if isinstance(t, dict) else (t or ""))
except Exception:
  print("")' 2>/dev/null)"
  fi
  if [ -z "$timezone" ]; then
    timezone="$(printf '%s' "$geo" | sed -n 's/.*"timezone"[[:space:]]*:[[:space:]]*{.*"id"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p' | head -n 1)"
  fi
  if [ -z "$timezone" ] || [ "$timezone" = "auto" ]; then
    geo2="$(base_url "https://ipapi.co/$probe_ip/json/")" || true
    timezone="$(printf '%s' "$geo2" | sed -n 's/.*"timezone"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p' | head -n 1)"
    if [ -n "$timezone" ] && [ -z "$country" ]; then country="$(printf '%s' "$geo2" | sed -n 's/.*"country"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p' | head -n 1)"; fi
  fi
fi

latencies=""
probe_total=4
for index in 1 2 3 4; do
  target="https://www.gstatic.com/generate_204"
  if [ "$index" -ge 3 ]; then target="https://cp.cloudflare.com/generate_204"; fi
  start="$(date +%s%3N)"
  if curl_probe GET "$target" >/dev/null 2>&1; then
    end="$(date +%s%3N)"
    value=$((end - start))
    latencies="\${latencies:+$latencies,}$value"
  fi
done

guest_timezone=""
if [ -r /etc/timezone ]; then guest_timezone="$(tr -d '\\r\\n' < /etc/timezone)"; fi
if [ -z "$guest_timezone" ]; then guest_timezone="$(readlink -f /etc/localtime 2>/dev/null | sed 's#^.*/zoneinfo/##' || true)"; fi
guest_locale=""
if [ -r /etc/default/locale ]; then guest_locale="$(sed -n 's/^LANG=//p' /etc/default/locale | tr -d '"' | head -n 1)"; fi
if [ -z "$guest_locale" ] && [ -r /etc/profile.d/agent-mesh-isolation.sh ]; then guest_locale="$(sed -n 's/^export LANG=//p' /etc/profile.d/agent-mesh-isolation.sh | tr -d '"' | head -n 1)"; fi
guest_ipv6_count="$(ip -6 -o addr show scope global 2>/dev/null | wc -l | tr -d ' ')"
resolv_nameservers="$(sed -n 's/^nameserver[[:space:]]*//p' /etc/resolv.conf 2>/dev/null | tr '\\n' ',' | sed 's/,$//')"

dns_blocked=false
if command -v dig >/dev/null 2>&1; then
  if dig +short +time=2 +tries=1 @1.1.1.1 example.com A >/dev/null 2>&1; then dns_blocked=false; else dns_blocked=true; fi
elif command -v nslookup >/dev/null 2>&1; then
  if nslookup -timeout=2 example.com 1.1.1.1 >/dev/null 2>&1; then dns_blocked=false; else dns_blocked=true; fi
elif command -v python3 >/dev/null 2>&1; then
  dns_blocked="$(python3 -c 'import errno, socket
q=bytes([0x12,0x34,0x01,0x00,0x00,0x01,0x00,0x00,0x00,0x00,0x00,0x00,7])+b"example"+bytes([3])+b"com"+bytes([0,0,1,0,1])
try:
  with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
    s.settimeout(2)
    s.sendto(q, ("1.1.1.1", 53))
    s.recvfrom(512)
except (socket.timeout, PermissionError, ConnectionRefusedError):
  print("true")
except OSError as error:
  print("true" if error.errno in (errno.EPERM, errno.EACCES, errno.ENETUNREACH, errno.EHOSTUNREACH, errno.ECONNREFUSED) else "null")
except Exception:
  print("null")
else:
  print("false")' 2>/dev/null || echo null)"
elif command -v node >/dev/null 2>&1; then
  dns_blocked="$(node -e 'const d=require("dgram").createSocket("udp4");const q=Buffer.concat([Buffer.from("000101000001000000000000","hex"),Buffer.from([7]),Buffer.from("example"),Buffer.from([3]),Buffer.from("com"),Buffer.from([0]),Buffer.from("00010001","hex")]);d.on("message",()=>{console.log("false");d.close()});d.on("error",()=>{console.log("true");d.close()});d.send(q,53,"1.1.1.1");setTimeout(()=>{console.log("true");d.close()},2000).unref()' 2>/dev/null || echo null)"
else
  dns_blocked=null
fi

printf '{"exitIp":"%s","exitIpSources":%s,"exitIpConflict":%s,"exitCountry":"%s","exitCity":"%s","exitTimezone":"%s","exitOrg":"%s","latenciesMs":"%s","probeTotal":%s,"guestTimezone":"%s","guestLocale":"%s","guestIpv6Count":%s,"dnsBlocked":%s,"resolvNameservers":"%s"}\\n' "$probe_ip" "$exit_ip_sources" "$exit_ip_conflict" "$country" "$city" "$timezone" "$org" "$latencies" "$probe_total" "$guest_timezone" "$guest_locale" "$guest_ipv6_count" "$dns_blocked" "$resolv_nameservers"
`

export function parseHealthSample(stdout: string | Buffer, emit?: VmEmitter): VmHealthSample {
  const line = String(stdout).replaceAll('\u0000', '').trim().split('\n').reverse().find(value => value.trim().startsWith('{')) ?? ''
  if (!line) {
    if (emit) emit('环境体检脚本未返回 JSON 结果。')
    throw new Error('环境体检脚本未返回 JSON 结果。')
  }
  const raw = JSON.parse(line) as Record<string, unknown>
  return {
    ...raw,
    latenciesMs: typeof raw.latenciesMs === 'string' && raw.latenciesMs ? raw.latenciesMs.split(',').map(value => Number(value)).filter(value => Number.isFinite(value)) : [],
    resolvNameservers: typeof raw.resolvNameservers === 'string' && raw.resolvNameservers ? raw.resolvNameservers.split(',').map(value => value.trim()).filter(Boolean) : [],
  } as VmHealthSample
}
