import { spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, describe, expect, test } from 'vitest'
import { NodeAgentClient, WslVmProvider, type ExecRequest, type ExecRunner, type VmProvider } from '@agent-mesh/node-agent'

interface Call { file: string; args: string[]; request: ExecRequest }

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function tempRoot() {
  const root = await mkdtemp(join(tmpdir(), 'agent-mesh-vm-rework-'))
  roots.push(root)
  return root
}

const utf16 = (value: string) => `\uFEFF${Buffer.from(value, 'utf16le').toString('latin1')}`
const table = (...rows: string[]) => utf16(['  NAME                    STATE           VERSION', ...rows].join('\r\n'))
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

const providerFor = (root: string, run: ExecRunner, lxssBasePath: (name: string) => Promise<string | undefined> = async () => undefined) =>
  new WslVmProvider({ root, run, platform: 'win32', systemProxy: async () => undefined, lxssBasePath })

async function waitForPath(path: string, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      await stat(path)
      return
    } catch {
      if (Date.now() >= deadline) throw new Error(`等待文件超时：${path}`)
      await delay(25)
    }
  }
}

const nodeAgentUrl = new URL('../packages/node-agent/dist/index.js', import.meta.url).href

/** A real child Node process that grabs the same named-pipe lock and holds it inside `--import`. */
function childLockScript() {
  return `
import { stat, writeFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { WslVmProvider } from ${JSON.stringify(nodeAgentUrl)}

const [root, marker, release] = process.argv.slice(2)
const utf16 = value => '\\uFEFF' + Buffer.from(value, 'utf16le').toString('latin1')
const table = (...rows) => utf16(['  NAME   STATE   VERSION', ...rows].join('\\r\\n'))
const provider = new WslVmProvider({
  root, platform: 'win32', systemProxy: async () => undefined,
  lxssBasePath: async name => root + '\\\\' + name,
  run: async (_file, args) => {
    if (args[0] === '--version') return { stdout: 'ok', stderr: '' }
    if (args[0] === '--list') return { stdout: table('* Ubuntu   Running   2'), stderr: '' }
    if (args[0] === '--export') { await writeFile(args[2], 'base-tar'); return { stdout: '', stderr: '' } }
    if (args[0] === '--import') {
      await writeFile(marker, 'locked')
      if (release) {
        for (;;) {
          try { await stat(release); break } catch { await delay(25) }
        }
      } else {
        // A pending promise alone would let Node exit; the timer keeps the lock alive.
        await delay(10 * 60_000)
      }
      return { stdout: '', stderr: '' }
    }
    return { stdout: '', stderr: '' }
  },
})
await provider.create({ name: 'child-vm', templateDistro: 'Ubuntu', autoStart: false }, { hubUrl: 'http://127.0.0.1:9', pairToken: 'child-pair-token-123456' }, () => {})
`
}

async function spawnLockChild(root: string, marker: string, release?: string) {
  const scriptPath = join(root, 'lock-child.mjs')
  await writeFile(scriptPath, childLockScript())
  const child = spawn(process.execPath, [scriptPath, root, marker, ...(release ? [release] : [])], { stdio: ['ignore', 'ignore', 'pipe'] })
  let stderr = ''
  child.stderr?.on('data', chunk => { stderr += chunk.toString() })
  const exited = new Promise<number | null>(resolve => child.once('exit', code => resolve(code)))
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await exited
  }
  return { child, exited, stop, stderr: () => stderr }
}

describe('WslVmProvider.create rollback and clone hygiene', () => {
  test('never unregisters a distro when the import itself fails', async () => {
    const root = await tempRoot()
    const { calls, run } = recorder(call => {
      if (call.args[0] === '--version') return { stdout: 'ok' }
      if (call.args[0] === '--list') return { stdout: table('* Ubuntu   Running   2') }
      if (call.args[0] === '--export') {
        void writeFile(call.args[2]!, 'base-tar')
        return { stdout: '' }
      }
      if (call.args[0] === '--import') throw new Error('WSL_E_IMPORT_FAILED')
      return { stdout: '' }
    })
    const result = await providerFor(root, run).create({ name: 'codex-lab', templateDistro: 'Ubuntu' },
      { hubUrl: 'http://192.168.0.2:3890', pairToken: 'secret-pair-token-123456' }, () => undefined)
    expect(result.ok).toBe(false)
    expect(calls.some(call => call.args[0] === '--unregister')).toBe(false)
    await expect(stat(join(root, 'amesh-codex-lab'))).rejects.toThrow()
  })

  test('unregisters only after a successful import and a later metadata failure', async () => {
    const root = await tempRoot()
    const { calls, run } = recorder(async call => {
      if (call.args[0] === '--version') return { stdout: 'ok' }
      if (call.args[0] === '--list') return { stdout: table('* Ubuntu   Running   2') }
      if (call.args[0] === '--export') {
        await writeFile(call.args[2]!, 'base-tar')
        return { stdout: '' }
      }
      if (call.args[0] === '--import') {
        // Force writeMeta to fail after the distro is already registered.
        await mkdir(join(root, 'amesh-codex-lab', 'meta.json'), { recursive: true })
        return { stdout: '' }
      }
      return { stdout: '' }
    })
    const result = await providerFor(root, run).create({ name: 'codex-lab', templateDistro: 'Ubuntu', autoStart: false },
      { hubUrl: 'http://192.168.0.2:3890', pairToken: 'secret-pair-token-123456' }, () => undefined)
    expect(result.ok).toBe(false)
    expect(calls.filter(call => call.args[0] === '--unregister').map(call => call.args[1])).toEqual(['amesh-codex-lab'])
  })

  test('aborts the first boot when template identity cleanup fails', async () => {
    const root = await tempRoot()
    const { calls, run } = recorder(async call => {
      if (call.args[0] === '--version') return { stdout: 'ok' }
      if (call.args[0] === '--list') return { stdout: table('* Ubuntu   Running   2') }
      if (call.args[0] === '--export') {
        await writeFile(call.args[2]!, 'base-tar')
        return { stdout: '' }
      }
      if (call.args.includes('-c')) throw new Error('WSL_E_CLEAN_FAILED')
      if (call.args.includes('-s')) throw new Error('start must not run after a failed clone cleanup')
      return { stdout: '' }
    })
    const result = await providerFor(root, run).create({ name: 'codex-lab', templateDistro: 'Ubuntu' },
      { hubUrl: 'http://192.168.0.2:3890', pairToken: 'secret-pair-token-123456', scriptSha256: 'a'.repeat(64) }, () => undefined)
    expect(result.ok).toBe(false)
    expect(result.detail).toContain('清理克隆机模板身份失败')
    expect(calls.some(call => call.args.includes('-s'))).toBe(false)
  })

  test('exports through a unique temporary file and publishes it atomically', async () => {
    const root = await tempRoot()
    const exports: string[] = []
    const { run } = recorder(async call => {
      if (call.args[0] === '--version') return { stdout: 'ok' }
      if (call.args[0] === '--list') return { stdout: table('* Ubuntu   Running   2') }
      if (call.args[0] === '--export') {
        exports.push(call.args[2]!)
        await writeFile(call.args[2]!, 'base-tar')
        return { stdout: '' }
      }
      return { stdout: '' }
    })
    const result = await providerFor(root, run).create({ name: 'codex-lab', templateDistro: 'Ubuntu', autoStart: false },
      { hubUrl: 'http://192.168.0.2:3890', pairToken: 'secret-pair-token-123456' }, () => undefined)
    expect(result.ok).toBe(true)
    expect(exports).toHaveLength(1)
    expect(exports[0]).toMatch(/\.tar\.[0-9a-f-]{36}\.tmp$/u)
    expect(exports[0]).not.toBe(`${join(root, baseTarName('Ubuntu'))}.tmp`)
    const files = await readdir(root)
    expect(files.some(name => name.endsWith('.tmp'))).toBe(false)
  })
})

describe('WslVmProvider metadata trust and registration checks', () => {
  test('ignores a symlinked instance directory and refuses to remove it', async () => {
    const root = await tempRoot()
    const outside = await tempRoot()
    await mkdir(join(outside, 'amesh-linked'), { recursive: true })
    await writeFile(join(outside, 'amesh-linked', 'meta.json'), managedMeta('amesh-linked'))
    await symlink(join(outside, 'amesh-linked'), join(root, 'amesh-linked'), process.platform === 'win32' ? 'junction' : 'dir')
    const { calls, run } = recorder(call => {
      if (call.args[0] === '--version') return { stdout: 'ok' }
      if (call.args[0] === '--list') return { stdout: table('  amesh-linked   Stopped         2') }
      return { stdout: '' }
    })
    const provider = providerFor(root, run)
    expect((await provider.inspect()).vms).toEqual([])
    const result = await provider.remove('amesh-linked', () => undefined)
    expect(result.ok).toBe(false)
    expect(calls.some(call => call.args[0] === '--unregister')).toBe(false)
  })

  test('ignores a symlinked meta.json when the platform allows creating one', async () => {
    const root = await tempRoot()
    const outside = await tempRoot()
    await mkdir(join(root, 'amesh-filelink'), { recursive: true })
    await writeFile(join(outside, 'meta.json'), managedMeta('amesh-filelink'))
    try {
      await symlink(join(outside, 'meta.json'), join(root, 'amesh-filelink', 'meta.json'), 'file')
    } catch {
      return
    }
    const { run } = recorder(call => {
      if (call.args[0] === '--version') return { stdout: 'ok' }
      if (call.args[0] === '--list') return { stdout: table('  amesh-filelink   Stopped         2') }
      return { stdout: '' }
    })
    expect((await providerFor(root, run).inspect()).vms).toEqual([])
  })

  test('refuses to unregister when the registered BasePath differs from the managed directory', async () => {
    const root = await tempRoot()
    await mkdir(join(root, 'amesh-linux-1'), { recursive: true })
    await writeFile(join(root, 'amesh-linux-1', 'meta.json'), managedMeta('amesh-linux-1'))
    const { calls, run } = recorder(call => {
      if (call.args[0] === '--version') return { stdout: 'ok' }
      if (call.args[0] === '--list') return { stdout: table('  amesh-linux-1   Stopped         2') }
      return { stdout: '' }
    })
    const result = await providerFor(root, run, async () => 'C:\\Other\\Vms\\amesh-linux-1').remove('amesh-linux-1', () => undefined)
    expect(result.ok).toBe(false)
    expect(result.detail).toContain('BasePath')
    expect(calls.some(call => call.args[0] === '--unregister')).toBe(false)
    expect((await readdir(root)).includes('amesh-linux-1')).toBe(true)
  })

  test('refuses to unregister when the distro list fails, then deletes a leftover directory on retry', async () => {
    const root = await tempRoot()
    await mkdir(join(root, 'amesh-linux-1'), { recursive: true })
    await writeFile(join(root, 'amesh-linux-1', 'meta.json'), managedMeta('amesh-linux-1'))
    let failEnumeration = true
    const { calls, run } = recorder(call => {
      if (call.args[0] === '--version') return { stdout: 'ok' }
      if (call.args[0] === '--list') {
        if (failEnumeration) throw new Error('WSL_E_LIST_FAILED')
        return { stdout: table('') }
      }
      return { stdout: '' }
    })
    const provider = providerFor(root, run, async () => join(root, 'amesh-linux-1'))
    const result = await provider.remove('amesh-linux-1', () => undefined)
    expect(result.ok).toBe(false)
    expect(result.detail).toContain('无法枚举')
    // An unreadable list is unknown, so no distro may be unregistered.
    expect(calls.some(call => call.args[0] === '--unregister')).toBe(false)
    expect((await readdir(root)).includes('amesh-linux-1')).toBe(true)
    failEnumeration = false
    const retry = await provider.remove('amesh-linux-1', () => undefined)
    expect(retry.ok).toBe(true)
    expect(calls.some(call => call.args[0] === '--unregister')).toBe(false)
    await expect(stat(join(root, 'amesh-linux-1'))).rejects.toThrow()
  })

  test('treats a transitional WSL state as not stopped', async () => {
    const root = await tempRoot()
    await mkdir(join(root, 'amesh-linux-1'), { recursive: true })
    await writeFile(join(root, 'amesh-linux-1', 'meta.json'), managedMeta('amesh-linux-1', { identityCleaned: true }))
    let state = 'Running'
    const { run } = recorder(call => {
      if (call.args[0] === '--version') return { stdout: 'ok' }
      if (call.args[0] === '--list') return { stdout: table(`  amesh-linux-1   ${state}         2`) }
      if (call.args[0] === '--terminate') state = 'Exporting'
      return { stdout: '' }
    })
    const result = await providerFor(root, run, async () => join(root, 'amesh-linux-1')).stop('amesh-linux-1', () => undefined)
    expect(result.ok).toBe(false)
    expect(result.detail).toContain('Exporting')
    expect(result.vm?.state).toBe('stopped')
  })

  test('fails closed when the registry BasePath is missing or cannot be read', async () => {
    const root = await tempRoot()
    await mkdir(join(root, 'amesh-linux-1'), { recursive: true })
    await writeFile(join(root, 'amesh-linux-1', 'meta.json'), managedMeta('amesh-linux-1'))
    const { calls, run } = recorder(call => {
      if (call.args[0] === '--version') return { stdout: 'ok' }
      if (call.args[0] === '--list') return { stdout: table('  amesh-linux-1   Stopped         2') }
      return { stdout: '' }
    })
    for (const lxssBasePath of [async () => undefined, async () => { throw new Error('reg.exe failed') }]) {
      const result = await providerFor(root, run, lxssBasePath).remove('amesh-linux-1', () => undefined)
      expect(result.ok).toBe(false)
      expect(result.detail).toContain('BasePath')
      expect(calls.some(call => call.args[0] === '--unregister')).toBe(false)
      expect(calls.some(call => call.args[0] === '--terminate')).toBe(false)
      expect((await readdir(root)).includes('amesh-linux-1')).toBe(true)
    }
  })
})

describe('WslVmProvider cached clone cleanup state', () => {
  test('persists needsCleanInit, blocks start until cleanup succeeds, then clears it before boot', async () => {
    const root = await tempRoot()
    let cleanupFails = true
    let state = 'Stopped'
    const { calls, run } = recorder(async call => {
      if (call.args[0] === '--version') return { stdout: 'ok' }
      if (call.args[0] === '--list') return { stdout: table('* Ubuntu   Running   2', `  amesh-codex-lab   ${state}         2`) }
      if (call.args[0] === '--export') {
        await writeFile(call.args[2]!, 'base-tar')
        return { stdout: '' }
      }
      if (call.args[0] === '--import') return { stdout: '' }
      if (call.args.includes('-c')) {
        if (cleanupFails) throw new Error('WSL_E_CLEAN_FAILED')
        return { stdout: '' }
      }
      if (call.args.includes('-s')) {
        state = 'Running'
        return { stdout: '' }
      }
      return { stdout: '' }
    })
    const provider = providerFor(root, run, async name => join(root, name))
    const created = await provider.create({ name: 'codex-lab', templateDistro: 'Ubuntu' },
      { hubUrl: 'http://192.168.0.2:3890', pairToken: 'secret-pair-token-123456', scriptSha256: 'a'.repeat(64) }, () => undefined)
    expect(created.ok).toBe(false)
    const failedMeta = JSON.parse(await readFile(join(root, 'amesh-codex-lab', 'meta.json'), 'utf8'))
    expect(failedMeta.needsCleanInit).toBe(true)
    expect(failedMeta.identityCleaned).toBe(false)
    expect(calls.some(call => call.args.includes('-s'))).toBe(false)

    const blocked = await provider.start('amesh-codex-lab',
      { hubUrl: 'http://192.168.0.2:3890', pairToken: 'secret-pair-token-123456', scriptSha256: 'a'.repeat(64) }, () => undefined)
    expect(blocked.ok).toBe(false)
    expect(blocked.detail).toContain('清理克隆机模板身份失败')
    expect(calls.some(call => call.args.includes('-s'))).toBe(false)
    expect(JSON.parse(await readFile(join(root, 'amesh-codex-lab', 'meta.json'), 'utf8')).needsCleanInit).toBe(true)

    cleanupFails = false
    const started = await provider.start('amesh-codex-lab',
      { hubUrl: 'http://192.168.0.2:3890', pairToken: 'secret-pair-token-123456', scriptSha256: 'a'.repeat(64) }, () => undefined)
    expect(started.ok).toBe(true)
    expect(calls.some(call => call.args.includes('-s'))).toBe(true)
    const cleanMeta = JSON.parse(await readFile(join(root, 'amesh-codex-lab', 'meta.json'), 'utf8'))
    expect(cleanMeta.needsCleanInit).toBeUndefined()
    expect(cleanMeta.identityCleaned).toBe(true)
  })
})

describe('WslVmProvider NAT gateway probe proxy bypass', () => {
  test('probes without a proxy and adds the WSL gateway to NO_PROXY before the gateway probe', async () => {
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
    const result = await providerFor(root, run, async name => join(root, name)).start('amesh-linux-1',
      { hubUrl: 'http://192.168.0.2:3890', pairToken: 'secret-pair-token-123456', scriptSha256: 'a'.repeat(64) }, () => undefined)
    expect(result.ok).toBe(true)
    const script = calls.find(call => call.args[0] === '-d')?.request.input ?? ''
    expect(script).toContain('curl --noproxy \'*\' --proto \'=http,https\'')
    const noProxyExport = script.indexOf('export NO_PROXY="${NO_PROXY:-},$GATEWAY"')
    const noProxyLower = script.indexOf('export no_proxy="$NO_PROXY"')
    const gatewayProbe = script.indexOf('probe_hub "$HUB_SCHEME://$GATEWAY:$HUB_PORT"')
    expect(noProxyExport).toBeGreaterThan(-1)
    expect(noProxyLower).toBeGreaterThan(-1)
    expect(gatewayProbe).toBeGreaterThan(-1)
    // The gateway must be excluded from the proxy before the probe can be intercepted.
    expect(noProxyExport).toBeLessThan(gatewayProbe)
    expect(noProxyLower).toBeLessThan(gatewayProbe)
  })
})

describe('WslVmProvider startup progress feedback', () => {
  test('emits progress before proxy probing and uses the fast Hub probe timeout', async () => {
    const root = await tempRoot()
    await mkdir(join(root, 'amesh-linux-1'), { recursive: true })
    await writeFile(join(root, 'amesh-linux-1', 'meta.json'), managedMeta('amesh-linux-1', { identityCleaned: true }))
    let state = 'Stopped'
    let proxySnapshot: string[] | undefined
    const messages: string[] = []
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
      root, run, platform: 'win32',
      lxssBasePath: async name => join(root, name),
      systemProxy: async () => {
        proxySnapshot = [...messages]
        return undefined
      },
    })
    const result = await provider.start('amesh-linux-1',
      { hubUrl: 'http://192.168.0.2:3890', pairToken: 'secret-pair-token-123456', scriptSha256: 'a'.repeat(64) },
      message => messages.push(message))
    expect(result.ok).toBe(true)
    expect(proxySnapshot?.[0]).toContain('正在验证虚拟主机 amesh-linux-1 所有权与环境')
    expect(messages.some(message => message.includes('正在检查宿主机代理与 WSL2 网络通路'))).toBe(true)
    const script = calls.find(call => call.args[0] === '-d')?.request.input ?? ''
    expect(script).toContain('[AgentMesh] 正在探测 Hub 连通性')
    expect(script).toContain('--connect-timeout 2')
    expect(script).toContain('--max-time 4')
    const probeMessage = script.indexOf('[AgentMesh] 正在探测 Hub 连通性')
    const probeCall = script.indexOf('if ! probe_hub "$HUB_URL"')
    expect(probeMessage).toBeGreaterThan(-1)
    expect(probeCall).toBeGreaterThan(-1)
    expect(probeMessage).toBeLessThan(probeCall)
  })

  test('inspect keeps running managed VMs safe with an injected runner', async () => {
    const root = await tempRoot()
    await mkdir(join(root, 'amesh-linux-1'), { recursive: true })
    await writeFile(join(root, 'amesh-linux-1', 'meta.json'), managedMeta('amesh-linux-1', { identityCleaned: true }))
    const { calls, run } = recorder(call => {
      if (call.args[0] === '--version') return { stdout: 'ok' }
      if (call.args[0] === '--list') return { stdout: table('  amesh-linux-1   Running         2') }
      return { stdout: '' }
    })
    const env = await providerFor(root, run, async name => join(root, name)).inspect()
    expect(env.vms).toMatchObject([{ name: 'amesh-linux-1', state: 'running' }])
    expect(calls.some(call => call.args[0] === '--list')).toBe(true)
  })
})

describe('WslVmProvider fail-closed identity cleanup', () => {
  test('cleans legacy metadata that has no identity marker before booting, and aborts when cleanup fails', async () => {
    const root = await tempRoot()
    await mkdir(join(root, 'amesh-linux-1'), { recursive: true })
    // Older builds left meta.json with neither needsCleanInit nor identityCleaned.
    await writeFile(join(root, 'amesh-linux-1', 'meta.json'), managedMeta('amesh-linux-1'))
    let cleanupFails = true
    let state = 'Stopped'
    const { calls, run } = recorder(call => {
      if (call.args[0] === '--version') return { stdout: 'ok' }
      if (call.args[0] === '--list') return { stdout: table(`  amesh-linux-1   ${state}         2`) }
      if (call.args.includes('-c')) {
        if (cleanupFails) throw new Error('WSL_E_CLEAN_FAILED')
        return { stdout: '' }
      }
      if (call.args.includes('-s')) {
        state = 'Running'
        return { stdout: '' }
      }
      return { stdout: '' }
    })
    const provider = providerFor(root, run, async name => join(root, name))
    const context = { hubUrl: 'http://192.168.0.2:3890', pairToken: 'secret-pair-token-123456', scriptSha256: 'a'.repeat(64) }

    const blocked = await provider.start('amesh-linux-1', context, () => undefined)
    expect(blocked.ok).toBe(false)
    expect(blocked.detail).toContain('清理克隆机模板身份失败')
    expect(calls.some(call => call.args.includes('-s'))).toBe(false)
    expect(JSON.parse(await readFile(join(root, 'amesh-linux-1', 'meta.json'), 'utf8')).identityCleaned).not.toBe(true)

    cleanupFails = false
    const started = await provider.start('amesh-linux-1', context, () => undefined)
    expect(started.ok).toBe(true)
    expect(calls.filter(call => call.args.includes('-c')).length).toBe(2)
    const meta = JSON.parse(await readFile(join(root, 'amesh-linux-1', 'meta.json'), 'utf8'))
    expect(meta.identityCleaned).toBe(true)
    expect(meta.needsCleanInit).toBeUndefined()
  })
})

describe('WslVmProvider removal retry after a successful unregister', () => {
  test('deletes the managed directory on retry when the distro is already unregistered', async () => {
    const root = await tempRoot()
    await mkdir(join(root, 'amesh-linux-1'), { recursive: true })
    await writeFile(join(root, 'amesh-linux-1', 'meta.json'), managedMeta('amesh-linux-1', { identityCleaned: true }))
    const { calls, run } = recorder(call => {
      if (call.args[0] === '--version') return { stdout: 'ok' }
      if (call.args[0] === '--list') return { stdout: table('* Ubuntu   Running   2') }
      return { stdout: '' }
    })
    // The distro is gone from the registry, so the BasePath cannot be read anymore.
    const result = await providerFor(root, run, async () => undefined).remove('amesh-linux-1', () => undefined)
    expect(result.ok).toBe(true)
    expect(result.detail).toContain('已删除并释放磁盘')
    expect(calls.some(call => call.args[0] === '--unregister')).toBe(false)
    expect(calls.some(call => call.args[0] === '--terminate')).toBe(false)
    await expect(stat(join(root, 'amesh-linux-1'))).rejects.toThrow()
  })

  test('still fails closed when the distro is registered but its BasePath cannot be verified', async () => {
    const root = await tempRoot()
    await mkdir(join(root, 'amesh-linux-1'), { recursive: true })
    await writeFile(join(root, 'amesh-linux-1', 'meta.json'), managedMeta('amesh-linux-1'))
    const { calls, run } = recorder(call => {
      if (call.args[0] === '--version') return { stdout: 'ok' }
      if (call.args[0] === '--list') return { stdout: table('  amesh-linux-1   Stopped         2') }
      return { stdout: '' }
    })
    for (const lxssBasePath of [async () => undefined, async () => 'C:\\Other\\Vms\\amesh-linux-1']) {
      const result = await providerFor(root, run, lxssBasePath).remove('amesh-linux-1', () => undefined)
      expect(result.ok).toBe(false)
      expect(result.detail).toContain('BasePath')
      expect(calls.some(call => call.args[0] === '--unregister')).toBe(false)
      expect(calls.some(call => call.args[0] === '--terminate')).toBe(false)
      expect((await readdir(root)).includes('amesh-linux-1')).toBe(true)
    }
  })
})

describe('WslVmProvider start/stop ownership verification', () => {
  test('refuses to start or stop a same-named distro registered outside the managed directory', async () => {
    const root = await tempRoot()
    await mkdir(join(root, 'amesh-linux-1'), { recursive: true })
    // Legacy metadata forces the cleanup path; ownership must still be checked first.
    await writeFile(join(root, 'amesh-linux-1', 'meta.json'), managedMeta('amesh-linux-1'))
    const { calls, run } = recorder(call => {
      if (call.args[0] === '--version') return { stdout: 'ok' }
      if (call.args[0] === '--list') return { stdout: table('  amesh-linux-1   Running         2') }
      return { stdout: '' }
    })
    const context = { hubUrl: 'http://192.168.0.2:3890', pairToken: 'secret-pair-token-123456', scriptSha256: 'a'.repeat(64) }
    for (const lxssBasePath of [async () => undefined, async () => 'C:\\Other\\Vms\\amesh-linux-1']) {
      const provider = providerFor(root, run, lxssBasePath)
      const started = await provider.start('amesh-linux-1', context, () => undefined)
      expect(started.ok).toBe(false)
      expect(started.detail).toContain('BasePath')
      const stopped = await provider.stop('amesh-linux-1', () => undefined)
      expect(stopped.ok).toBe(false)
      expect(stopped.detail).toContain('BasePath')
    }
    expect(calls.some(call => call.args[0] === '-d')).toBe(false)
    expect(calls.some(call => call.args[0] === '--terminate')).toBe(false)
  })
})

describe('WslVmProvider cross-process lock serialisation', () => {
  test('runs four concurrent operations one at a time in one process', async () => {
    const root = await tempRoot()
    let active = 0
    let maxActive = 0
    const { run } = recorder(async call => {
      if (call.args[0] === '--version') return { stdout: 'ok' }
      if (call.args[0] === '--list') return { stdout: table('* Ubuntu   Running   2') }
      if (call.args[0] === '--export') {
        await writeFile(call.args[2]!, 'base-tar')
        return { stdout: '' }
      }
      if (call.args[0] === '--import') {
        active++
        maxActive = Math.max(maxActive, active)
        await delay(30)
        active--
        return { stdout: '' }
      }
      return { stdout: '' }
    })
    const provider = providerFor(root, run)
    const context = { hubUrl: 'http://192.168.0.2:3890', pairToken: 'secret-pair-token-123456' }
    const results = await Promise.all([1, 2, 3, 4].map(index =>
      provider.create({ name: `lab-${index}`, templateDistro: 'Ubuntu', autoStart: false }, context, () => undefined)))
    expect(results.every(result => result.ok)).toBe(true)
    expect(maxActive).toBe(1)
  })

  test.skipIf(process.platform !== 'win32')('reclaims the named-pipe lock immediately after the holder is killed', async () => {
    const root = await tempRoot()
    const marker = join(root, 'child.lock')
    const child = await spawnLockChild(root, marker)
    try {
      await waitForPath(marker).catch(error => { throw new Error(`${error.message}\n${child.stderr()}`) })
      const { run } = recorder(call => {
        if (call.args[0] === '--version') return { stdout: 'ok' }
        if (call.args[0] === '--list') return { stdout: table('* Ubuntu   Running   2') }
        return { stdout: '' }
      })
      const provider = providerFor(root, run, async name => join(root, name))
      let settled = false
      const pending = provider.create({ name: 'parent-vm', templateDistro: 'Ubuntu', autoStart: false },
        { hubUrl: 'http://192.168.0.2:3890', pairToken: 'secret-pair-token-123456' }, () => undefined)
        .then(result => { settled = true; return result })
      await delay(500)
      expect(settled).toBe(false)
      child.child.kill('SIGKILL')
      await child.exited
      const startedAt = Date.now()
      const result = await pending
      expect(result.ok).toBe(true)
      // The kernel drops the dead holder's pipe handle, so the retry loop wins quickly.
      expect(Date.now() - startedAt).toBeLessThan(5_000)
    } finally {
      await child.stop()
    }
  }, 40_000)

  test.skipIf(process.platform !== 'win32')('waits for a live holder to release the named-pipe lock', async () => {
    const root = await tempRoot()
    const marker = join(root, 'child.lock')
    const release = join(root, 'child.release')
    const child = await spawnLockChild(root, marker, release)
    try {
      await waitForPath(marker).catch(error => { throw new Error(`${error.message}\n${child.stderr()}`) })
      let parentEnteredAt = 0
      const { run } = recorder(call => {
        if (call.args[0] === '--version') return { stdout: 'ok' }
        if (call.args[0] === '--list') return { stdout: table('* Ubuntu   Running   2') }
        if (call.args[0] === '--import') parentEnteredAt = Date.now()
        return { stdout: '' }
      })
      const provider = providerFor(root, run, async name => join(root, name))
      const pending = provider.create({ name: 'parent-vm', templateDistro: 'Ubuntu', autoStart: false },
        { hubUrl: 'http://192.168.0.2:3890', pairToken: 'secret-pair-token-123456' }, () => undefined)
      await delay(600)
      expect(parentEnteredAt).toBe(0)
      const releasedAt = Date.now()
      await writeFile(release, 'go')
      const result = await pending
      expect(result.ok).toBe(true)
      expect(parentEnteredAt).toBeGreaterThanOrEqual(releasedAt)
      expect(await child.exited).toBe(0)
    } finally {
      await child.stop()
    }
  }, 40_000)
})

describe('WslVmProvider start/stop lifecycle locking', () => {
  test('serialises start() calls from two providers sharing the same root', async () => {
    const root = await tempRoot()
    await mkdir(join(root, 'amesh-linux-1'), { recursive: true })
    await writeFile(join(root, 'amesh-linux-1', 'meta.json'), managedMeta('amesh-linux-1', { identityCleaned: true }))
    let state = 'Stopped'
    let activeLists = 0
    let maxActiveLists = 0
    const { run } = recorder(async call => {
      if (call.args[0] === '--version') return { stdout: 'ok' }
      if (call.args[0] === '--list') {
        activeLists++
        maxActiveLists = Math.max(maxActiveLists, activeLists)
        await delay(40)
        activeLists--
        return { stdout: table(`  amesh-linux-1   ${state}         2`) }
      }
      if (call.args[0] === '-d') {
        state = 'Running'
        return { stdout: '' }
      }
      return { stdout: '' }
    })
    const context = { hubUrl: 'http://192.168.0.2:3890', pairToken: 'secret-pair-token-123456', scriptSha256: 'a'.repeat(64) }
    const first = providerFor(root, run, async name => join(root, name))
    const second = providerFor(root, run, async name => join(root, name))
    const results = await Promise.all([
      first.start('amesh-linux-1', context, () => undefined),
      second.start('amesh-linux-1', context, () => undefined),
    ])
    expect(results.every(result => result.ok)).toBe(true)
    expect(maxActiveLists).toBe(1)
  })
})

describe('WslVmProvider legacy and explicit clone cleanup', () => {
  test('unconditionally clears a clone explicitly marked identityCleaned: false', async () => {
    const root = await tempRoot()
    await mkdir(join(root, 'amesh-linux-1'), { recursive: true })
    await writeFile(join(root, 'amesh-linux-1', 'meta.json'), managedMeta('amesh-linux-1', { installedPacks: ['codex'], identityCleaned: false }))
    let state = 'Stopped'
    const { calls, run } = recorder(call => {
      if (call.args[0] === '--version') return { stdout: 'ok' }
      if (call.args[0] === '--list') return { stdout: table(`  amesh-linux-1   ${state}         2`) }
      if (call.args.includes('-c')) return { stdout: '' }
      if (call.args[0] === '-d') {
        state = 'Running'
        return { stdout: '' }
      }
      return { stdout: '' }
    })
    const result = await providerFor(root, run, async name => join(root, name)).start('amesh-linux-1',
      { hubUrl: 'http://192.168.0.2:3890', pairToken: 'secret-pair-token-123456', scriptSha256: 'a'.repeat(64) }, () => undefined)
    expect(result.ok).toBe(true)
    const cleanup = calls.find(call => call.args.includes('-c'))
    const script = String(cleanup?.args.at(-1))
    expect(script).toContain('rm -f')
    expect(script).toContain('/var/lib/agent-mesh/node-identity.json')
    expect(script).toContain('/root/.codex/auth.json')
    expect(cleanup?.request.env.AMESH_CLEAN_CUTOFF_MS).toBeUndefined()
    expect(JSON.parse(await readFile(join(root, 'amesh-linux-1', 'meta.json'), 'utf8')).identityCleaned).toBe(true)
  })

  test('legacy metadata deletes only identity files strictly before createdAt and then persists the marker', async () => {
    const root = await tempRoot()
    await mkdir(join(root, 'amesh-linux-1'), { recursive: true })
    const createdAt = '2026-01-02T03:04:05.000Z'
    await writeFile(join(root, 'amesh-linux-1', 'meta.json'), managedMeta('amesh-linux-1', { createdAt }))
    let state = 'Stopped'
    const { calls, run } = recorder(call => {
      if (call.args[0] === '--version') return { stdout: 'ok' }
      if (call.args[0] === '--list') return { stdout: table(`  amesh-linux-1   ${state}         2`) }
      if (call.args.includes('-c')) return { stdout: '' }
      if (call.args[0] === '-d') {
        state = 'Running'
        return { stdout: '' }
      }
      return { stdout: '' }
    })
    const result = await providerFor(root, run, async name => join(root, name)).start('amesh-linux-1',
      { hubUrl: 'http://192.168.0.2:3890', pairToken: 'secret-pair-token-123456', scriptSha256: 'a'.repeat(64) }, () => undefined)
    expect(result.ok).toBe(true)
    const cleanup = calls.find(call => call.args.includes('-c'))
    const script = String(cleanup?.args.at(-1))
    expect(script).toContain('CUTOFF_MS="$AMESH_CLEAN_CUTOFF_MS"')
    expect(script).toContain('MTIME_MS="$(date -r "$f" +%s%3N 2>/dev/null || true)"')
    expect(script).toContain('case "$MTIME_MS" in')
    expect(script).toContain('stat -c %Y "$f"')
    expect(script).toContain('if [ "$MTIME_MS" -lt "$CUTOFF_MS" ]; then rm -f "$f"; fi')
    expect(script.indexOf('if [ "$MTIME_MS" -lt "$CUTOFF_MS" ]')).toBeLessThan(script.indexOf('rm -f "$f"'))
    expect(cleanup?.request.env.AMESH_CLEAN_CUTOFF_MS).toBe(String(Date.parse(createdAt)))
    expect(cleanup?.request.env.WSLENV).toContain('AMESH_CLEAN_CUTOFF_MS/u')
    expect(JSON.parse(await readFile(join(root, 'amesh-linux-1', 'meta.json'), 'utf8')).identityCleaned).toBe(true)
  })

  test('millisecond cutoff keeps same-second guest identity and deletes only the older template file', async () => {
    const root = await tempRoot()
    await mkdir(join(root, 'amesh-linux-1'), { recursive: true })
    const createdAt = '2026-01-01T00:00:05.100Z'
    await writeFile(join(root, 'amesh-linux-1', 'meta.json'), managedMeta('amesh-linux-1', { createdAt }))
    let state = 'Stopped'
    const { calls, run } = recorder(call => {
      if (call.args[0] === '--version') return { stdout: 'ok' }
      if (call.args[0] === '--list') return { stdout: table(`  amesh-linux-1   ${state}         2`) }
      if (call.args.includes('-c')) return { stdout: '' }
      if (call.args[0] === '-d') {
        state = 'Running'
        return { stdout: '' }
      }
      return { stdout: '' }
    })
    const result = await providerFor(root, run, async name => join(root, name)).start('amesh-linux-1',
      { hubUrl: 'http://192.168.0.2:3890', pairToken: 'secret-pair-token-123456', scriptSha256: 'a'.repeat(64) }, () => undefined)
    expect(result.ok).toBe(true)
    const cleanup = calls.find(call => call.args.includes('-c'))
    const script = String(cleanup?.args.at(-1))
    const cutoff = Number(cleanup?.request.env.AMESH_CLEAN_CUTOFF_MS)
    // The full millisecond value reaches the guest, not a truncated second.
    expect(cutoff).toBe(Date.parse('2026-01-01T00:00:05.100Z'))
    expect(cleanup?.request.env.AMESH_CLEAN_CUTOFF).toBeUndefined()
    // Millisecond resolution with a strict `<`: a guest file written at
    // 05.900s survives while a template file from 05.050s is removed.
    expect(script).toContain('+%s%3N')
    expect(script).toContain('if [ "$MTIME_MS" -lt "$CUTOFF_MS" ]; then rm -f "$f"; fi')
    expect(script).not.toContain('-le "$CUTOFF"')
    const guestFileMs = Date.parse('2026-01-01T00:00:05.900Z')
    const templateFileMs = Date.parse('2026-01-01T00:00:05.050Z')
    expect(guestFileMs < cutoff).toBe(false)
    expect(templateFileMs < cutoff).toBe(true)
  })
})

describe('WslVmProvider leftover managed directories', () => {
  test('inspect lists a managed directory whose distro was already unregistered', async () => {
    const root = await tempRoot()
    await mkdir(join(root, 'amesh-leftover'), { recursive: true })
    await writeFile(join(root, 'amesh-leftover', 'meta.json'), managedMeta('amesh-leftover', { identityCleaned: true }))
    const { run } = recorder(call => {
      if (call.args[0] === '--version') return { stdout: 'ok' }
      if (call.args[0] === '--list') return { stdout: table('* Ubuntu   Running   2') }
      return { stdout: '' }
    })
    const env = await providerFor(root, run, async () => undefined).inspect()
    expect(env.vms).toEqual([expect.objectContaining({ name: 'amesh-leftover', label: 'leftover', state: 'stopped' })])
  })

  test('remove keeps meta.json when a disk entry fails, then succeeds on retry', async () => {
    const root = await tempRoot()
    const dir = join(root, 'amesh-linux-1')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'meta.json'), managedMeta('amesh-linux-1', { identityCleaned: true }))
    await writeFile(join(dir, 'ext4.vhdx'), 'locked-disk')
    const { run } = recorder(call => {
      if (call.args[0] === '--version') return { stdout: 'ok' }
      if (call.args[0] === '--list') return { stdout: table('* Ubuntu   Running   2') }
      return { stdout: '' }
    })
    const provider = providerFor(root, run, async () => undefined)
    let failDisk = true
    const internal = provider as unknown as { removeManagedEntry: (path: string) => Promise<void> }
    const original = internal.removeManagedEntry.bind(provider)
    internal.removeManagedEntry = async path => {
      if (failDisk && path.endsWith('ext4.vhdx')) throw new Error('EBUSY: vhdx is locked')
      await original(path)
    }
    const first = await provider.remove('amesh-linux-1', () => undefined)
    expect(first.ok).toBe(false)
    expect(first.detail).toContain('受管目录清理失败')
    expect(await readdir(dir)).toContain('meta.json')
    failDisk = false
    const second = await provider.remove('amesh-linux-1', () => undefined)
    expect(second.ok).toBe(true)
    expect(second.detail).toContain('已删除并释放磁盘')
    await expect(stat(dir)).rejects.toThrow()
  })

  test('a busy directory rename keeps meta.json visible and a retry still completes', async () => {
    const root = await tempRoot()
    const dir = join(root, 'amesh-linux-1')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'meta.json'), managedMeta('amesh-linux-1', { identityCleaned: true }))
    await writeFile(join(dir, 'ext4.vhdx'), 'locked-disk')
    const { run } = recorder(call => {
      if (call.args[0] === '--version') return { stdout: 'ok' }
      if (call.args[0] === '--list') return { stdout: table('* Ubuntu   Running   2') }
      return { stdout: '' }
    })
    const provider = providerFor(root, run, async () => undefined)
    let busyOnce = true
    const internal = provider as unknown as { renameManagedDir: (dir: string, staging: string) => Promise<void> }
    const original = internal.renameManagedDir.bind(provider)
    internal.renameManagedDir = async (source, staging) => {
      if (busyOnce) {
        busyOnce = false
        throw Object.assign(new Error('EBUSY: directory is in use'), { code: 'EBUSY' })
      }
      await original(source, staging)
    }
    const first = await provider.remove('amesh-linux-1', () => undefined)
    expect(first.ok).toBe(false)
    expect(first.detail).toContain('受管目录清理失败')
    // The rename failed before meta.json was touched, so the card stays visible
    // and resolveManagedDir() still accepts a retry.
    expect(await readdir(dir)).toContain('meta.json')
    const env = await provider.inspect()
    expect(env.vms).toEqual([expect.objectContaining({ name: 'amesh-linux-1', state: 'stopped' })])
    const second = await provider.remove('amesh-linux-1', () => undefined)
    expect(second.ok).toBe(true)
    expect(second.detail).toContain('已删除并释放磁盘')
    await expect(stat(dir)).rejects.toThrow()
    expect((await readdir(root)).some(name => name.startsWith('.deleting-'))).toBe(false)
  })

  test('inspect never sweeps an unrelated .deleting-* directory without valid factory metadata', async () => {
    const root = await tempRoot()
    const unrelated = join(root, '.deleting-user-backup')
    await mkdir(unrelated, { recursive: true })
    await writeFile(join(unrelated, 'keep.txt'), 'important')
    const { run } = recorder(call => {
      if (call.args[0] === '--version') return { stdout: 'ok' }
      if (call.args[0] === '--list') return { stdout: table('* Ubuntu   Running   2') }
      return { stdout: '' }
    })
    await providerFor(root, run, async () => undefined).inspect()
    expect(await readdir(unrelated)).toContain('keep.txt')
  })

  test('inspect never creates a missing managed root', async () => {
    const base = await tempRoot()
    const root = join(base, 'missing-root')
    const { run } = recorder(call => {
      if (call.args[0] === '--version') return { stdout: 'ok' }
      if (call.args[0] === '--list') return { stdout: table('* Ubuntu   Running   2') }
      return { stdout: '' }
    })
    const env = await providerFor(root, run, async () => undefined).inspect()
    expect(env.freeDiskGb).toBeTypeOf('number')
    await expect(stat(root)).rejects.toThrow()
  })

  test('inspect keeps a valid interrupted .deleting-* directory untouched', async () => {
    const root = await tempRoot()
    const staging = join(root, '.deleting-amesh-linux-1-interrupted')
    await mkdir(staging, { recursive: true })
    await writeFile(join(staging, 'meta.json'), managedMeta('amesh-linux-1', { identityCleaned: true }))
    await writeFile(join(staging, 'ext4.vhdx'), 'locked-disk')
    const { run } = recorder(call => {
      if (call.args[0] === '--version') return { stdout: 'ok' }
      if (call.args[0] === '--list') return { stdout: table('* Ubuntu   Running   2') }
      return { stdout: '' }
    })
    const env = await providerFor(root, run, async () => undefined).inspect()
    expect(env.freeDiskGb).toBeTypeOf('number')
    expect(await readdir(staging)).toEqual(expect.arrayContaining(['meta.json', 'ext4.vhdx']))
  })

  test('verifies CJK Windows BasePath via Base64 PowerShell registry lookup without codepage garbling', async () => {
    const baseRoot = await tempRoot()
    const root = join(baseRoot, '用户目录', 'AgentMesh', 'vms')
    const dir = join(root, 'amesh-cjk-1')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'meta.json'), managedMeta('amesh-cjk-1', { identityCleaned: true }))
    const encodedBasePath = Buffer.from(dir, 'utf8').toString('base64')
    const { calls, run } = recorder(call => {
      if (call.file === 'powershell.exe') return { stdout: encodedBasePath }
      if (call.args[0] === '--version') return { stdout: 'ok' }
      if (call.args[0] === '--list') return { stdout: table('  amesh-cjk-1   Stopped   2') }
      return { stdout: '' }
    })
    const provider = new WslVmProvider({ root, run, platform: 'win32', systemProxy: async () => undefined })
    const result = await provider.stop('amesh-cjk-1', () => undefined)
    expect(result.ok).toBe(true)
    expect(calls.some(call => call.file === 'powershell.exe' && call.args.includes('-Command'))).toBe(true)
  })

  test('drops unreachable host loopback proxy instead of injecting a dead WSL gateway proxy', async () => {
    const root = await tempRoot()
    const dir = join(root, 'amesh-proxy-1')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'meta.json'), managedMeta('amesh-proxy-1', { identityCleaned: true }))
    let state = 'Stopped'
    const { calls, run } = recorder(call => {
      if (call.args[0] === '--version') return { stdout: 'ok' }
      if (call.args[0] === '--list') return { stdout: table(`  amesh-proxy-1   ${state}   2`) }
      if (call.args.includes('ip') && call.args.includes('route')) return { stdout: 'default via 172.22.96.1 dev eth0\n' }
      if (call.args.some(arg => arg.includes('/dev/tcp/'))) throw new Error('Connection refused')
      if (call.args.includes('-s')) { state = 'Running'; return { stdout: '' } }
      return { stdout: '' }
    })
    const provider = new WslVmProvider({
      root, run, platform: 'win32',
      lxssBasePath: async name => join(root, name),
      systemProxy: async () => ({ httpProxy: 'http://127.0.0.1:7897', httpsProxy: 'http://127.0.0.1:7897', noProxy: [] }),
    })
    const result = await provider.start('amesh-proxy-1', {
      hubUrl: 'http://192.168.0.108:3890', pairToken: 'pair-token-123456', scriptSha256: 'a'.repeat(64),
    }, () => undefined)
    expect(result.ok).toBe(true)
    const startCall = calls.find(call => call.args.includes('-s'))!
    expect(startCall.request.env.AMESH_PROXY_URL).toBeUndefined()
  })
})

describe('WslVmProvider log redaction across the 16 KiB boundary', () => {
  test('keeps a token that straddles the flush boundary from leaking any fragment', async () => {
    const root = await tempRoot()
    await mkdir(join(root, 'amesh-linux-1'), { recursive: true })
    await writeFile(join(root, 'amesh-linux-1', 'meta.json'), managedMeta('amesh-linux-1', { identityCleaned: true }))
    const token = 'tok3n-ABCDEFGH-0123456789-secret-value'
    let state = 'Stopped'
    const messages: string[] = []
    const { run } = recorder(call => {
      if (call.args[0] === '--version') return { stdout: 'ok' }
      if (call.args[0] === '--list') return { stdout: table(`  amesh-linux-1   ${state}         2`) }
      if (call.args[0] === '-d') {
        state = 'Running'
        const prefix = 'a'.repeat(16_400)
        call.request.onStdout?.(`${prefix}${token.slice(0, 10)}`)
        call.request.onStdout?.(`${token.slice(10)}${'b'.repeat(300)}\n`)
        return { stdout: '' }
      }
      return { stdout: '' }
    })
    const result = await providerFor(root, run, async name => join(root, name)).start('amesh-linux-1',
      { hubUrl: 'http://192.168.0.2:3890', pairToken: token, scriptSha256: 'a'.repeat(64) }, message => messages.push(message))
    expect(result.ok).toBe(true)
    const joined = messages.join('\n')
    expect(joined).toContain('***')
    expect(joined).not.toContain(token)
    expect(joined).not.toContain(token.slice(0, 10))
    expect(joined).not.toContain(token.slice(10))
  })
})

function fakeKeepalive() {
  let exitHandler: (() => void) | undefined
  const child = {
    exitCode: null as number | null,
    killed: false,
    once(event: string, handler: () => void) {
      if (event === 'exit') exitHandler = handler
      return child
    },
    unref() { return child },
    kill() {
      child.killed = true
      child.exitCode = 0
      exitHandler?.()
      return true
    },
  }
  return child as unknown as ChildProcess
}

describe('WslVmProvider keepalive lifecycle', () => {
  test('inspect is read-only even for a running managed VM', async () => {
    const root = await tempRoot()
    await mkdir(join(root, 'amesh-linux-1'), { recursive: true })
    await writeFile(join(root, 'amesh-linux-1', 'meta.json'), managedMeta('amesh-linux-1', { identityCleaned: true }))
    const { calls, run } = recorder(call => {
      if (call.args[0] === '--version') return { stdout: 'ok' }
      if (call.args[0] === '--list') return { stdout: table('  amesh-linux-1   Running         2') }
      return { stdout: '' }
    })
    const spawned: Array<{ file: string; args: string[]; options: Record<string, unknown> }> = []
    const before = process.listenerCount('exit')
    const provider = new WslVmProvider({
      root, run, platform: 'win32', systemProxy: async () => undefined,
      lxssBasePath: async name => join(root, name),
      spawnKeepalive: (file, args, options) => {
        spawned.push({ file, args, options: options as Record<string, unknown> })
        return fakeKeepalive()
      },
    })
    const env = await provider.inspect()
    expect(env.vms).toMatchObject([{ name: 'amesh-linux-1', state: 'running' }])
    expect(spawned).toEqual([])
    expect(calls.some(call => call.args[0] === '-d')).toBe(false)
    expect(process.listenerCount('exit')).toBe(before)
  })

  test('start creates one non-detached keepalive and dispose releases it', async () => {
    const root = await tempRoot()
    await mkdir(join(root, 'amesh-linux-1'), { recursive: true })
    await writeFile(join(root, 'amesh-linux-1', 'meta.json'), managedMeta('amesh-linux-1', { identityCleaned: true }))
    let state = 'Stopped'
    const { run } = recorder(call => {
      if (call.args[0] === '--version') return { stdout: 'ok' }
      if (call.args[0] === '--list') return { stdout: table(`  amesh-linux-1   ${state}         2`) }
      if (call.args[0] === '-d') {
        state = 'Running'
        return { stdout: '' }
      }
      return { stdout: '' }
    })
    const spawned: Array<{ args: string[]; options: Record<string, unknown> }> = []
    const children: ChildProcess[] = []
    const before = process.listenerCount('exit')
    const provider = new WslVmProvider({
      root, run, platform: 'win32', systemProxy: async () => undefined,
      lxssBasePath: async name => join(root, name),
      spawnKeepalive: (_file, args, options) => {
        spawned.push({ args, options: options as Record<string, unknown> })
        const child = fakeKeepalive()
        children.push(child)
        return child
      },
    })
    const context = { hubUrl: 'http://192.168.0.2:3890', pairToken: 'secret-pair-token-123456', scriptSha256: 'a'.repeat(64) }
    try {
      expect((await provider.start('amesh-linux-1', context, () => undefined)).ok).toBe(true)
      expect((await provider.start('amesh-linux-1', context, () => undefined)).ok).toBe(true)
      expect(spawned).toHaveLength(1)
      expect(spawned[0]?.args).toEqual(['-d', 'amesh-linux-1', '-u', 'root', '--', 'sleep', 'infinity'])
      expect(spawned[0]?.options.detached).toBe(false)
      expect(process.listenerCount('exit')).toBe(before + 1)
    } finally {
      provider.dispose()
    }
    expect(children).toHaveLength(1)
    expect((children[0] as unknown as { killed: boolean }).killed).toBe(true)
    expect(process.listenerCount('exit')).toBe(before)
  })
})

describe('NodeAgent lifecycle integration with the VM provider', () => {
  test('stop disposes the VM provider after operations settle', async () => {
    let disposed = 0
    const provider: VmProvider = {
      engine: 'wsl2',
      inspect: async () => ({ engine: 'wsl2', supported: true, wslInstalled: true, templateDistros: [], baseImageCached: false, vms: [] }),
      setup: async () => ({ ok: true }),
      create: async () => ({ ok: true }),
      start: async () => ({ ok: true }),
      stop: async () => ({ ok: true }),
      remove: async () => ({ ok: true }),
      dispose: () => { disposed++ },
    }
    const agent = new NodeAgentClient({
      id: 'dispose-host', nodeKey: 'dispose-node-key', pairToken: 'dispose-pair-token-123456',
      adapters: new Map(), vmProvider: provider, enablePeerBeacon: false, rescanIntervalMs: 0,
    })
    await agent.stop()
    expect(disposed).toBe(1)
  })
})
