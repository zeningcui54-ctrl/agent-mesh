import { describe, expect, test, vi } from 'vitest'

const registry = vi.hoisted(() => ({ calls: 0, output: '' }))

vi.mock('node:child_process', () => ({
  execFile: (_file: string, _args: string[], _options: unknown, callback: (error: Error | null, stdout: string) => void) => {
    registry.calls += 1
    const output = registry.output
    queueMicrotask(() => callback(output ? null : new Error('reg.exe unavailable'), output))
    return undefined
  },
}))

import { DEFAULT_NO_PROXY, applyProxyEnv, parseWindowsProxy, readWindowsSystemProxy, withWindowsProxyEnv } from '../packages/node-agent/src/windows-proxy.js'

const regOutput = (values: { enable?: string | null; server?: string; override?: string } = {}) => [
  '',
  'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
  ...(values.enable === null ? [] : [`    ProxyEnable    REG_DWORD    ${values.enable ?? '0x1'}`]),
  ...(values.server === undefined ? [] : [`    ProxyServer    REG_SZ    ${values.server}`]),
  ...(values.override === undefined ? [] : [`    ProxyOverride    REG_SZ    ${values.override}`]),
  '',
].join('\r\n')

const proxy = (server: string, override?: string) => parseWindowsProxy(regOutput({ server, override }))!

describe('parseWindowsProxy', () => {
  test('parses a single proxy address and always bypasses the local network', () => {
    const parsed = parseWindowsProxy(regOutput({ server: '127.0.0.1:7890' }))
    expect(parsed).toMatchObject({
      httpProxy: 'http://127.0.0.1:7890',
      httpsProxy: 'http://127.0.0.1:7890',
      allProxy: 'http://127.0.0.1:7890',
    })
    expect(parsed?.noProxy).toEqual(expect.arrayContaining(DEFAULT_NO_PROXY))
  })

  test('keeps an explicit scheme in the single address form', () => {
    expect(parseWindowsProxy(regOutput({ server: 'http://127.0.0.1:7890' }))).toMatchObject({
      httpProxy: 'http://127.0.0.1:7890',
      httpsProxy: 'http://127.0.0.1:7890',
      allProxy: 'http://127.0.0.1:7890',
    })
  })

  test('returns undefined when the system proxy is disabled or incomplete', () => {
    expect(parseWindowsProxy(regOutput({ enable: '0x0', server: '127.0.0.1:7890' }))).toBeUndefined()
    expect(parseWindowsProxy(regOutput({ enable: '0', server: '127.0.0.1:7890' }))).toBeUndefined()
    expect(parseWindowsProxy(regOutput({ enable: null, server: '127.0.0.1:7890' }))).toBeUndefined()
    expect(parseWindowsProxy(regOutput({ enable: '0x1' }))).toBeUndefined()
    expect(parseWindowsProxy(regOutput({ enable: '0x1', server: 'not a url' }))).toBeUndefined()
  })

  test('parses per-protocol proxy entries and prefers socks for ALL_PROXY', () => {
    const parsed = parseWindowsProxy(regOutput({
      server: 'http=127.0.0.1:7890;https=127.0.0.1:7891;socks=127.0.0.1:7892',
    }))
    expect(parsed).toMatchObject({
      httpProxy: 'http://127.0.0.1:7890',
      httpsProxy: 'http://127.0.0.1:7891',
      allProxy: 'socks5://127.0.0.1:7892',
    })
  })

  test('falls back from https to http and from socks to https for ALL_PROXY', () => {
    expect(parseWindowsProxy(regOutput({ server: 'http=127.0.0.1:7890' }))).toMatchObject({
      httpProxy: 'http://127.0.0.1:7890',
      httpsProxy: 'http://127.0.0.1:7890',
      allProxy: 'http://127.0.0.1:7890',
    })
    expect(parseWindowsProxy(regOutput({ server: 'https=127.0.0.1:7891' }))).toMatchObject({
      httpsProxy: 'http://127.0.0.1:7891',
      allProxy: 'http://127.0.0.1:7891',
    })
  })

  test('filters ProxyOverride wildcards while normalizing wildcard domains', () => {
    const parsed = proxy('127.0.0.1:7890', '<local>;*.corp.local;10.1.2.3;172.*;127.*;192.168.*;example.com;localhost')
    expect(parsed.noProxy).toEqual(expect.arrayContaining(['.corp.local', '10.1.2.3', 'example.com']))
    expect(parsed.noProxy).not.toContain('<local>')
    expect(parsed.noProxy).not.toContain('172.*')
    expect(parsed.noProxy).not.toContain('127.*')
    expect(parsed.noProxy).not.toContain('192.168.*')
    expect(parsed.noProxy.filter(entry => entry === 'localhost')).toHaveLength(1)
    expect(parsed.noProxy.filter(entry => entry === '127.0.0.1')).toHaveLength(1)
  })
})

describe('applyProxyEnv', () => {
  const parsed = proxy('127.0.0.1:7890')

  test('returns the original environment without a proxy configuration', () => {
    const env = { PATH: '/bin' }
    expect(applyProxyEnv(env)).toBe(env)
  })

  test('respects explicit proxy variables in any casing', () => {
    const upper = { HTTPS_PROXY: 'http://corp.example:8080' }
    const lower = { http_proxy: 'http://corp.example:8080' }
    const all = { all_proxy: 'socks5://corp.example:1080' }
    expect(applyProxyEnv(upper, parsed)).toBe(upper)
    expect(applyProxyEnv(lower, parsed)).toBe(lower)
    expect(applyProxyEnv(all, parsed)).toBe(all)
  })

  test('can be switched off through AGENT_MESH_SYSTEM_PROXY', () => {
    for (const value of ['0', 'false', 'off', 'FALSE']) {
      const env = { agent_mesh_system_proxy: value }
      expect(applyProxyEnv(env, parsed)).toBe(env)
    }
  })

  test('merges NO_PROXY without duplicates and drops conflicting casing', () => {
    const env = { NO_PROXY: 'localhost,Example.com; internal.test', no_proxy: 'other.test' }
    const result = applyProxyEnv(env, parsed)
    const entries = (result.NO_PROXY ?? '').split(',')
    expect(entries).toEqual(expect.arrayContaining(['localhost', 'Example.com', 'internal.test', 'other.test']))
    expect(entries.filter(entry => entry.toLowerCase() === 'localhost')).toHaveLength(1)
    expect(result.no_proxy).toBeUndefined()
    for (const entry of DEFAULT_NO_PROXY) expect(entries).toContain(entry)
  })

  test('writes only the configured proxy variables and never mutates the input', () => {
    const env: NodeJS.ProcessEnv = { PATH: '/bin', NO_PROXY: 'localhost' }
    const snapshot = { ...env }
    const result = applyProxyEnv(env, { httpProxy: 'http://127.0.0.1:7890', noProxy: ['localhost'] })
    expect(result).not.toBe(env)
    expect(env).toEqual(snapshot)
    expect(result.HTTP_PROXY).toBe('http://127.0.0.1:7890')
    expect(result.HTTPS_PROXY).toBeUndefined()
    expect(result.ALL_PROXY).toBeUndefined()
    expect(result.NO_PROXY).toBe('localhost')
  })
})

describe('readWindowsSystemProxy', () => {
  test('shares one in-flight registry query and caches the parsed result', async ({ skip }) => {
    if (process.platform !== 'win32') { skip(); return }
    registry.calls = 0
    registry.output = regOutput({ server: '127.0.0.1:7890' })
    const [first, second] = await Promise.all([readWindowsSystemProxy(0), readWindowsSystemProxy(0)])
    expect(registry.calls).toBe(1)
    expect(first?.httpProxy).toBe('http://127.0.0.1:7890')
    expect(second).toEqual(first)
  })

  test('returns undefined when the registry query fails', async ({ skip }) => {
    if (process.platform !== 'win32') { skip(); return }
    registry.output = ''
    expect(await readWindowsSystemProxy(0)).toBeUndefined()
  })

  test('skips the registry entirely when the environment already has a proxy or opts out', async ({ skip }) => {
    if (process.platform !== 'win32') { skip(); return }
    registry.calls = 0
    const explicit = { HTTPS_PROXY: 'http://corp.example:8080' }
    const disabled = { AGENT_MESH_SYSTEM_PROXY: 'off' }
    expect(await withWindowsProxyEnv(explicit)).toBe(explicit)
    expect(await withWindowsProxyEnv(disabled)).toBe(disabled)
    expect(registry.calls).toBe(0)
  })
})
