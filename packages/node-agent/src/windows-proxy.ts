import { execFile } from 'node:child_process'

export interface WindowsProxyConfig {
  httpProxy?: string
  httpsProxy?: string
  allProxy?: string
  noProxy: string[]
}

/** Local and private-range addresses always stay direct. */
export const DEFAULT_NO_PROXY = [
  'localhost',
  '127.0.0.1',
  '::1',
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
]

const DISABLE_SWITCH = 'AGENT_MESH_SYSTEM_PROXY'
const DISABLED_VALUES = new Set(['0', 'false', 'off'])
const EXPLICIT_PROXY_KEYS = new Set(['http_proxy', 'https_proxy', 'all_proxy'])
const REGISTRY_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'

function regValue(output: string, name: string, type: string): string | undefined {
  const pattern = new RegExp(`^\\s*${name}\\s+${type}\\s+(.*)$`, 'imu')
  return pattern.exec(output)?.[1]?.trim()
}

function parseDword(raw: string | undefined): number | undefined {
  if (!raw) return undefined
  const text = raw.trim()
  const value = /^0x[0-9a-f]+$/iu.test(text) ? Number.parseInt(text.slice(2), 16) : Number.parseInt(text, 10)
  return Number.isFinite(value) ? value : undefined
}

function normalizeProxyUrl(raw: string, defaultScheme: string): string | undefined {
  const text = raw.trim()
  if (!text) return undefined
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//iu.test(text) ? text : `${defaultScheme}${text}`
  try {
    return new URL(candidate).hostname ? candidate : undefined
  } catch {
    return undefined
  }
}

function splitNoProxy(raw: string | undefined): string[] {
  const entries: string[] = []
  for (const part of (raw ?? '').split(/[;,]/u)) {
    const entry = part.trim()
    if (!entry || /^<local>$/iu.test(entry)) continue
    // Wildcard domains such as *.corp.local are the only wildcard form kept.
    if (entry.startsWith('*.')) { entries.push(entry.slice(1)); continue }
    // IP wildcards such as 127.* are already covered by the CIDR defaults.
    if (entry.includes('*')) continue
    entries.push(entry)
  }
  return entries
}

function mergeUnique(...groups: string[][]): string[] {
  const seen = new Set<string>()
  const merged: string[] = []
  for (const group of groups) {
    for (const entry of group) {
      const key = entry.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      merged.push(entry)
    }
  }
  return merged
}

export function parseWindowsProxy(regOutput: string): WindowsProxyConfig | undefined {
  const enabled = parseDword(regValue(regOutput, 'ProxyEnable', 'REG_DWORD'))
  if (!enabled) return undefined

  const server = regValue(regOutput, 'ProxyServer', 'REG_SZ')
  if (!server) return undefined

  let httpProxy: string | undefined
  let httpsProxy: string | undefined
  let allProxy: string | undefined

  if (server.includes('=')) {
    const protocols = new Map<string, string>()
    for (const part of server.split(';')) {
      const separator = part.indexOf('=')
      if (separator <= 0) continue
      const scheme = part.slice(0, separator).trim().toLowerCase()
      const value = part.slice(separator + 1).trim()
      if (scheme && value) protocols.set(scheme, value)
    }
    const http = protocols.get('http')
    const https = protocols.get('https') ?? http
    const socks = protocols.get('socks')
    httpProxy = http ? normalizeProxyUrl(http, 'http://') : undefined
    httpsProxy = https ? normalizeProxyUrl(https, 'http://') : undefined
    allProxy = (socks ? normalizeProxyUrl(socks, 'socks5://') : undefined) ?? httpsProxy ?? httpProxy
  } else {
    const single = normalizeProxyUrl(server, 'http://')
    if (single) {
      httpProxy = single
      httpsProxy = single
      allProxy = single
    }
  }

  if (!httpProxy && !httpsProxy && !allProxy) return undefined

  const noProxy = mergeUnique(splitNoProxy(regValue(regOutput, 'ProxyOverride', 'REG_SZ')), DEFAULT_NO_PROXY)
  return { httpProxy, httpsProxy, allProxy, noProxy }
}

function envEntry(env: NodeJS.ProcessEnv, name: string): { key: string; value: string } | undefined {
  const key = Object.keys(env).find(candidate => candidate.toLowerCase() === name.toLowerCase())
  return key ? { key, value: env[key] ?? '' } : undefined
}

function systemProxyDisabled(env: NodeJS.ProcessEnv): boolean {
  const value = envEntry(env, DISABLE_SWITCH)?.value.trim().toLowerCase()
  return value !== undefined && DISABLED_VALUES.has(value)
}

function hasExplicitProxy(env: NodeJS.ProcessEnv): boolean {
  return Object.keys(env).some(key => EXPLICIT_PROXY_KEYS.has(key.toLowerCase()) && (env[key] ?? '').trim() !== '')
}

export function applyProxyEnv(env: NodeJS.ProcessEnv, proxy?: WindowsProxyConfig): NodeJS.ProcessEnv {
  if (!proxy) return env
  if (systemProxyDisabled(env)) return env
  if (hasExplicitProxy(env)) return env

  const next: NodeJS.ProcessEnv = { ...env }
  if (proxy.httpProxy) next.HTTP_PROXY = proxy.httpProxy
  if (proxy.httpsProxy) next.HTTPS_PROXY = proxy.httpsProxy
  if (proxy.allProxy) next.ALL_PROXY = proxy.allProxy

  const existingNoProxy = Object.keys(env)
    .filter(key => key.toLowerCase() === 'no_proxy')
    .flatMap(key => (env[key] ?? '').split(/[;,\s]+/u))
    .map(entry => entry.trim())
    .filter(Boolean)
  next.NO_PROXY = mergeUnique(existingNoProxy, proxy.noProxy).join(',')
  // Drop other casings so tools reading the lowercase form cannot see a stale list.
  for (const key of Object.keys(next)) {
    if (key !== 'NO_PROXY' && key.toLowerCase() === 'no_proxy') delete next[key]
  }
  return next
}

let cachedProxy: { value: WindowsProxyConfig | undefined; expiresAt: number } | undefined
let pendingProxy: Promise<WindowsProxyConfig | undefined> | undefined

function queryWindowsProxy(): Promise<WindowsProxyConfig | undefined> {
  return new Promise<WindowsProxyConfig | undefined>(resolve => {
    execFile('reg.exe', ['query', REGISTRY_KEY], { windowsHide: true, timeout: 3000, encoding: 'utf8' }, (error, stdout) => {
      resolve(error ? undefined : parseWindowsProxy(stdout))
    })
  }).catch(() => undefined)
}

export async function readWindowsSystemProxy(ttlMs = 15_000): Promise<WindowsProxyConfig | undefined> {
  if (process.platform !== 'win32') return undefined
  if (cachedProxy && Date.now() < cachedProxy.expiresAt) return cachedProxy.value
  pendingProxy ??= queryWindowsProxy().then(value => {
    cachedProxy = { value, expiresAt: Date.now() + ttlMs }
    return value
  }).finally(() => { pendingProxy = undefined })
  return pendingProxy
}

export async function withWindowsProxyEnv(env: NodeJS.ProcessEnv): Promise<NodeJS.ProcessEnv> {
  if (process.platform !== 'win32') return env
  if (systemProxyDisabled(env) || hasExplicitProxy(env)) return env
  return applyProxyEnv(env, await readWindowsSystemProxy())
}
