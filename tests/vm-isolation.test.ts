import type { ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test, vi } from 'vitest'
import {
  HEALTH_CHECK_SCRIPT, WslVmProvider, buildCleanBrowserArgs, buildCleanBrowserPreferences,
  discoverWindowsBrowser, evaluateVmHealth, isPublicIpv4, localeToBrowserLang, normalizeChromiumProxyServer,
  parseHealthSample, probeHyperV, redactProxyUrl, redactUrlCredentials, validateBrowserUrl, validateCountryCode,
  validateIanaTimezone, validateIpv4, validateIsolationProfile, validateLocale, type ExecRequest,
  type ExecRunner, type VmHealthSample,
} from '@agent-mesh/node-agent'
import type { VmEnvHealthReport, VmIsolationProfile } from '@agent-mesh/shared'

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function tempRoot() {
  const root = await mkdtemp(join(tmpdir(), 'agent-mesh-vm-isolation-'))
  roots.push(root)
  return root
}

const PROXY = 'http://alice:supersecret@127.0.0.1:7890/'
const CLEAN_PROXY = 'http://127.0.0.1:7890/'
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe'
const TABLE = '  NAME            STATE           VERSION\r\n* amesh-lab      Running         2\r\n  Ubuntu          Stopped         2\r\n'

const baseProfile: VmIsolationProfile = {
  proxyUrl: PROXY,
  timezone: 'America/Los_Angeles',
  locale: 'en_US.UTF-8',
  strictProxy: true,
  expectedExitIp: '8.8.8.8',
  expectedCountry: 'US',
}

const healthySample = (overrides: Partial<VmHealthSample> = {}): VmHealthSample => ({
  exitIp: '8.8.8.8',
  exitIpSources: 2,
  exitIpConflict: false,
  exitCountry: 'US',
  exitCity: 'Los Angeles',
  exitTimezone: 'America/Los_Angeles',
  exitOrg: 'Example Networks',
  latenciesMs: [90, 110, 100, 95],
  probeTotal: 4,
  guestTimezone: 'America/Los_Angeles',
  guestLocale: 'en_US.UTF-8',
  guestIpv6Count: 0,
  dnsBlocked: true,
  resolvNameservers: ['1.1.1.1'],
  proxyUsed: PROXY,
  ...overrides,
})

const healthJson = (proxy: string | undefined, overrides: Record<string, unknown> = {}) => `${JSON.stringify({
  exitIp: '8.8.8.8', exitIpSources: 2, exitIpConflict: false,
  exitCountry: 'US', exitCity: 'Los Angeles', exitTimezone: 'America/Los_Angeles',
  exitOrg: 'Example Networks', latenciesMs: '90,110,100,95', probeTotal: 4,
  guestTimezone: 'America/Los_Angeles', guestLocale: 'en_US.UTF-8', guestIpv6Count: 0,
  dnsBlocked: true, resolvNameservers: '1.1.1.1', proxyUsed: proxy ?? PROXY, ...overrides,
})}\n`

interface Call { file: string; args: string[]; request: ExecRequest }

function recorder(handler: (call: Call) => { stdout: string | Buffer; stderr?: string | Buffer } | Promise<{ stdout: string | Buffer; stderr?: string | Buffer }>) {
  const calls: Call[] = []
  const run: ExecRunner = async (file, args, request) => {
    const call = { file, args, request }
    calls.push(call)
    const result = await handler(call)
    return { stdout: result.stdout, stderr: result.stderr ?? '' }
  }
  return { calls, run }
}

async function managedVm(root: string, extra: Record<string, unknown> = {}, name = 'amesh-lab') {
  const dir = join(root, name)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'meta.json'), JSON.stringify({
    managedBy: 'agent-mesh', name, packs: [], installedPacks: [], createdAt: '2026-01-01T00:00:00.000Z', ...extra,
  }))
  return dir
}

function providerFor(root: string, run: ExecRunner, extra: Record<string, unknown> = {}) {
  return new WslVmProvider({
    root, run, platform: 'win32', systemProxy: async () => undefined,
    lxssBasePath: async name => join(root, name), browserExists: async path => path === CHROME, ...extra,
  })
}

function distroStatus({ file, args }: Call) {
  if (file === 'powershell.exe') return { stdout: JSON.stringify({ caption: 'Windows 11 Pro', vmms: 'Running', hypervisor: true }) }
  if (args[0] === '--version') return { stdout: 'WSL version: 2' }
  if (args[0] === '--list') return { stdout: TABLE }
  return { stdout: '' }
}

function mockBrowserChild(): ChildProcess {
  return Object.assign(new EventEmitter(), {
    pid: 2_000_000_000,
    exitCode: null,
    signalCode: null,
    killed: false,
    kill: vi.fn(() => true),
    unref: vi.fn(),
  }) as unknown as ChildProcess
}

function finishBrowserChild(child: ChildProcess) {
  Object.assign(child, { exitCode: 0 })
  child.emit('exit', 0, null)
  child.emit('close', 0, null)
}

function spawnMockBrowser(): ChildProcess {
  const child = mockBrowserChild()
  queueMicrotask(() => child.emit('spawn'))
  return child
}

describe('strict isolation validators', () => {
  test('accepts IANA timezones, UTC and auto and rejects traversal or control characters', () => {
    expect(validateIanaTimezone(undefined)).toBeUndefined()
    expect(validateIanaTimezone('auto')).toBe('auto')
    expect(validateIanaTimezone('UTC')).toBe('UTC')
    expect(validateIanaTimezone('America/Los_Angeles')).toBe('America/Los_Angeles')
    expect(validateIanaTimezone('America/Argentina/Buenos_Aires')).toBe('America/Argentina/Buenos_Aires')
    for (const invalid of ['../etc/passwd', 'America/../../etc', 'America/Los Angeles', ' Asia/Tokyo ', 'Asia/Tokyo;id', 'Asia/Tokyo\n']) {
      expect(() => validateIanaTimezone(invalid), invalid).toThrow()
    }
    expect(() => validateIanaTimezone(42 as unknown as string)).toThrow(/字符串/u)
  })

  test('normalises locales to UTF-8 and rejects malformed values', () => {
    expect(validateLocale(undefined)).toBeUndefined()
    expect(validateLocale('en_US')).toBe('en_US.UTF-8')
    expect(validateLocale('en_US.UTF-8')).toBe('en_US.UTF-8')
    expect(validateLocale('zh_CN')).toBe('zh_CN.UTF-8')
    for (const invalid of ['en-US', 'en_us', 'en_US.utf8', ' en_US', 'e_US']) {
      expect(() => validateLocale(invalid), invalid).toThrow()
    }
  })

  test('accepts only canonical 0-255 IPv4 addresses', () => {
    expect(validateIpv4(undefined)).toBeUndefined()
    expect(validateIpv4('8.8.8.8')).toBe('8.8.8.8')
    for (const invalid of ['256.0.0.1', '1.2.3', '01.2.3.4', '1.2.3.4 ', '1.2.3.4\n', '::1']) {
      expect(() => validateIpv4(invalid), invalid).toThrow()
    }
  })

  test('trims and uppercases ISO-2 country codes while hard-blocking CN', () => {
    expect(validateCountryCode(undefined)).toBeUndefined()
    expect(validateCountryCode('us')).toBe('US')
    expect(validateCountryCode(' us ')).toBe('US')
    for (const invalid of ['CN', 'cn', 'USA', '1A', 'U']) {
      expect(() => validateCountryCode(invalid), invalid).toThrow()
    }
    expect(() => validateCountryCode('CN')).toThrow(/中国大陆/u)
  })

  test('accepts HTTPS and loopback HTTP browser URLs only', () => {
    expect(validateBrowserUrl(undefined)).toBeUndefined()
    expect(validateBrowserUrl('https://browserleaks.com/ip')).toBe('https://browserleaks.com/ip')
    expect(validateBrowserUrl('http://127.0.0.1:3000/path')).toBe('http://127.0.0.1:3000/path')
    expect(validateBrowserUrl('http://localhost:3000')).toBe('http://localhost:3000/')
    for (const invalid of [
      'file:///C:/secret.txt', 'javascript:alert(1)', 'data:text/html,hello', 'http://example.com/',
      'https://user:pass@example.com/', ' https://example.com/', 'https://example.com/#fragment',
    ]) expect(() => validateBrowserUrl(invalid), invalid).toThrow()
  })

  test('redacts proxy credentials without changing the endpoint', () => {
    expect(redactProxyUrl(undefined)).toBeUndefined()
    expect(redactProxyUrl('not a url')).toBeUndefined()
    const redacted = redactProxyUrl('socks5://alice:supersecret@127.0.0.1:1080')
    expect(redacted).not.toContain('alice')
    expect(redacted).not.toContain('supersecret')
    expect(redacted).toContain('127.0.0.1:1080')
    expect(redactProxyUrl('http://127.0.0.1:8080/')).toBe('http://127.0.0.1:8080/')
  })

  test('validates the whole profile and normalises nested fields', () => {
    const profile = validateIsolationProfile({
      proxyUrl: 'http://alice:supersecret@127.0.0.1:7890', timezone: 'auto', locale: 'en_US',
      strictProxy: true, expectedExitIp: '203.0.113.10', expectedCountry: ' us ',
    })
    expect(profile).toMatchObject({
      timezone: 'auto', locale: 'en_US.UTF-8', strictProxy: true,
      expectedExitIp: '203.0.113.10', expectedCountry: 'US',
    })
    expect(profile.proxyUrl).toContain('alice')
    expect(validateIsolationProfile({})).toEqual({})
    for (const invalid of [null, [], 'profile', { expectedCountry: 'CN' }, { timezone: '../etc/passwd' }, { strictProxy: 'yes' }]) {
      expect(() => validateIsolationProfile(invalid), JSON.stringify(invalid)).toThrow()
    }
  })
})

describe('evaluateVmHealth scoring', () => {
  test('returns a fully green report with all seven checks', () => {
    const report = evaluateVmHealth(healthySample(), baseProfile, 'amesh-lab')
    expect(report.overall).toBe('ready')
    expect(report.checks).toHaveLength(7)
    expect(report.checks.every(check => check.status === 'pass')).toBe(true)
    expect(report.checks.map(check => check.id)).toEqual([
      'proxy_stability', 'exit_ip', 'non_cn', 'timezone', 'locale', 'ipv6', 'dns_leak',
    ])
    expect(report.exitIp).toBe('8.8.8.8')
    expect(report.proxyUsed).toBe('http://127.0.0.1:7890/')
  })

  test('blocks a drifted exit IP and a CN exit country', () => {
    const drift = evaluateVmHealth(healthySample({ exitIp: '8.8.4.4' }), baseProfile, 'amesh-lab')
    expect(drift.overall).toBe('blocked')
    expect(drift.checks.find(check => check.id === 'exit_ip')?.status).toBe('fail')
    expect(drift.checks.find(check => check.id === 'exit_ip')?.detail).toContain('漂移')

    const china = evaluateVmHealth(healthySample({ exitCountry: 'CN' }), baseProfile, 'amesh-lab')
    expect(china.overall).toBe('blocked')
    expect(china.checks.find(check => check.id === 'non_cn')?.status).toBe('fail')
    expect(china.checks.find(check => check.id === 'non_cn')?.detail).toContain('中国大陆')
  })

  test('blocks a country mismatch and unknown country under strict mode', () => {
    const mismatch = evaluateVmHealth(healthySample({ exitCountry: 'JP' }), baseProfile, 'amesh-lab')
    expect(mismatch.checks.find(check => check.id === 'non_cn')?.status).toBe('fail')

    const strict = evaluateVmHealth(healthySample({ exitCountry: undefined }), baseProfile, 'amesh-lab')
    expect(strict.checks.find(check => check.id === 'non_cn')?.status).toBe('fail')
    const lenient = evaluateVmHealth(healthySample({ exitCountry: undefined }), { ...baseProfile, strictProxy: false }, 'amesh-lab')
    expect(lenient.checks.find(check => check.id === 'non_cn')?.status).toBe('warn')
    expect(lenient.overall).toBe('warning')
  })

  test('blocks a Chinese guest timezone and a Chinese locale', () => {
    const timezone = evaluateVmHealth(healthySample({ guestTimezone: 'Asia/Shanghai' }), baseProfile, 'amesh-lab')
    expect(timezone.overall).toBe('blocked')
    expect(timezone.checks.find(check => check.id === 'timezone')?.status).toBe('fail')

    const locale = evaluateVmHealth(healthySample({ guestLocale: 'zh_CN.UTF-8' }), baseProfile, 'amesh-lab')
    expect(locale.overall).toBe('blocked')
    expect(locale.checks.find(check => check.id === 'locale')?.status).toBe('fail')
  })

  test('warns when no target timezone can be compared', () => {
    const report = evaluateVmHealth(healthySample({ exitTimezone: undefined, guestTimezone: undefined }), { ...baseProfile, timezone: undefined }, 'amesh-lab')
    expect(report.checks.find(check => check.id === 'timezone')?.status).toBe('warn')
    expect(report.overall).toBe('warning')
  })

  test('blocks any global IPv6 address and warns when the count is unknown', () => {
    const leaked = evaluateVmHealth(healthySample({ guestIpv6Count: 2 }), baseProfile, 'amesh-lab')
    expect(leaked.overall).toBe('blocked')
    expect(leaked.checks.find(check => check.id === 'ipv6')?.status).toBe('fail')
    const unknown = evaluateVmHealth(healthySample({ guestIpv6Count: undefined }), baseProfile, 'amesh-lab')
    expect(unknown.checks.find(check => check.id === 'ipv6')?.status).toBe('warn')
  })

  test('scores proxy stability as pass, warn and fail', () => {
    const warn = evaluateVmHealth(healthySample({ latenciesMs: [90, 110, 100] }), baseProfile, 'amesh-lab')
    expect(warn.lossPercent).toBe(25)
    expect(warn.checks.find(check => check.id === 'proxy_stability')?.status).toBe('warn')
    expect(warn.overall).toBe('warning')

    const loss = evaluateVmHealth(healthySample({ latenciesMs: [100] }), baseProfile, 'amesh-lab')
    expect(loss.lossPercent).toBe(75)
    expect(loss.checks.find(check => check.id === 'proxy_stability')?.status).toBe('fail')

    const jitter = evaluateVmHealth(healthySample({ latenciesMs: [100, 900, 120, 110] }), baseProfile, 'amesh-lab')
    expect(jitter.latencyJitterMs).toBe(800)
    expect(jitter.checks.find(check => check.id === 'proxy_stability')?.status).toBe('fail')
  })

  test('passes blocked DNS, fails Chinese resolvers and warns otherwise', () => {
    const blocked = evaluateVmHealth(healthySample(), baseProfile, 'amesh-lab')
    expect(blocked.checks.find(check => check.id === 'dns_leak')?.status).toBe('pass')

    const cnDns = evaluateVmHealth(healthySample({ dnsBlocked: false, resolvNameservers: ['223.5.5.5'] }), baseProfile, 'amesh-lab')
    expect(cnDns.checks.find(check => check.id === 'dns_leak')?.status).toBe('fail')

    const unknown = evaluateVmHealth(healthySample({ dnsBlocked: null, resolvNameservers: ['1.1.1.1'] }), baseProfile, 'amesh-lab')
    expect(unknown.checks.find(check => check.id === 'dns_leak')?.status).toBe('warn')
  })

  test('fails the exit-IP check when no valid public IPv4 is reported', () => {
    const report = evaluateVmHealth(healthySample({ exitIp: undefined, exitIpSources: 0 }), baseProfile, 'amesh-lab')
    expect(report.overall).toBe('blocked')
    expect(report.checks.find(check => check.id === 'exit_ip')?.status).toBe('fail')
  })
})

describe('clean browser construction', () => {
  test('falls back to English for every unsafe or malformed locale', () => {
    expect(localeToBrowserLang(undefined)).toEqual({ lang: 'en-US', acceptLang: 'en-US,en;q=0.9' })
    expect(localeToBrowserLang('en_GB.UTF-8')).toEqual({ lang: 'en-GB', acceptLang: 'en-GB,en;q=0.9' })
    expect(localeToBrowserLang('zh_CN.UTF-8')).toEqual({ lang: 'en-US', acceptLang: 'en-US,en;q=0.9' })
    expect(localeToBrowserLang('garbage')).toEqual({ lang: 'en-US', acceptLang: 'en-US,en;q=0.9' })
  })

  test('merges isolation preferences while preserving unrelated profile data', () => {
    const existing = JSON.stringify({
      profile: { info_cache: { default: { name: 'Work' } } },
      cookies: { version: 1 },
      intl: { charset_default: 'UTF-8' },
      translate: { enabled: true, extra: 'keep' },
      webrtc: { custom: 'keep' },
      dns_over_https: { custom: 'keep' },
    })
    const prefs = JSON.parse(buildCleanBrowserPreferences(existing, { lang: 'en-US', acceptLang: 'en-US,en;q=0.9' })) as Record<string, any>
    expect(prefs.profile.info_cache.default.name).toBe('Work')
    expect(prefs.cookies).toEqual({ version: 1 })
    expect(prefs.intl).toMatchObject({ charset_default: 'UTF-8', accept_languages: 'en-US,en;q=0.9', selected_languages: 'en-US' })
    expect(prefs.translate).toEqual({ enabled: false, extra: 'keep' })
    expect(prefs.webrtc).toEqual({
      custom: 'keep', ip_handling_policy: 'disable_non_proxied_udp',
      multiple_routes_enabled: false, nonproxied_udp_enabled: false,
    })
    expect(prefs.dns_over_https).toEqual({ custom: 'keep', mode: 'secure', templates: 'https://cloudflare-dns.com/dns-query' })
  })

  test('recovers from corrupt preferences JSON', () => {
    const prefs = JSON.parse(buildCleanBrowserPreferences('{not json', { lang: 'en-US', acceptLang: 'en-US,en;q=0.9' })) as Record<string, any>
    expect(prefs.intl.selected_languages).toBe('en-US')
    expect(prefs.translate.enabled).toBe(false)
  })

  test('builds a DNS-leak-resistant argument list and appends the URL last', () => {
    const url = 'https://browserleaks.com/ip'
    const args = buildCleanBrowserArgs({ profileDir: 'C:\\profiles\\amesh-lab', proxyUrl: CLEAN_PROXY, lang: 'en-US', acceptLang: 'en-US,en;q=0.9', url })
    expect(args).toEqual(expect.arrayContaining([
      '--user-data-dir=C:\\profiles\\amesh-lab', '--lang=en-US', '--accept-lang=en-US,en;q=0.9',
      '--proxy-server=http://127.0.0.1:7890', '--proxy-bypass-list=<-loopback>',
      '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1',
      '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
      '--disable-features=Translate,MediaRouter', '--no-first-run', '--no-default-browser-check',
    ]))
    expect(args.at(-1)).toBe(url)
    expect(() => buildCleanBrowserArgs({ profileDir: 'x', proxyUrl: 'not-a-url', lang: 'en-US', acceptLang: 'en-US', url })).toThrow()
    expect(() => buildCleanBrowserArgs({ profileDir: 'x', proxyUrl: 'socks5://alice:supersecret@127.0.0.1:1080', lang: 'en-US', acceptLang: 'en-US', url })).toThrow(/不支持带账号密码/u)
    for (const bad of ['http://127.0.0.1:7890;DIRECT', 'http://127.0.0.1:7890,1.1.1.1', 'http://127.0.0.1:7890?a=1', 'http://127.0.0.1:7890/path']) {
      expect(() => buildCleanBrowserArgs({ profileDir: 'x', proxyUrl: bad, lang: 'en-US', acceptLang: 'en-US', url })).toThrow()
    }
  })

  test('only discovers browsers from the fixed whitelist order', async () => {
    const checked: string[] = []
    const found = await discoverWindowsBrowser(path => { checked.push(path); return path.endsWith('msedge.exe') })
    expect(found).toBe('C:/Program Files/Microsoft/Edge/Application/msedge.exe')
    expect(checked[0]).toBe('C:/Program Files/Google/Chrome/Application/chrome.exe')
    expect(checked.every(path => path.startsWith('C:/Program Files'))).toBe(true)
    expect(await discoverWindowsBrowser(() => false)).toBeUndefined()
  })

  test('probes Hyper-V read-only and degrades safely on failure', async () => {
    const ok = await probeHyperV(async () => ({ stdout: JSON.stringify({ caption: 'Windows 11 Pro', vmms: 'Running', hypervisor: true }) }), { AMESH_HYPERV_PLATFORM: 'win32' })
    expect(ok).toMatchObject({ supported: true, vmmsRunning: true, hypervisorPresent: true, osCaption: 'Windows 11 Pro' })
    const failed = await probeHyperV(async () => { throw new Error('denied') }, { AMESH_HYPERV_PLATFORM: 'win32' })
    expect(failed.supported).toBe(false)
    expect(failed.detail).toContain('未能')
  })
})

describe('WslVmProvider healthCheck', () => {
  test('refuses a distro whose registered BasePath is outside the managed directory', async () => {
    const root = await tempRoot()
    await managedVm(root)
    const { calls, run } = recorder(() => ({ stdout: '' }))
    const result = await providerFor(root, run, { lxssBasePath: async () => 'D:\\Other\\amesh-lab' }).healthCheck('amesh-lab', () => undefined)
    expect(result.ok).toBe(false)
    expect(result.detail).toContain('BasePath')
    expect(calls).toHaveLength(0)
  })

  test('runs the guest probe through the proxy, persists health and redacts credentials', async () => {
    const root = await tempRoot()
    const dir = await managedVm(root, { isolation: { ...baseProfile, proxyUrl: CLEAN_PROXY } })
    const { calls, run } = recorder(call => {
      if (call.file === 'powershell.exe') return { stdout: JSON.stringify({ caption: 'Windows 11 Pro', vmms: 'Running', hypervisor: true }) }
      if (call.args[0] === '--version') return { stdout: 'WSL version: 2' }
      if (call.args[0] === '--list') return { stdout: TABLE }
      if (call.request.input === HEALTH_CHECK_SCRIPT) {
        call.request.onStdout?.(CLEAN_PROXY)
        return { stdout: healthJson(call.request.env?.AMESH_PROXY_URL) }
      }
      return { stdout: '' }
    })
    const emitted: string[] = []
    const result = await providerFor(root, run).healthCheck('amesh-lab', message => emitted.push(message))
    expect(result.ok).toBe(true)
    expect(result.health?.overall).toBe('ready')
    expect(result.health?.proxyUsed).not.toContain('supersecret')
    expect(result.vm?.isolation?.proxyUrl).not.toContain('supersecret')
    expect(result.env?.vms.find(vm => vm.name === 'amesh-lab')?.lastHealth?.overall).toBe('ready')
    expect(JSON.stringify(result)).not.toContain('supersecret')
    expect(emitted.join('\n')).not.toContain('supersecret')
    expect(calls.find(call => call.request.input === HEALTH_CHECK_SCRIPT)?.request.env?.AMESH_PROXY_URL).toBe(CLEAN_PROXY)
    const saved = JSON.parse(await readFile(join(dir, 'meta.json'), 'utf8')) as { lastHealth?: VmEnvHealthReport }
    expect(saved.lastHealth?.overall).toBe('ready')
  })

  test('fails closed instead of rejecting when no proxy can be resolved', async () => {
    const root = await tempRoot()
    await managedVm(root)
    const { calls, run } = recorder(call => {
      if (call.file === 'powershell.exe') return { stdout: JSON.stringify({ caption: 'Windows 11 Pro', vmms: 'Stopped', hypervisor: false }) }
      if (call.args[0] === '--version') return { stdout: 'WSL version: 2' }
      if (call.args[0] === '--list') return { stdout: TABLE }
      return { stdout: '' }
    })
    const result = await providerFor(root, run).healthCheck('amesh-lab', () => undefined)
    expect(result.ok).toBe(false)
    expect(result.detail).toContain('代理')
    expect(calls.some(call => call.request.input === HEALTH_CHECK_SCRIPT)).toBe(false)
  })
})

describe('WslVmProvider healthCheck persistence regressions', () => {
  test.each(['unavailable proxy', 'guest probe error'] as const)('replaces a stale ready report with blocked after %s', async failure => {
    const root = await tempRoot()
    const isolation = failure === 'unavailable proxy' ? { strictProxy: true } : { ...baseProfile, proxyUrl: CLEAN_PROXY }
    const lastHealth = {
      ...evaluateVmHealth(healthySample({ proxyUsed: CLEAN_PROXY }), baseProfile, 'amesh-lab'),
      checkedAt: '2026-01-01T00:00:00.000Z',
    }
    expect(lastHealth.overall).toBe('ready')
    const dir = await managedVm(root, { isolation, lastHealth })
    const { calls, run } = recorder(call => {
      if (call.request.input === HEALTH_CHECK_SCRIPT) throw new Error('mock guest probe failure')
      return distroStatus(call)
    })

    const result = await providerFor(root, run).healthCheck('amesh-lab', () => undefined)

    expect(result.ok).toBe(false)
    expect(calls.filter(call => call.request.input === HEALTH_CHECK_SCRIPT)).toHaveLength(failure === 'guest probe error' ? 1 : 0)
    const saved = JSON.parse(await readFile(join(dir, 'meta.json'), 'utf8')) as { lastHealth?: VmEnvHealthReport }
    expect(saved.lastHealth?.overall).toBe('blocked')
  })
})

describe('WslVmProvider applyIsolation', () => {
  test('rejects an unsafe profile before touching the filesystem', async () => {
    const root = await tempRoot()
    await managedVm(root)
    const { calls, run } = recorder(() => ({ stdout: '' }))
    const result = await providerFor(root, run).applyIsolation('amesh-lab', { expectedCountry: 'CN' }, () => undefined)
    expect(result.ok).toBe(false)
    expect(result.detail).toContain('中国大陆')
    expect(calls).toHaveLength(0)
  })

  test('writes timezone/locale files atomically, keeps credentials at rest and re-checks health', async () => {
    const root = await tempRoot()
    const dir = await managedVm(root, { isolation: { ...baseProfile, timezone: 'UTC' } })
    const { calls, run } = recorder(call => {
      if (call.file === 'powershell.exe') return { stdout: JSON.stringify({ caption: 'Windows 11 Pro', vmms: 'Running', hypervisor: true }) }
      if (call.args[0] === '--version') return { stdout: 'WSL version: 2' }
      if (call.args[0] === '--list') return { stdout: TABLE }
      if (call.request.input === HEALTH_CHECK_SCRIPT) return { stdout: healthJson(call.request.env?.AMESH_PROXY_URL) }
      call.request.onStdout?.(`applying with ${call.request.env?.AMESH_PROXY_URL}`)
      return { stdout: '' }
    })
    const emitted: string[] = []
    const result = await providerFor(root, run).applyIsolation('amesh-lab', {
      timezone: 'America/Los_Angeles', locale: 'en_US', strictProxy: true,
    }, message => emitted.push(message))
    expect(result.ok).toBe(true)
    expect(result.health?.overall).toBe('ready')
    expect(JSON.stringify(result)).not.toContain('supersecret')
    expect(emitted.join('\n')).not.toContain('supersecret')

    const script = calls.find(call => call.request.input?.includes('mktemp -u /etc/.amesh-lt.XXXXXX'))?.request
    expect(script?.input).toContain('[ ! -L /etc ]')
    expect(script?.input).toMatch(/mktemp -u \/etc\/\.amesh-lt\.XXXXXX[\s\S]*ln -s "\/usr\/share\/zoneinfo\/\$target_tz" "\$localtime_tmp"[\s\S]*mv -fT "\$localtime_tmp" \/etc\/localtime/u)
    expect(script?.input).not.toContain('ln -sfn')
    expect(script?.input).not.toMatch(/(?:mktemp -u |ln -s |mv -fT )[^\r\n]*&&/u)
    expect(script?.input).toContain('chmod 644')
    expect(script?.input).toContain('target_tz=\'America/Los_Angeles\'')
    expect(script?.input).toContain('locale=\'en_US.UTF-8\'')
    expect(script?.env?.AMESH_PROXY_URL).toBe(PROXY)

    const saved = JSON.parse(await readFile(join(dir, 'meta.json'), 'utf8')) as { isolation?: VmIsolationProfile }
    expect(saved.isolation).toMatchObject({ timezone: 'America/Los_Angeles', locale: 'en_US.UTF-8', strictProxy: true })
    expect(saved.isolation?.proxyUrl).toBe(PROXY)
    expect(result.vm?.isolation?.proxyUrl).not.toContain('supersecret')
  })

  test('stops before writing when strict mode cannot resolve a proxy', async () => {
    const root = await tempRoot()
    await managedVm(root)
    const { calls, run } = recorder(call => {
      if (call.file === 'powershell.exe') return { stdout: JSON.stringify({ caption: 'Windows 11 Pro', vmms: 'Stopped', hypervisor: false }) }
      if (call.args[0] === '--version') return { stdout: 'WSL version: 2' }
      if (call.args[0] === '--list') return { stdout: TABLE }
      return { stdout: '' }
    })
    const result = await providerFor(root, run).applyIsolation('amesh-lab', { timezone: 'UTC', strictProxy: true }, () => undefined)
    expect(result.ok).toBe(false)
    expect(result.detail).toContain('严格')
    expect(calls.some(call => call.request.input?.includes('/etc/.amesh-lt.'))).toBe(false)
  })

  test('persists explicit clears without reusing the previous proxy or exit expectations', async () => {
    const root = await tempRoot()
    const dir = await managedVm(root, { isolation: baseProfile })
    const { calls, run } = recorder(call => {
      if (call.request.input === HEALTH_CHECK_SCRIPT) return { stdout: healthJson(call.request.env?.AMESH_PROXY_URL) }
      return distroStatus(call)
    })

    await providerFor(root, run).applyIsolation('amesh-lab', {
      proxyUrl: '', expectedExitIp: '', expectedCountry: '', strictProxy: false,
    }, () => undefined)

    const saved = JSON.parse(await readFile(join(dir, 'meta.json'), 'utf8')) as { isolation?: VmIsolationProfile }
    expect(saved.isolation).toMatchObject({ timezone: baseProfile.timezone, locale: baseProfile.locale, strictProxy: false })
    expect(saved.isolation?.proxyUrl ?? '').toBe('')
    expect(saved.isolation?.expectedExitIp ?? '').toBe('')
    expect(saved.isolation?.expectedCountry ?? '').toBe('')
    expect(calls.some(call => call.request.env?.AMESH_PROXY_URL === PROXY)).toBe(false)
    expect(calls.some(call => call.request.input === HEALTH_CHECK_SCRIPT)).toBe(false)
  })

  test('aligns the auto timezone with the measured exit timezone', async () => {
    const root = await tempRoot()
    await managedVm(root, { isolation: { ...baseProfile, proxyUrl: CLEAN_PROXY } })
    const { calls, run } = recorder(call => {
      if (call.file === 'powershell.exe') return { stdout: JSON.stringify({ caption: 'Windows 11 Pro', vmms: 'Running', hypervisor: true }) }
      if (call.args[0] === '--version') return { stdout: 'WSL version: 2' }
      if (call.args[0] === '--list') return { stdout: TABLE }
      if (call.request.input === HEALTH_CHECK_SCRIPT) return { stdout: healthJson(call.request.env?.AMESH_PROXY_URL) }
      return { stdout: '' }
    })
    const result = await providerFor(root, run).applyIsolation('amesh-lab', { timezone: 'auto', strictProxy: true }, () => undefined)
    expect(result.ok).toBe(true)
    const script = calls.find(call => call.request.input?.includes('mktemp -u /etc/.amesh-lt.XXXXXX'))?.request.input
    expect(script).toContain('target_tz=\'America/Los_Angeles\'')
    expect(script).toContain('ln -s "/usr/share/zoneinfo/$target_tz" "$localtime_tmp"')
    expect(script).toContain('mv -fT "$localtime_tmp" /etc/localtime')
  })
})

describe('WslVmProvider launchBrowser', () => {
  test('rejects invalid URLs, unsafe names and ownership mismatches', async () => {
    const root = await tempRoot()
    await managedVm(root, { isolation: { ...baseProfile, proxyUrl: CLEAN_PROXY } })
    const { calls, run } = recorder(() => ({ stdout: '' }))
    const provider = providerFor(root, run)
    expect((await provider.launchBrowser('amesh-lab', 'javascript:alert(1)', () => undefined)).ok).toBe(false)
    expect((await provider.launchBrowser('Ubuntu', 'https://browserleaks.com/ip', () => undefined)).ok).toBe(false)
    const denied = await providerFor(root, run, { lxssBasePath: async () => 'D:\\Other\\amesh-lab' })
      .launchBrowser('amesh-lab', 'https://browserleaks.com/ip', () => undefined)
    expect(denied.ok).toBe(false)
    expect(denied.detail).toContain('BasePath')
    expect(calls).toHaveLength(0)
  })

  test('confirms spawn with the isolated configuration and refuses a second launch while active', async () => {
    const root = await tempRoot()
    await managedVm(root, { isolation: { ...baseProfile, proxyUrl: CLEAN_PROXY } })
    const { calls, run } = recorder(distroStatus)
    const child = mockBrowserChild()
    const spawnBrowser = vi.fn((_file: string, _args: string[], _options: { env?: NodeJS.ProcessEnv }) => {
      queueMicrotask(() => child.emit('spawn'))
      return child
    })
    const provider = providerFor(root, run, { spawnBrowser })
    const url = 'https://browserleaks.com/ip'
    try {
      const result = await provider.launchBrowser('amesh-lab', url, () => undefined)
      expect(result.ok).toBe(true)
      expect(result.browser?.browser).toBe(CHROME)
      expect(result.browser?.timezone).toBe('America/Los_Angeles')
      expect(result.browser?.locale).toBe('en_US.UTF-8')
      expect(result.browser?.proxyRedacted).not.toContain('supersecret')
      expect(JSON.stringify(result)).not.toContain('supersecret')
      expect(result.env?.vms.find(vm => vm.name === 'amesh-lab')?.browserProfileReady).toBe(true)
      expect(spawnBrowser).toHaveBeenCalledTimes(1)
      const spawn = spawnBrowser.mock.calls[0]
      expect(spawn?.[0]).toBe(CHROME)
      expect(spawn?.[2].env).toMatchObject({ TZ: 'America/Los_Angeles', LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8' })
      expect(spawn?.[1]).toContain('--lang=en-US')
      expect(spawn?.[1]).toContain('--proxy-server=http://127.0.0.1:7890')
      expect(spawn?.[1]).toContain('--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1')
      expect(spawn?.[1].at(-1)).toBe(url)
      const prefs = JSON.parse(await readFile(join(root, 'amesh-lab', 'browser-profile', 'Default', 'Preferences'), 'utf8')) as Record<string, any>
      expect(prefs.intl.selected_languages).toBe('en-US')
      expect(prefs.webrtc.ip_handling_policy).toBe('disable_non_proxied_udp')
      expect(calls.some(call => call.args[0] === '--list')).toBe(true)

      const duplicate = await provider.launchBrowser('amesh-lab', url, () => undefined)
      expect(duplicate.ok).toBe(false)
      expect(spawnBrowser).toHaveBeenCalledTimes(1)
    } finally {
      finishBrowserChild(child)
    }
  })

  test('refuses a symlinked browser-profile directory', async () => {
    const root = await tempRoot()
    const dir = await managedVm(root, { isolation: { ...baseProfile, proxyUrl: CLEAN_PROXY } })
    const outside = await mkdtemp(join(tmpdir(), 'agent-mesh-browser-outside-'))
    roots.push(outside)
    await symlink(outside, join(dir, 'browser-profile'), process.platform === 'win32' ? 'junction' : 'dir')
    const { calls, run } = recorder(call => {
      if (call.file === 'powershell.exe') return { stdout: JSON.stringify({ caption: 'Windows 11 Pro', vmms: 'Running', hypervisor: true }) }
      if (call.args[0] === '--version') return { stdout: 'WSL version: 2' }
      if (call.args[0] === '--list') return { stdout: TABLE }
      return { stdout: '' }
    })
    let spawned = false
    const spawnBrowser = (() => { spawned = true; return { unref: () => undefined } as unknown as ChildProcess }) as never
    const result = await providerFor(root, run, { spawnBrowser }).launchBrowser('amesh-lab', 'https://browserleaks.com/ip', () => undefined)
    expect(result.ok).toBe(false)
    expect(result.detail).toContain('符号链接')
    expect(spawned).toBe(false)
  })

  test('fails closed without spawning when no proxy is configured', async () => {
    const root = await tempRoot()
    await managedVm(root)
    const { run } = recorder(call => {
      if (call.file === 'powershell.exe') return { stdout: JSON.stringify({ caption: 'Windows 11 Pro', vmms: 'Stopped', hypervisor: false }) }
      if (call.args[0] === '--version') return { stdout: 'WSL version: 2' }
      if (call.args[0] === '--list') return { stdout: TABLE }
      return { stdout: '' }
    })
    let spawned = false
    const spawnBrowser = (() => { spawned = true; return { unref: () => undefined } as unknown as ChildProcess }) as never
    const result = await providerFor(root, run, { spawnBrowser }).launchBrowser('amesh-lab', undefined, () => undefined)
    expect(result.ok).toBe(false)
    expect(result.detail).toContain('代理')
    expect(spawned).toBe(false)
  })

  test('returns ok false for an asynchronous spawn error', async () => {
    const root = await tempRoot()
    await managedVm(root, { isolation: { ...baseProfile, proxyUrl: CLEAN_PROXY } })
    const { run } = recorder(distroStatus)
    const child = mockBrowserChild()
    const spawnBrowser = vi.fn(() => {
      queueMicrotask(() => child.emit('error', new Error('mock browser spawn error')))
      return child
    })
    try {
      const result = await providerFor(root, run, { spawnBrowser }).launchBrowser('amesh-lab', undefined, () => undefined)
      expect(result.ok).toBe(false)
      expect(spawnBrowser).toHaveBeenCalledTimes(1)
    } finally {
      finishBrowserChild(child)
    }
  })

  test('returns ok false when the child never emits spawn', async () => {
    const root = await tempRoot()
    await managedVm(root, { isolation: { ...baseProfile, proxyUrl: CLEAN_PROXY } })
    const { run } = recorder(distroStatus)
    const child = mockBrowserChild()
    let notifySpawnInvoked: () => void = () => undefined
    const spawnInvoked = new Promise<void>(resolve => { notifySpawnInvoked = resolve })
    const spawnBrowser = vi.fn(() => {
      notifySpawnInvoked()
      return child
    })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const launch = providerFor(root, run, { spawnBrowser }).launchBrowser('amesh-lab', undefined, () => undefined)
      await Promise.race([
        spawnInvoked,
        launch.then(result => { throw new Error(`Launch finished before spawn was invoked: ${result.detail}`) }),
      ])
      await vi.runAllTimersAsync()
      expect((await launch).ok).toBe(false)
      expect(spawnBrowser).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
      finishBrowserChild(child)
    }
  })
})

describe('new isolation leakage regressions', () => {
  test('isPublicIpv4 rejects every private/reserved range while accepting public examples', () => {
    for (const privateIp of [
      '0.1.2.3', '10.0.0.1', '100.64.0.1', '100.127.255.254', '127.1.1.1', '169.254.1.1',
      '172.16.0.1', '172.31.255.254', '192.0.0.1', '192.0.2.1', '192.168.1.1',
      '198.18.0.1', '198.19.255.254', '198.51.100.1', '203.0.113.1', '224.0.0.1', '240.0.0.1',
    ]) expect(isPublicIpv4(privateIp), privateIp).toBe(false)
    for (const publicIp of ['1.1.1.1', '8.8.8.8', '104.16.0.1', '203.0.114.1', '198.51.101.1']) {
      expect(isPublicIpv4(publicIp), publicIp).toBe(true)
    }
  })

  test('evaluateVmHealth hard-fails a private exit IP instead of granting ready', () => {
    const report = evaluateVmHealth(healthySample({ exitIp: '10.0.0.7' }), baseProfile, 'amesh-lab')
    expect(report.overall).toBe('blocked')
    expect(report.checks.find(check => check.id === 'exit_ip')?.status).toBe('fail')
    expect(report.checks.find(check => check.id === 'exit_ip')?.detail).toContain('非公网保留 IPv4')
    expect(report.exitIp).toBeUndefined()
  })

  test('evaluateVmHealth never lets a manually selected timezone overwrite the measured exitTimezone', () => {
    const report = evaluateVmHealth(healthySample({ exitTimezone: 'America/Chicago', guestTimezone: 'America/Chicago' }), {
      ...baseProfile,
      timezone: 'Asia/Tokyo',
    }, 'amesh-lab')
    expect(report.exitTimezone).toBe('America/Chicago')
    expect(report.checks.find(check => check.id === 'timezone')?.detail).toContain('Asia/Tokyo')
    expect(report.overall).toBe('blocked')
  })

  test('evaluateVmHealth keeps dns_leak as warn when no real DNS decision is available', () => {
    const report = evaluateVmHealth(healthySample({ dnsBlocked: null }), baseProfile, 'amesh-lab')
    expect(report.checks.find(check => check.id === 'dns_leak')?.status).toBe('warn')
  })

  test('HEALTH_CHECK_SCRIPT never emits the raw proxy URL and always requires it', () => {
    expect(HEALTH_CHECK_SCRIPT).toContain('missing AMESH_PROXY_URL')
    expect(HEALTH_CHECK_SCRIPT).toContain('unset NO_PROXY no_proxy HTTP_PROXY HTTPS_PROXY ALL_PROXY http_proxy https_proxy all_proxy')
    expect(HEALTH_CHECK_SCRIPT).toContain('curl -q')
    expect(HEALTH_CHECK_SCRIPT).toContain('--noproxy ')
    expect(HEALTH_CHECK_SCRIPT).not.toContain('"proxyUsed":"$AMESH_PROXY_URL"')
    expect(HEALTH_CHECK_SCRIPT).not.toContain('%s","$AMESH_PROXY_URL"')
    expect(HEALTH_CHECK_SCRIPT).not.toContain('exec 3<>/dev/udp/1.1.1.1/53')
  })

  test('preserves shell command and arithmetic substitutions', () => {
    expect(HEALTH_CHECK_SCRIPT).toContain('exit_ip_result="$(')
    expect(HEALTH_CHECK_SCRIPT).toContain('value=$((end - start))')
    expect(HEALTH_CHECK_SCRIPT).not.toContain('\\$(')
    expect(HEALTH_CHECK_SCRIPT).not.toContain('\\$((')
  })

  test.each([
    { scenario: 'two agreeing sources', exitIp: '8.8.8.8', exitIpSources: 2, exitIpConflict: false, status: 'pass', overall: 'ready' },
    { scenario: 'a single source', exitIp: '8.8.8.8', exitIpSources: 1, exitIpConflict: false, status: 'warn', overall: 'warning' },
    { scenario: 'conflicting sources', exitIp: '', exitIpSources: 3, exitIpConflict: true, status: 'fail', overall: 'blocked' },
  ] as const)('scores exit-IP evidence from $scenario', ({ exitIp, exitIpSources, exitIpConflict, status, overall }) => {
    const sample = parseHealthSample(healthJson(CLEAN_PROXY, { exitIp, exitIpSources, exitIpConflict }))
    expect(sample).toMatchObject({ exitIp, exitIpSources, exitIpConflict })
    const report = evaluateVmHealth(sample, baseProfile, 'amesh-lab')
    const exitCheck = report.checks.find(check => check.id === 'exit_ip')
    expect(exitCheck?.status).toBe(status)
    expect(report.overall).toBe(overall)
    if (exitIpConflict) expect(exitCheck?.detail).toMatch(/冲突|不一致|不同/u)
  })

  test('parseHealthSample marks a missing JSON result and never fabricates proxyUsed', () => {
    expect(() => parseHealthSample('', () => undefined)).toThrow(/JSON/u)
    const sample = parseHealthSample('{"exitIp":"8.8.8.8","dnsBlocked":null}')
    expect(sample.proxyUsed).toBeUndefined()
  })

  test('redactUrlCredentials strips embedded credentials and keeps clean values', () => {
    expect(redactUrlCredentials('http://alice:supersecret@host:80/path')).not.toContain('alice')
    expect(redactUrlCredentials('http://alice:supersecret@host:80/path')).toBe('http://host:80/path')
    expect(redactUrlCredentials('socks5://u:p@[::1]:1080')).not.toContain('u:p')
    expect(redactUrlCredentials('https://example.com/')).toBe('https://example.com/')
  })
})

describe('Chromium proxy arg normalisation', () => {
  const url = 'https://browserleaks.com/ip'
  test('rejects credentialed and rule-injected proxy URLs', () => {
    for (const injected of [
      'http://alice:supersecret@127.0.0.1:7890', 'http://127.0.0.1:7890;DIRECT',
      'http=1.2.3.4:80;https=5.6.7.8:80', 'http://127.0.0.1:7890,http://1.2.3.4:80',
      'socks5://127.0.0.1:1080/path', 'https://127.0.0.1:7890?q=1', 'https://127.0.0.1:7890#x',
      'https://127.0.0.1:7890?', 'https://127.0.0.1:7890#', 'https://127.0.0.1:7890/.', 'http://a..b:7890',
      'https://127.0.0.1:7890=abc', 'https://127.0.0.1:7890 ',
    ]) {
      expect(() => normalizeChromiumProxyServer(injected), injected).toThrow()
      expect(() => buildCleanBrowserArgs({ profileDir: 'x', proxyUrl: injected, lang: 'en-US', acceptLang: 'en-US', url }), injected).toThrow()
    }
  })

  test('emits pure scheme://host:port only', () => {
    expect(normalizeChromiumProxyServer('http://127.0.0.1:7890')).toEqual({ proxyServer: 'http://127.0.0.1:7890', proxyHost: '127.0.0.1' })
    const args = buildCleanBrowserArgs({ profileDir: 'C:\\profiles\\lab', proxyUrl: 'socks5://127.0.0.1:1080', lang: 'en-US', acceptLang: 'en-US', url })
    expect(args.filter(arg => arg.startsWith('--proxy-server='))).toEqual(['--proxy-server=socks5://127.0.0.1:1080'])
  })
})

describe('WslVmProvider launchBrowser hardening regressions', () => {
  test('rejects a CN lastHealth before discovering or spawning any browser', async () => {
    const root = await tempRoot()
    await managedVm(root, { isolation: { ...baseProfile, proxyUrl: CLEAN_PROXY }, lastHealth: { ...healthySample({ proxyUsed: CLEAN_PROXY }), exitCountry: 'CN', overall: 'ready' } })
    const { calls, run } = recorder(call => {
      if (call.file === 'powershell.exe') return { stdout: JSON.stringify({ caption: 'Windows 11 Pro', vmms: 'Running', hypervisor: true }) }
      if (call.args[0] === '--version') return { stdout: 'WSL version: 2' }
      if (call.args[0] === '--list') return { stdout: TABLE }
      return { stdout: '' }
    })
    let spawned = false
    const spawnBrowser = (() => { spawned = true; return { unref: () => undefined } as unknown as ChildProcess }) as never
    const result = await providerFor(root, run, { spawnBrowser, browserExists: async () => true }).launchBrowser('amesh-lab', undefined, () => undefined)
    expect(result.ok).toBe(false)
    expect(result.detail).toContain('中国大陆')
    expect(spawned).toBe(false)
  })

  test('rejects a blocked lastHealth under strictProxy before spawning', async () => {
    const root = await tempRoot()
    await managedVm(root, { isolation: { ...baseProfile, proxyUrl: CLEAN_PROXY }, lastHealth: { ...healthySample({ proxyUsed: CLEAN_PROXY }), overall: 'blocked' } })
    const { calls, run } = recorder(call => {
      if (call.file === 'powershell.exe') return { stdout: JSON.stringify({ caption: 'Windows 11 Pro', vmms: 'Running', hypervisor: true }) }
      if (call.args[0] === '--version') return { stdout: 'WSL version: 2' }
      if (call.args[0] === '--list') return { stdout: TABLE }
      return { stdout: '' }
    })
    let spawned = false
    const spawnBrowser = (() => { spawned = true; return { unref: () => undefined } as unknown as ChildProcess }) as never
    const result = await providerFor(root, run, { spawnBrowser, browserExists: async () => true }).launchBrowser('amesh-lab', undefined, () => undefined)
    expect(result.ok).toBe(false)
    expect(result.detail).toContain('阻断')
    expect(spawned).toBe(false)
  })

  test('rejects a symlinked Default directory before writing Preferences', async () => {
    const root = await tempRoot()
    const dir = await managedVm(root, { isolation: { ...baseProfile, proxyUrl: 'http://127.0.0.1:7890' } })
    const outside = await mkdtemp(join(tmpdir(), 'agent-mesh-default-outside-'))
    roots.push(outside)
    await mkdir(join(dir, 'browser-profile'))
    await symlink(outside, join(dir, 'browser-profile', 'Default'), process.platform === 'win32' ? 'junction' : 'dir')
    const { run } = recorder(distroStatus)
    const spawnBrowser = vi.fn(spawnMockBrowser)
    const result = await providerFor(root, run, { spawnBrowser }).launchBrowser('amesh-lab', undefined, () => undefined)
    expect(result.ok).toBe(false)
    expect(result.detail).toMatch(/符号链接|受管目录/u)
    expect(spawnBrowser).not.toHaveBeenCalled()
    await expect(lstat(join(outside, 'Preferences'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  test('rejects a symlinked Preferences file and preserves the outside target', async context => {
    const root = await tempRoot()
    const dir = await managedVm(root, { isolation: { ...baseProfile, proxyUrl: 'http://127.0.0.1:7890' } })
    const outside = await mkdtemp(join(tmpdir(), 'agent-mesh-prefs-outside-'))
    roots.push(outside)
    await mkdir(join(dir, 'browser-profile', 'Default'), { recursive: true })
    const outsidePrefs = join(outside, 'Preferences')
    const sentinel = JSON.stringify({ sentinel: true })
    await writeFile(outsidePrefs, sentinel, 'utf8')
    const prefsPath = join(dir, 'browser-profile', 'Default', 'Preferences')
    try {
      await symlink(outsidePrefs, prefsPath, 'file')
    } catch (error) {
      if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM') {
        context.skip()
        return
      }
      throw error
    }
    expect((await lstat(prefsPath)).isSymbolicLink()).toBe(true)
    const { run } = recorder(distroStatus)
    const spawnBrowser = vi.fn(spawnMockBrowser)
    const result = await providerFor(root, run, { spawnBrowser }).launchBrowser('amesh-lab', undefined, () => undefined)
    expect(result.ok).toBe(false)
    expect(result.detail).toMatch(/符号链接|受管目录/u)
    expect(spawnBrowser).not.toHaveBeenCalled()
    expect(await readFile(outsidePrefs, 'utf8')).toBe(sentinel)
  })
})

describe('WslVmProvider needsCleanInit and strict start hardening', () => {
  test.each([
    { state: 'needsCleanInit', metadata: { needsCleanInit: true } },
    { state: 'unclean identity', metadata: { identityCleaned: false } },
    { state: 'both cleanup flags', metadata: { needsCleanInit: true, identityCleaned: false } },
  ])('blocks isolation, health and browser operations before cleanup for $state', async ({ metadata }) => {
    const root = await tempRoot()
    await managedVm(root, { ...metadata, isolation: { ...baseProfile, proxyUrl: CLEAN_PROXY } })
    const { calls, run } = recorder(distroStatus)
    const spawnBrowser = vi.fn(spawnMockBrowser)
    const provider = providerFor(root, run, { spawnBrowser })
    const isWsl = ({ file }: Call) => /(?:^|[\\/])wsl(?:\.exe)?$/iu.test(file)
    const emit = () => undefined

    const applied = await provider.applyIsolation('amesh-lab', { timezone: 'UTC' }, emit)
    expect(applied.ok).toBe(false)
    expect(calls.filter(isWsl)).toHaveLength(0)

    const health = await provider.healthCheck('amesh-lab', emit)
    const browser = await provider.launchBrowser('amesh-lab', undefined, emit)
    expect(health.ok).toBe(false)
    expect(browser.ok).toBe(false)
    expect(spawnBrowser).not.toHaveBeenCalled()
    const guestCalls = calls.filter(call => isWsl(call) && !['--list', '--version', '--status'].includes(call.args[0] ?? ''))
    expect(guestCalls).toHaveLength(0)
  })
})
