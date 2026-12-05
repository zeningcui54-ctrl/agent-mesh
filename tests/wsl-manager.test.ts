import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { parseLxssBasePath, parseWslListVerbose, WslVmProvider, isManagedVmName, isLocalHubUrl, isValidTemplateName, normalizeVmName, validatePacks, validateProxyUrl, type ExecRequest, type ExecRunner } from '@agent-mesh/node-agent'

interface Call { file: string; args: string[]; request: ExecRequest }

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function tempRoot() {
  const root = await mkdtemp(join(tmpdir(), 'agent-mesh-vm-test-'))
  roots.push(root)
  return root
}

/** Encodes text the way older wsl.exe builds emit it: UTF-16LE bytes decoded as single-byte text. */
const utf16 = (value: string) => `\uFEFF${Buffer.from(value, 'utf16le').toString('latin1')}`

function table(...rows: string[]) {
  return utf16(['  NAME                    STATE           VERSION', ...rows].join('\r\n'))
}

const managedMeta = (name: string, extra: Record<string, unknown> = {}) => JSON.stringify({
  managedBy: 'agent-mesh', name, packs: [], installedPacks: [], createdAt: '2026-01-01T00:00:00.000Z', ...extra,
})

const baseTarName = (template: string) => {
  const slug = template.toLowerCase().replace(/[^a-z0-9.-]+/gu, '-').replace(/^-|-$/gu, '').slice(0, 40) || 'linux'
  return `base-${slug}-${createHash('sha256').update(template, 'utf8').digest('hex').slice(0, 8)}.tar`
}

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

describe('parseWslListVerbose', () => {
  test('parses UTF-16LE bytes, BOM, CRLF, the default marker and names with spaces', () => {
    const entries = parseWslListVerbose(table(
      '* Ubuntu                  Running         2',
      '  Ubuntu 22.04 LTS        Stopped         1',
      '  docker-desktop          Running         2',
      '  amesh-linux-1           Stopped         2',
      '  amesh-codex-lab         Running         2',
    ))
    expect(entries).toEqual([
      { name: 'Ubuntu', state: 'running', rawState: 'Running', version: 2, default: true },
      { name: 'Ubuntu 22.04 LTS', state: 'stopped', rawState: 'Stopped', version: 1, default: false },
      { name: 'docker-desktop', state: 'running', rawState: 'Running', version: 2, default: false },
      { name: 'amesh-linux-1', state: 'stopped', rawState: 'Stopped', version: 2, default: false },
      { name: 'amesh-codex-lab', state: 'running', rawState: 'Running', version: 2, default: false },
    ])
  })

  test('decodes raw UTF-16LE bytes with CJK and spaces and keeps transitional states', () => {
    const raw = Buffer.concat([
      Buffer.from([0xFF, 0xFE]),
      Buffer.from([
        '  NAME                 STATE        VERSION',
        '  Ubuntu 团队           Running      2',
        '  Team Running Lab      Stopped      1',
        '  amesh-linux-2         Installing   2',
        '  amesh-linux-3         Uninstalling 2',
      ].join('\r\n'), 'utf16le'),
    ])
    expect(parseWslListVerbose(raw)).toEqual([
      { name: 'Ubuntu 团队', state: 'running', rawState: 'Running', version: 2, default: false },
      { name: 'Team Running Lab', state: 'stopped', rawState: 'Stopped', version: 1, default: false },
      { name: 'amesh-linux-2', state: 'installing', rawState: 'Installing', version: 2, default: false },
      { name: 'amesh-linux-3', state: 'uninstalling', rawState: 'Uninstalling', version: 2, default: false },
    ])
    // A real UTF-8 buffer must not be mistaken for UTF-16LE.
    expect(parseWslListVerbose(Buffer.from('  Ubuntu   Running   2\n', 'utf8'))).toEqual([
      { name: 'Ubuntu', state: 'running', rawState: 'Running', version: 2, default: false },
    ])
  })

  test('ignores headers, blank lines and rows without a state column', () => {
    expect(parseWslListVerbose('\n  NAME   STATE   VERSION\n\n  broken row\n')).toEqual([])
    expect(parseWslListVerbose('')).toEqual([])
  })

  test('extracts the registered BasePath for one distro from reg.exe output', () => {
    const text = [
      'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss\\{11111111-1111-1111-1111-111111111111}',
      '    DistributionName    REG_SZ    Ubuntu',
      '    BasePath    REG_SZ    C:\\Users\\me\\AppData\\Local\\WSL\\Ubuntu',
      '',
      'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss\\{22222222-2222-2222-2222-222222222222}',
      '    DistributionName    REG_SZ    amesh-linux-1',
      '    BasePath    REG_SZ    C:\\Users\\me\\AppData\\Local\\AgentMesh\\vms\\amesh-linux-1',
    ].join('\r\n')
    expect(parseLxssBasePath(text, 'amesh-linux-1')).toBe('C:\\Users\\me\\AppData\\Local\\AgentMesh\\vms\\amesh-linux-1')
    expect(parseLxssBasePath(text, 'AMESH-LINUX-1')).toBe('C:\\Users\\me\\AppData\\Local\\AgentMesh\\vms\\amesh-linux-1')
    expect(parseLxssBasePath(text, 'missing')).toBeUndefined()
    expect(parseLxssBasePath(Buffer.from(text, 'utf16le'), 'amesh-linux-1')).toBe('C:\\Users\\me\\AppData\\Local\\AgentMesh\\vms\\amesh-linux-1')
  })
})

describe('virtual host name and option guards', () => {
  test('normalises bare and prefixed names into the managed allowlist', () => {
    expect(normalizeVmName('codex-lab')).toBe('amesh-codex-lab')
    expect(normalizeVmName('amesh-codex-lab')).toBe('amesh-codex-lab')
    expect(normalizeVmName('  AMESH-Linux-1 ')).toBe('amesh-linux-1')
    expect(normalizeVmName('a'.repeat(32))).toBe(`amesh-${'a'.repeat(32)}`)
    for (const invalid of ['', 'Codex Lab', '../etc', '; rm -rf /', 'amesh-', '-leading', 'a'.repeat(33), '虚拟主机']) {
      expect(() => normalizeVmName(invalid), invalid).toThrow(/虚拟主机名称/u)
    }
  })

  test('only amesh- prefixed distros count as managed', () => {
    expect(isManagedVmName('amesh-linux-1')).toBe(true)
    expect(isManagedVmName('amesh-a')).toBe(true)
    for (const other of ['Ubuntu', 'docker-desktop', 'amesh-', 'amesh-UPPER', 'AMESH-linux', 'amesh-../x', 'amesh-x y', '']) {
      expect(isManagedVmName(other), other).toBe(false)
    }
  })

  test('shares one template-name contract that allows spaces but no options or control characters', () => {
    for (const valid of ['Ubuntu', 'Ubuntu 22.04 LTS', 'Ubuntu 团队', 'docker-desktop']) expect(isValidTemplateName(valid), valid).toBe(true)
    for (const invalid of ['', ' Ubuntu', 'Ubuntu ', '-Ubuntu', 'Ubuntu\nrm', 'x'.repeat(65), 42, null]) expect(isValidTemplateName(invalid), String(invalid)).toBe(false)
  })

  test('accepts only http, https and socks5 proxy URLs with a hostname and no whitespace', () => {
    expect(validateProxyUrl(undefined)).toBeUndefined()
    expect(validateProxyUrl('   ')).toBeUndefined()
    expect(validateProxyUrl('http://192.168.0.108:7890')).toBe('http://192.168.0.108:7890/')
    expect(validateProxyUrl('https://proxy.example.test:8443')).toBe('https://proxy.example.test:8443/')
    expect(validateProxyUrl('socks5://127.0.0.1:1080')).toBe('socks5://127.0.0.1:1080')
    for (const invalid of [
      'file:///etc/passwd', 'javascript:alert(1)', 'http://a b', 'http://x/"y', 'http://x/\ny', 'not a url', 'ftp://x',
      'socks5:relative', 'http:relative', 'http://x:8080\n', 'http://\n',
    ]) {
      expect(() => validateProxyUrl(invalid), JSON.stringify(invalid)).toThrow(/代理地址/u)
    }
  })

  test('allows only declarative pack ids', () => {
    expect(validatePacks(undefined)).toEqual([])
    expect(validatePacks(['codex'])).toEqual(['codex'])
    expect(validatePacks('codex,lvs-haproxy')).toEqual(['codex', 'lvs-haproxy'])
    expect(validatePacks(['codex', 'codex'])).toEqual(['codex'])
    for (const invalid of [['nope'], ['codex; rm -rf /'], ['__proto__'], 42]) {
      expect(() => validatePacks(invalid), JSON.stringify(invalid)).toThrow(/预装套件/u)
    }
  })
})

describe('WslVmProvider.inspect', () => {
  test('reports unsupported hosts without running wsl.exe', async () => {
    let called = false
    const provider = new WslVmProvider({
      root: await tempRoot(), platform: 'linux', systemProxy: async () => undefined,
      run: async () => { called = true; return { stdout: '', stderr: '' } },
    })
    await expect(provider.inspect()).resolves.toMatchObject({
      engine: 'wsl2', supported: false, wslInstalled: false, templateDistros: [], baseImageCached: false, vms: [],
      detail: '当前主机不是 Windows，暂不支持 WSL2 虚拟主机管理。',
    })
    expect(called).toBe(false)
  })

  test('separates template distros from managed guests and reads disk usage and packs', async () => {
    const root = await tempRoot()
    await mkdir(join(root, 'amesh-linux-1'), { recursive: true })
    await writeFile(join(root, 'amesh-linux-1', 'ext4.vhdx'), Buffer.alloc(3 * 1024 * 1024))
    await writeFile(join(root, 'amesh-linux-1', 'meta.json'), managedMeta('amesh-linux-1', { packs: ['codex', 'lvs-haproxy'], installedPacks: ['codex'] }))
    // A same-prefixed directory without a factory record is not a managed guest.
    await mkdir(join(root, 'amesh-fake'), { recursive: true })
    const { calls, run } = recorder(call => {
      if (call.args[0] === '--version') return { stdout: 'WSL version: 2.3.26.0' }
      if (call.args[0] === '--list') return { stdout: table('* Ubuntu          Running         2', '  amesh-linux-1   Stopped         2', '  amesh-fake      Stopped         2', '  docker-desktop  Stopped         2') }
      throw new Error(`unexpected ${call.file} ${call.args.join(' ')}`)
    })
    const provider = new WslVmProvider({ root, run, platform: 'win32', systemProxy: async () => undefined })
    const env = await provider.inspect()
    expect(env).toMatchObject({ supported: true, wslInstalled: true, defaultVersion: 2, templateDistros: ['Ubuntu'], baseImageCached: false })
    expect(env.freeDiskGb).toBeGreaterThan(0)
    expect(env.vms).toHaveLength(1)
    expect(env.vms[0]).toMatchObject({ name: 'amesh-linux-1', label: 'linux-1', engine: 'wsl2', state: 'stopped', version: 2, diskMb: 3, packs: ['codex'] })
    expect(calls.map(call => call.args[0])).toEqual(['--version', '--list'])
    for (const call of calls) expect(call.request.env.WSL_UTF8).toBe('1')
  })
})

describe('WslVmProvider.create', () => {
  test('cleans the half-written base image when the export fails and never imports', async () => {
    const root = await tempRoot()
    const { calls, run } = recorder(call => {
      if (call.args[0] === '--version') return { stdout: 'ok' }
      if (call.args[0] === '--list') return { stdout: table('* Ubuntu   Running   2') }
      if (call.args[0] === '--export') throw new Error('WSL_E_EXPORT_FAILED')
      throw new Error(`unexpected ${call.args.join(' ')}`)
    })
    const provider = new WslVmProvider({ root, run, platform: 'win32', systemProxy: async () => undefined })
    const messages: string[] = []
    const result = await provider.create({ name: 'codex-lab', templateDistro: 'Ubuntu', autoStart: false },
      { hubUrl: 'http://192.168.0.2:3890', pairToken: 'secret-pair-token-123456' }, message => messages.push(message))
    expect(result.ok).toBe(false)
    expect(result.detail).toContain('母镜像导出失败')
    expect(calls.some(call => call.args[0] === '--import')).toBe(false)
    const files = await readdir(root)
    expect(files.some(name => name.startsWith('base-') && name.endsWith('.tar'))).toBe(false)
    expect(files.some(name => name.endsWith('.tar.tmp'))).toBe(false)
    expect(messages.join('\n')).toContain('正在导出母镜像')
  })

  test('imports a managed distro into its own directory and records factory metadata plus proxy', async () => {
    const root = await tempRoot()
    const { calls, run } = recorder(async call => {
      if (call.args[0] === '--version') return { stdout: 'ok' }
      if (call.args[0] === '--list') return { stdout: table('* Ubuntu   Running   2') }
      if (call.args[0] === '--export') {
        await writeFile(call.args[2]!, 'base-tar')
        return { stdout: '' }
      }
      if (call.args[0] === '--import') return { stdout: '' }
      return { stdout: '' }
    })
    const provider = new WslVmProvider({ root, run, platform: 'win32', systemProxy: async () => undefined })
    const result = await provider.create({ name: 'amesh-codex-lab', templateDistro: 'Ubuntu', packs: ['codex'], proxyUrl: 'http://192.168.0.108:7890', autoStart: false },
      { hubUrl: 'http://192.168.0.2:3890', pairToken: 'secret-pair-token-123456' }, () => undefined)
    expect(result.ok).toBe(true)
    const baseTar = join(root, baseTarName('Ubuntu'))
    expect(calls.find(call => call.args[0] === '--import')?.args).toEqual(['--import', 'amesh-codex-lab', join(root, 'amesh-codex-lab'), baseTar, '--version', '2'])
    // The export publishes atomically, so only the final tarball remains.
    expect((await readdir(root)).filter(name => name.includes('base-ubuntu')).sort()).toEqual([baseTarName('Ubuntu')])
    const meta = JSON.parse(await readFile(join(root, 'amesh-codex-lab', 'meta.json'), 'utf8'))
    expect(meta).toMatchObject({
      managedBy: 'agent-mesh', name: 'amesh-codex-lab', packs: ['codex'], installedPacks: [], proxyUrl: 'http://192.168.0.108:7890/',
    })
    expect(typeof meta.createdAt).toBe('string')
    // Template identity and CLI login state are cleared once, before the first boot.
    const cleanup = calls.find(call => call.args.includes('-c') && call.args.some(arg => arg.includes('rm -f')))
    expect(cleanup?.args.join(' ')).toContain('node-identity.json')
    expect(cleanup?.args.join(' ')).toContain('/root/.codex/auth.json')
    expect(cleanup?.args.join(' ')).toContain('/home/*/.codex/auth.json')
  })

  test('refuses to overwrite an existing managed guest, a stale directory, and unsafe template names', async () => {
    const root = await tempRoot()
    await mkdir(join(root, 'amesh-linux-1'), { recursive: true })
    await writeFile(join(root, 'amesh-linux-1', 'meta.json'), managedMeta('amesh-linux-1'))
    await mkdir(join(root, 'amesh-stale'), { recursive: true })
    const { calls, run } = recorder(call => {
      if (call.args[0] === '--version') return { stdout: 'ok' }
      if (call.args[0] === '--list') return { stdout: table('* Ubuntu   Running   2', '  amesh-linux-1  Stopped  2') }
      if (call.args[0] === '--export') return { stdout: '' }
      return { stdout: '' }
    })
    const provider = new WslVmProvider({ root, run, platform: 'win32', systemProxy: async () => undefined })
    const exists = await provider.create({ name: 'linux-1', templateDistro: 'Ubuntu' }, { hubUrl: 'http://hub', pairToken: 'token-123456' }, () => undefined)
    expect(exists.ok).toBe(false)
    expect(exists.detail).toContain('已存在同名虚拟主机')
    expect(calls.some(call => call.args[0] === '--export')).toBe(false)
    const unsafe = await provider.create({ name: 'lab', templateDistro: 'Ubuntu; rm -rf /' }, { hubUrl: 'http://hub', pairToken: 'token-123456' }, () => undefined)
    expect(unsafe.ok).toBe(false)
    expect(calls.some(call => call.args[0] === '--export')).toBe(false)
    const stale = await provider.create({ name: 'stale', templateDistro: 'Ubuntu', autoStart: false }, { hubUrl: 'http://hub', pairToken: 'token-123456' }, () => undefined)
    expect(stale.ok).toBe(false)
    expect(stale.detail).toMatch(/已存在同名虚拟主机|拒绝覆盖/u)
    expect(calls.some(call => call.args[0] === '--import')).toBe(false)
  })
})

describe('WslVmProvider.start', () => {
  test('passes the one-time token through WSLENV only and redacts secrets split across chunks', async () => {
    const root = await tempRoot()
    await mkdir(join(root, 'amesh-linux-1'), { recursive: true })
    await writeFile(join(root, 'amesh-linux-1', 'meta.json'), managedMeta('amesh-linux-1', { packs: ['codex'], identityCleaned: true }))
    const token = 'unit-test-secret-token-value'
    let state = 'Stopped'
    const { calls, run } = recorder(call => {
      if (call.args[0] === '--version') return { stdout: 'ok' }
      if (call.args[0] === '--list') return { stdout: table(`  amesh-linux-1   ${state}         2`) }
      if (call.args[0] === '-d') {
        state = 'Running'
        call.request.onStdout?.(`连接中使用 token=${token.slice(0, 10)}`)
        call.request.onStdout?.(`${token.slice(10)}\n`)
        call.request.onStderr?.(`stderr ${token.slice(0, 6)}`)
        call.request.onStderr?.(`${token.slice(6)} tail\n`)
        return { stdout: '' }
      }
      throw new Error(`unexpected ${call.args.join(' ')}`)
    })
    const provider = new WslVmProvider({ root, run, platform: 'win32', systemProxy: async () => undefined, lxssBasePath: async name => join(root, name) })
    const messages: string[] = []
    const result = await provider.start('amesh-linux-1', {
      hubUrl: 'http://192.168.0.2:3890', pairToken: token, scriptSha256: 'a'.repeat(64), packs: ['codex'],
    }, message => messages.push(message))
    expect(result.ok).toBe(true)
    expect(result.vm).toMatchObject({ state: 'running', packs: ['codex'] })
    expect(result.detail).toContain('正在等待来宾节点接入 Hub')
    const bash = calls.find(call => call.args[0] === '-d')
    expect(bash?.args).toEqual(['-d', 'amesh-linux-1', '-u', 'root', '--', 'bash', '-s'])
    expect(bash?.args.join(' ')).not.toContain(token)
    expect(bash?.request.input ?? '').not.toContain(token)
    const script = bash?.request.input ?? ''
    // The health probe falls back to the WSL gateway before downloading the join script.
    expect(script).toContain('/api/health')
    expect(script).toContain('ip route show default')
    expect(script).toContain('WSL 网关')
    const curlLine = script.split('\n').find(line => line.includes('/bootstrap/join-linux.sh')) ?? ''
    expect(curlLine).toContain('-o "$TMP_SCRIPT"')
    expect(curlLine.indexOf('-o "$TMP_SCRIPT"')).toBeLessThan(curlLine.indexOf(' -- '))
    expect(bash?.request.env.AMESH_PAIR_TOKEN).toBe(token)
    expect(bash?.request.env.AMESH_SCRIPT_SHA256).toBe('a'.repeat(64))
    expect(bash?.request.env.AMESH_HUB_URL).toBe('http://192.168.0.2:3890')
    expect(bash?.request.env.AMESH_VM_NAME).toBe('amesh-linux-1')
    expect(bash?.request.env.WSLENV).toContain('AMESH_PAIR_TOKEN/u')
    expect(bash?.request.env.WSLENV).toContain('AMESH_PROXY_URL/u')
    expect(bash?.request.env.WSLENV).toContain('AMESH_SCRIPT_SHA256/u')
    expect(messages.join('\n')).not.toContain(token)
    expect(messages.join('\n')).toContain('***')
    for (const call of calls) expect(call.args.join(' ')).not.toContain(token)
    // Only after a real running state is observed are packs recorded as installed.
    const meta = JSON.parse(await readFile(join(root, 'amesh-linux-1', 'meta.json'), 'utf8'))
    expect(meta.installedPacks).toEqual(['codex'])
  })

  test('reports failure when the distro is still stopped or the script digest is missing', async () => {
    const root = await tempRoot()
    await mkdir(join(root, 'amesh-linux-1'), { recursive: true })
    await writeFile(join(root, 'amesh-linux-1', 'meta.json'), managedMeta('amesh-linux-1'))
    const { calls, run } = recorder(call => {
      if (call.args[0] === '--version') return { stdout: 'ok' }
      if (call.args[0] === '--list') return { stdout: table('  amesh-linux-1   Stopped         2') }
      return { stdout: '' }
    })
    const provider = new WslVmProvider({ root, run, platform: 'win32', systemProxy: async () => undefined, lxssBasePath: async name => join(root, name) })
    const missingDigest = await provider.start('amesh-linux-1', { hubUrl: 'http://hub', pairToken: 'token-123456' }, () => undefined)
    expect(missingDigest.ok).toBe(false)
    expect(missingDigest.detail).toContain('校验值')
    const stillStopped = await provider.start('amesh-linux-1', { hubUrl: 'http://hub', pairToken: 'token-123456', scriptSha256: 'b'.repeat(64) }, () => undefined)
    expect(stillStopped.ok).toBe(false)
    expect(stillStopped.detail).toContain('不是运行中')
    expect(calls.some(call => call.args[0] === '-d')).toBe(true)
  })

  test('refuses distros that are not managed by AgentMesh', async () => {
    const root = await tempRoot()
    const { calls, run } = recorder(call => {
      if (call.args[0] === '--version') return { stdout: 'ok' }
      if (call.args[0] === '--list') return { stdout: table('* Ubuntu   Running   2') }
      throw new Error(`unexpected ${call.args.join(' ')}`)
    })
    const provider = new WslVmProvider({ root, run, platform: 'win32', systemProxy: async () => undefined })
    const result = await provider.start('Ubuntu', { hubUrl: 'http://hub', pairToken: 'token-123456', scriptSha256: 'a'.repeat(64) }, () => undefined)
    expect(result.ok).toBe(false)
    expect(result.detail).toContain('amesh-')
    expect(calls.some(call => call.args[0] === '-d')).toBe(false)
  })
})

describe('WslVmProvider.stop and remove', () => {
  test('stops only managed guests and reports the refreshed environment', async () => {
    const root = await tempRoot()
    await mkdir(join(root, 'amesh-linux-1'), { recursive: true })
    await writeFile(join(root, 'amesh-linux-1', 'meta.json'), managedMeta('amesh-linux-1'))
    let state = 'Running'
    const { calls, run } = recorder(call => {
      if (call.args[0] === '--version') return { stdout: 'ok' }
      if (call.args[0] === '--list') return { stdout: table(`  amesh-linux-1   ${state}         2`) }
      if (call.args[0] === '--terminate') state = 'Stopped'
      return { stdout: '' }
    })
    const provider = new WslVmProvider({ root, run, platform: 'win32', systemProxy: async () => undefined, lxssBasePath: async name => join(root, name) })
    const rejected = await provider.stop('Ubuntu', () => undefined)
    expect(rejected.ok).toBe(false)
    expect(calls.some(call => call.args[0] === '--terminate')).toBe(false)
    const stopped = await provider.stop('amesh-linux-1', () => undefined)
    expect(stopped.ok).toBe(true)
    expect(calls.some(call => call.args[0] === '--terminate' && call.args[1] === 'amesh-linux-1')).toBe(true)
    expect(calls.find(call => call.args[0] === '-d')?.request.input).toContain('/run/agent-mesh-node.pid')
    expect(calls.find(call => call.args[0] === '-d')?.request.input).toContain('/proc/$PID/cmdline')
  })

  test('reports failure when terminate fails and the guest keeps running', async () => {
    const root = await tempRoot()
    await mkdir(join(root, 'amesh-linux-1'), { recursive: true })
    await writeFile(join(root, 'amesh-linux-1', 'meta.json'), managedMeta('amesh-linux-1'))
    const { run } = recorder(call => {
      if (call.args[0] === '--version') return { stdout: 'ok' }
      if (call.args[0] === '--list') return { stdout: table('  amesh-linux-1   Running         2') }
      if (call.args[0] === '--terminate') throw new Error('WSL_E_TERMINATE_FAILED')
      return { stdout: '' }
    })
    const provider = new WslVmProvider({ root, run, platform: 'win32', systemProxy: async () => undefined, lxssBasePath: async name => join(root, name) })
    const result = await provider.stop('amesh-linux-1', () => undefined)
    expect(result.ok).toBe(false)
    expect(result.detail).toContain('WSL_E_TERMINATE_FAILED')
  })

  test('unregisters only the managed guest and deletes only its managed directory', async () => {
    const root = await tempRoot()
    await mkdir(join(root, 'amesh-linux-1'), { recursive: true })
    await writeFile(join(root, 'amesh-linux-1', 'meta.json'), managedMeta('amesh-linux-1'))
    await mkdir(join(root, 'keep-me'), { recursive: true })
    let distros = '  amesh-linux-1   Stopped         2'
    const { calls, run } = recorder(call => {
      if (call.args[0] === '--version') return { stdout: 'ok' }
      if (call.args[0] === '--list') return { stdout: table(distros) }
      if (call.args[0] === '--unregister' && call.args[1] === 'amesh-linux-1') distros = ''
      return { stdout: '' }
    })
    const provider = new WslVmProvider({
      root, run, platform: 'win32', systemProxy: async () => undefined,
      lxssBasePath: async name => join(root, name),
    })
    const unsafe = await provider.remove('amesh-../evil', () => undefined)
    expect(unsafe.ok).toBe(false)
    expect(calls.some(call => call.args[0] === '--unregister')).toBe(false)

    const result = await provider.remove('amesh-linux-1', () => undefined)
    expect(result.ok).toBe(true)
    expect(calls.filter(call => call.args[0] === '--unregister').map(call => call.args[1])).toEqual(['amesh-linux-1'])
    await expect(stat(join(root, 'amesh-linux-1'))).rejects.toThrow()
    expect((await readdir(root)).includes('keep-me')).toBe(true)
  })

  test('refuses to unregister or delete a distro without a factory record', async () => {
    const root = await tempRoot()
    await mkdir(join(root, 'amesh-personal'), { recursive: true })
    const { calls, run } = recorder(call => {
      if (call.args[0] === '--version') return { stdout: 'ok' }
      if (call.args[0] === '--list') return { stdout: table('  amesh-personal   Running         2') }
      return { stdout: '' }
    })
    const provider = new WslVmProvider({ root, run, platform: 'win32', systemProxy: async () => undefined })
    const result = await provider.remove('amesh-personal', () => undefined)
    expect(result.ok).toBe(false)
    expect(result.detail).toContain('拒绝删除')
    expect(calls.some(call => call.args[0] === '--unregister')).toBe(false)
    expect((await readdir(root)).includes('amesh-personal')).toBe(true)
  })

  test('keeps the managed directory when --unregister fails', async () => {
    const root = await tempRoot()
    await mkdir(join(root, 'amesh-linux-1'), { recursive: true })
    await writeFile(join(root, 'amesh-linux-1', 'meta.json'), managedMeta('amesh-linux-1'))
    const { calls, run } = recorder(call => {
      if (call.args[0] === '--version') return { stdout: 'ok' }
      if (call.args[0] === '--list') return { stdout: table('  amesh-linux-1   Stopped         2') }
      if (call.args[0] === '--unregister') throw new Error('WSL_E_UNREGISTER_FAILED')
      return { stdout: '' }
    })
    const provider = new WslVmProvider({
      root, run, platform: 'win32', systemProxy: async () => undefined,
      lxssBasePath: async name => join(root, name),
    })
    const result = await provider.remove('amesh-linux-1', () => undefined)
    expect(result.ok).toBe(false)
    expect(result.detail).toContain('WSL_E_UNREGISTER_FAILED')
    expect(calls.some(call => call.args[0] === '--unregister')).toBe(true)
    expect((await readdir(root)).includes('amesh-linux-1')).toBe(true)
  })

  test('never unregisters a user-owned distro', async () => {
    const root = await tempRoot()
    const { calls, run } = recorder(call => {
      if (call.args[0] === '--version') return { stdout: 'ok' }
      if (call.args[0] === '--list') return { stdout: table('* Ubuntu   Running   2') }
      return { stdout: '' }
    })
    const provider = new WslVmProvider({ root, run, platform: 'win32', systemProxy: async () => undefined })
    const result = await provider.remove('Ubuntu', () => undefined)
    expect(result.ok).toBe(false)
    expect(calls.some(call => call.file === 'wsl.exe' && call.args[0] === '--unregister')).toBe(false)
  })
})

describe('WslVmProvider.setup', () => {
  test('rejects distro names outside the strict install allowlist', async () => {
    const root = await tempRoot()
    const { calls, run } = recorder(call => {
      if (call.args[0] === '--version') return { stdout: 'ok' }
      if (call.args[0] === '--list') return { stdout: table('* Ubuntu   Running   2') }
      return { stdout: '' }
    })
    const provider = new WslVmProvider({ root, run, platform: 'win32', systemProxy: async () => undefined })
    const spaced = await provider.setup(() => undefined, 'Ubuntu 22.04 LTS')
    expect(spaced.ok).toBe(false)
    expect(spaced.detail).toContain('不合法')
    expect(calls.length).toBe(0)
  })

  test('requires an exact WSL2 distro match instead of a substring', async () => {
    const root = await tempRoot()
    const { calls, run } = recorder(call => {
      if (call.args[0] === '--version') return { stdout: 'ok' }
      if (call.args[0] === '--list') return { stdout: table('  Ubuntu 22.04 LTS   Stopped         2') }
      if (call.args[0] === '--install') throw new Error('WSL_E_INSTALL_FAILED')
      return { stdout: '' }
    })
    const provider = new WslVmProvider({ root, run, platform: 'win32', systemProxy: async () => undefined })
    const result = await provider.setup(() => undefined, 'Ubuntu')
    expect(result.ok).toBe(false)
    expect(calls.some(call => call.args[0] === '--install')).toBe(true)
    const elevated = calls.find(call => call.file === 'powershell.exe')
    expect(elevated?.args.at(-1)).toContain("@('--install', '-d', 'Ubuntu', '--no-launch')")
    expect(elevated?.args.at(-1)).not.toContain("'--install -d Ubuntu --no-launch'")
  })

  test('reports WSL1 templates and accepts an exact WSL2 template without reinstalling', async () => {
    const root = await tempRoot()
    let version = 1
    const { calls, run } = recorder(call => {
      if (call.args[0] === '--version') return { stdout: 'ok' }
      if (call.args[0] === '--list') return { stdout: table(`  Ubuntu   Stopped         ${version}`) }
      return { stdout: '' }
    })
    const provider = new WslVmProvider({ root, run, platform: 'win32', systemProxy: async () => undefined })
    const wsl1 = await provider.setup(() => undefined, 'Ubuntu')
    expect(wsl1.ok).toBe(false)
    expect(wsl1.detail).toContain('WSL1')
    expect(calls.some(call => call.args[0] === '--install')).toBe(false)
    version = 2
    const wsl2 = await provider.setup(() => undefined, 'Ubuntu')
    expect(wsl2.ok).toBe(true)
    expect(calls.some(call => call.args[0] === '--install')).toBe(false)
  })
})

describe('WslVmProvider local Hub gateway fallback', () => {
  const token = 'unit-test-secret-token-value'

  test('classifies loopback and local adapter Hub addresses as local', () => {
    expect(isLocalHubUrl('http://localhost:3890', () => [])).toBe(true)
    expect(isLocalHubUrl('http://127.0.0.1:3890', () => [])).toBe(true)
    expect(isLocalHubUrl('http://[::1]:3890', () => [])).toBe(true)
    expect(isLocalHubUrl('http://192.168.0.108:3890', () => ['192.168.0.108'])).toBe(true)
    expect(isLocalHubUrl('http://192.168.0.250:3890', () => ['192.168.0.108'])).toBe(false)
  })

  const startWith = async (hubUrl: string, localAddresses: string[]) => {
    const root = await tempRoot()
    await mkdir(join(root, 'amesh-linux-1'), { recursive: true })
    await writeFile(join(root, 'amesh-linux-1', 'meta.json'), managedMeta('amesh-linux-1', { identityCleaned: true }))
    let state = 'Stopped'
    const { calls, run } = recorder(call => {
      if (call.args[0] === '--version') return { stdout: 'ok' }
      if (call.args[0] === '--list') return { stdout: table(`  amesh-linux-1   ${state}         2`) }
      if (call.args[0] === '-d') {
        state = 'Running'
        return { stdout: '' }
      }
      return { stdout: '' }
    })
    const provider = new WslVmProvider({
      root, run, platform: 'win32', systemProxy: async () => undefined, localAddresses: () => localAddresses,
      lxssBasePath: async name => join(root, name),
    })
    const result = await provider.start('amesh-linux-1', { hubUrl, pairToken: token, scriptSha256: 'a'.repeat(64) }, () => undefined)
    expect(result.ok).toBe(true)
    const bash = calls.find(call => call.args[0] === '-d')!
    return { env: bash.request.env, script: bash.request.input ?? '' }
  }

  test('enables the NAT gateway fallback for a Hub on this host LAN address', async () => {
    const { env, script } = await startWith('http://192.168.0.108:3890', ['192.168.0.108'])
    expect(env.AMESH_ALLOW_GATEWAY_FALLBACK).toBe('1')
    expect(env.WSLENV).toContain('AMESH_ALLOW_GATEWAY_FALLBACK/u')
    expect(script).toContain('[ "${AMESH_ALLOW_GATEWAY_FALLBACK:-0}" = "1" ]')
    expect(script).toContain('probe_hub "$HUB_SCHEME://$GATEWAY:$HUB_PORT"')
    expect(script).toContain('"status"[[:space:]]*:[[:space:]]*"ok"')
  })

  test('keeps the fallback disabled for a Hub on another computer', async () => {
    const { env, script } = await startWith('http://192.168.0.250:3890', ['192.168.0.108'])
    expect(env.AMESH_ALLOW_GATEWAY_FALLBACK).toBe('0')
    expect(script).toContain('已跳过 WSL 网关回退')
  })
})
