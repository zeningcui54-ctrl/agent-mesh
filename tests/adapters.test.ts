import type { execFile, ExecFileOptions } from 'node:child_process'
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, test, vi } from 'vitest'
import type { AgentAccount, LoginEvent, TurnEvent, TurnRequest } from '@agent-mesh/shared'
import { AntigravityAdapter, CodeBuddyAdapter, CodexAdapter, CursorAdapter, agyStream, createAdapters, INSTALLABLE_PROVIDERS, openSystemBrowser, resolveNodeRuntime, spawnCli } from '@agent-mesh/node-agent'
import type { CliOptions } from '../packages/node-agent/src/spawn-cli.js'
import { extractOAuthRelay, loginLine } from '../packages/node-agent/src/adapters/adapter.js'
import { OpenCodeAdapter } from '../packages/node-agent/src/adapters/opencode.js'
import { fetchOpenAiModels } from '../packages/node-agent/src/adapters/model-discovery.js'
import { structuredStream } from '../packages/node-agent/src/adapters/structured-cli.js'

const dirs: string[] = []
const tempDir = async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-mesh-adapter-test-'))
  dirs.push(dir)
  return dir
}
afterEach(async () => { await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))) })

const startServer = async (handler: (request: IncomingMessage, response: ServerResponse) => void) => {
  const server = createServer(handler)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const stop = async () => {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
  return { server, base, stop }
}

const account = (overrides: Partial<AgentAccount> = {}): AgentAccount => ({
  id: 'account', hostId: 'node', name: 'test-account', provider: 'codex', sandboxMode: 'read-only',
  useDefaultHome: true, authStatus: 'unknown', createdAt: new Date().toISOString(), ...overrides,
})
const output = (stdout = '', code = 0, stderr = '') => ({ stdout, code, stderr })

const authorization = (redirect: string) => {
  const url = new URL('https://auth.example.test/authorize')
  url.searchParams.set('redirect_uri', redirect)
  return url.href
}

test('opens HTTPS and exact loopback HTTP using platform commands with separate argv', async () => {
  const launch = vi.fn((_command: string, _args: string[], _options: ExecFileOptions, done: (error: Error | null) => void) => done(null))
  const url = 'https://auth.openai.com/authorize?client_id=fixture&state=sample'
  expect(await openSystemBrowser(url, launch as unknown as typeof execFile, 'win32')).toEqual({ ok: true })
  expect(await openSystemBrowser('http://localhost:1455/result', launch as unknown as typeof execFile, 'darwin')).toEqual({ ok: true })
  expect(await openSystemBrowser('http://127.0.0.1:1455/result', launch as unknown as typeof execFile, 'linux')).toEqual({ ok: true })
  expect(launch.mock.calls.map(([command, args]) => [command, args])).toEqual([
    ['rundll32.exe', ['url.dll,FileProtocolHandler', url]],
    ['open', ['http://localhost:1455/result']],
    ['xdg-open', ['http://127.0.0.1:1455/result']],
  ])
  expect(launch.mock.calls[0]?.[2]).toMatchObject({ windowsHide: true })
  expect(launch.mock.calls.every(([, , options]) => !options.shell)).toBe(true)
})

test('rejects unsafe browser URLs before a process can be launched', async () => {
  const launch = vi.fn()
  for (const url of [
    'file:///C:/a', 'javascript:alert(1)', 'ms-msdt:/id', 'http://example.test/auth',
    'http://localhost.example.test/auth', 'http://127.1/auth', 'https://user:pass@example.test',
    'https://@example.test', 'https://auth.example.test/a\r\nb', 'https://auth.example.test/\u0085',
    'https://auth.example.test/?access_token=fixture',
  ]) {
    expect(await openSystemBrowser(url, launch as unknown as typeof execFile)).toMatchObject({ ok: false })
  }
  expect(launch).not.toHaveBeenCalled()
})

test('extracts HTTPS authorization links with explicitly registered loopback callbacks', () => {
  for (const host of ['localhost', '127.0.0.1']) {
    const url = authorization(`http://${host}:1455/auth/callback`)
    expect(extractOAuthRelay(`Open (\u001b[32m${url}\u001b[0m).`)).toEqual({ url, port: 1455, callbackPath: '/auth/callback' })
  }
  for (const target of ['http://localhost:80/auth/callback', 'http://127.0.0.1:65536/callback', 'http://localhost/cb',
    'http://localhost.example.test:1455/cb', 'http://192.168.0.9:1455/cb', 'https://127.0.0.1:1455/cb', 'http://localhost:1455//other']) {
    expect(extractOAuthRelay(authorization(target))).toBeUndefined()
  }
  const emit = vi.fn()
  const line = loginLine(emit)
  const url = authorization('http://localhost:1455/auth/callback')
  line('Starting local login server on http://localhost:1455.')
  line(url); line(url)
  expect(emit.mock.calls).toEqual([[{ type: 'callback_relay', url, port: 1455, callbackPath: '/auth/callback' }]])
})

describe('adapter registry and Codex', () => {
  test('registers all eleven supported non-disabled providers', () => {
    expect([...createAdapters().keys()]).toEqual(['codex', 'antigravity', 'gemini', 'opencode', 'codebuddy', 'qwen', 'kimi', 'copilot', 'cursor', 'openai-compat', 'custom-cli'])
    expect(createAdapters().has(['cl', 'au', 'de'].join('') as never)).toBe(false)
  })

  test('reports a missing working directory before spawning the CLI', async () => {
    const { spawnCli } = await import('../packages/node-agent/src/spawn-cli.js')
    const result = spawnCli(process.execPath, ['-v'], { cwd: join(await tempDir(), 'does-not-exist') })
    await expect(result).rejects.toThrow('工作目录在当前主机上不存在')
    await expect(result).rejects.not.toThrow('ENOENT')
  })

  test('resolves a real Node runtime so packaged Electron never starts a second GUI instance', async () => {
    const env = { ...process.env }
    expect(await resolveNodeRuntime(env)).toEqual({ executable: process.execPath, env })

    const dir = await tempDir()
    const fakeNode = join(dir, process.platform === 'win32' ? 'node.exe' : 'node')
    await writeFile(fakeNode, '')
    const pathKey = Object.keys(env).find(name => name.toLowerCase() === 'path') ?? 'Path'
    Object.defineProperty(process.versions, 'electron', { configurable: true, value: '45.5.0' })
    try {
      const found = await resolveNodeRuntime({ ...env, [pathKey]: `${dir};${env[pathKey] ?? ''}` })
      expect(found.executable).toBe(fakeNode)
      expect(found.env.ELECTRON_RUN_AS_NODE).toBeUndefined()

      const missing = await resolveNodeRuntime({ ...env, [pathKey]: await tempDir() })
      expect(missing.executable).toBe(process.execPath)
      expect(missing.env.ELECTRON_RUN_AS_NODE).toBe('1')
    } finally {
      delete (process.versions as { electron?: string }).electron
    }
  })

  test('detects Antigravity, recognizes Gemini quota, and filters disabled model names', async () => {
    const disabled = ['cl', 'au', 'de'].join('') + '-opus-5'
    const launch = vi.fn(async (_command: string, args: string[]) => {
      if (args.includes('--version')) return output('1.5.18\n')
      if (args.includes('models')) {
        return output(`gemini-4-neon-high\tGemini 4 Neon (High)\ngemini-3.8-flash-high\tGemini 3.8 Flash (High)\n${disabled}\tDisabled\n`, 0, 'Fetching available models...\n')
      }
      return output('', 1)
    })
    const adapter = new AntigravityAdapter(launch, async () => 'agy')
    expect(await adapter.detect()).toMatchObject({ provider: 'antigravity', installed: true, version: '1.5.18' })
    const auth = await adapter.checkAuth(account({ provider: 'antigravity' }))
    expect(auth).toMatchObject({ status: 'logged_in' })
    expect(auth.detail).toContain('已登录')
    expect(auth.detail).not.toContain(disabled)
    expect(await new AntigravityAdapter(async () => output('Fetching available models...\n'), async () => 'agy')
      .checkAuth(account({ provider: 'antigravity' }))).toMatchObject({ status: 'not_logged_in' })
  })

  test('streams the Antigravity prompt through stdin instead of letting -p consume a flag', async () => {
    const launch = vi.fn(async (_command: string, args: string[], options?: CliOptions) => {
      expect(args).toEqual([
        '--input-format', 'stream-json', '--output-format', 'stream-json',
        '--settings', JSON.stringify({ permissions: { deny: ['command()', 'command(*)', 'edit()', 'write()'] } }),
      ])
      expect(args).not.toContain('-p')
      expect(args).not.toContain('--print')
      expect(options?.input).toBe(`${JSON.stringify({ event: 'user', message: { content: 'Reply with exactly OK. Do not use tools.' } })}\n`)
      for (const frame of [
        { event: 'init', conversation_id: 'agy-thread' },
        { event: 'step_update', step_update: { conversation_id: 'agy-thread', step_index: 0, state: 'DONE', step_type: 'user_input' } },
        { event: 'step_update', step_update: { conversation_id: 'agy-thread', step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'OK' } },
        { event: 'step_update', step_update: { conversation_id: 'agy-thread', step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: '\n' } },
        { event: 'result', result: { conversation_id: 'agy-thread', status: 'SUCCESS', response: 'OK\n' } },
      ]) options?.stdout?.(JSON.stringify(frame))
      return output()
    })
    const events: TurnEvent[] = []
    const result = await new AntigravityAdapter(launch, async () => 'agy').runTurn({
      id: 'agy-turn', account: account({ provider: 'antigravity' }), prompt: 'Reply with exactly OK. Do not use tools.',
    }, event => events.push(event))
    expect(result).toEqual({ status: 'completed', content: 'OK\n', threadId: 'agy-thread' })
    expect(events).toContainEqual({ type: 'thread', threadId: 'agy-thread' })
    expect(events.filter(event => event.type === 'text')).toEqual([{ type: 'text', delta: 'OK' }, { type: 'text', delta: '\n' }])
  })

  test('allows Antigravity workspace-write commands inside the sandbox', async () => {
    const launch = vi.fn(async (_command: string, args: string[], options?: CliOptions) => {
      expect(args).toEqual([
        '--input-format', 'stream-json', '--output-format', 'stream-json',
        '--mode', 'accept-edits', '--sandbox',
        '--settings', JSON.stringify({ permissions: { allow: ['command()', 'command(*)'] } }),
      ])
      options?.stdout?.(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'done' } }))
      return output()
    })
    const result = await new AntigravityAdapter(launch, async () => 'agy').runTurn({
      id: 'agy-write', account: account({ provider: 'antigravity', sandboxMode: 'workspace-write', cwd: await tempDir() }),
      prompt: 'Run the workspace tests.',
    }, () => {})
    expect(launch).toHaveBeenCalledTimes(1)
    expect(result).toMatchObject({ status: 'completed', content: 'done' })
  })

  test('passes the configured reasoning effort to Antigravity', async () => {
    const launch = vi.fn(async (_command: string, _args: string[], options?: CliOptions) => {
      options?.stdout?.(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'done' } }))
      return output()
    })
    const result = await new AntigravityAdapter(launch, async () => 'agy').runTurn({
      id: 'agy-effort', account: account({ provider: 'antigravity', reasoningEffort: 'high' }), prompt: 'hello',
    }, () => {})
    expect(result.status).toBe('completed')
    expect(launch).toHaveBeenCalledTimes(1)
    expect(launch.mock.calls[0]?.[1].slice(-2)).toEqual(['--effort', 'high'])
  })

  test('resumes an Antigravity conversation with --conversation and parses agy errors', async () => {
    const launch = vi.fn(async (_command: string, args: string[], options?: CliOptions) => {
      expect(args).toEqual([
        '--input-format', 'stream-json', '--output-format', 'stream-json',
        '--settings', JSON.stringify({ permissions: { deny: ['command()', 'command(*)', 'edit()', 'write()'] } }),
        '--conversation', 'agy-old',
      ])
      expect(options?.input).toContain('"event":"user"')
      options?.stdout?.(JSON.stringify({ event: 'init', conversation_id: 'agy-old' }))
      options?.stdout?.(JSON.stringify({ event: 'result', result: { conversation_id: 'agy-old', status: 'ERROR', response: '', error: 'conversation not found' } }))
      return output()
    })
    const events: TurnEvent[] = []
    const result = await new AntigravityAdapter(launch, async () => 'agy').runTurn({
      id: 'agy-resume', account: account({ provider: 'antigravity' }), threadId: 'agy-old', prompt: 'continue',
    }, event => events.push(event))
    expect(result.status).toBe('error')
    expect(result.error).toBe('conversation not found')
    expect(events).toContainEqual({ type: 'error', message: 'conversation not found' })
  })

  test('parses Antigravity step updates and result frames directly', () => {
    const events: TurnEvent[] = []
    const parser = agyStream(event => events.push(event))
    parser.read('non-JSON log line')
    parser.read(JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'c1', step_type: 'tool', state: 'DONE', tool_name: 'read_file' } }))
    parser.read(JSON.stringify({ event: 'result', result: { conversation_id: 'c1', status: 'SUCCESS', response: 'done' } }))
    expect(parser.result()).toEqual({ content: 'done', threadId: 'c1', error: undefined, lastLog: 'non-JSON log line' })
    expect(events).toContainEqual({ type: 'tool', phase: 'completed', name: 'read_file' })
  })

  test('reports denied Antigravity tools when a successful result has no text', () => {
    const events: TurnEvent[] = []
    const parser = agyStream(event => events.push(event))
    parser.read(JSON.stringify({
      event: 'result',
      result: {
        status: 'SUCCESS',
        response: '',
        denied_actions: [
          { action: 'command(git status)', display_name: 'run_command' },
          { action: 'write()' },
        ],
      },
    }))
    const message = '无头模式拒绝了以下工具权限：run_command、write()'
    expect(parser.result()).toMatchObject({ content: '', error: message })
    expect(events).toEqual([{ type: 'error', message }])
  })

  test('rejects disabled Antigravity model prefixes before launching', async () => {
    const launch = vi.fn(async () => output())
    const result = await new AntigravityAdapter(launch, async () => 'agy').runTurn({
      id: 'antigravity-disabled', account: account({ provider: 'antigravity', model: ['cl', 'au', 'de'].join('') + '-sonnet-5' }), prompt: 'hello',
    }, () => {})
    expect(result.status).toBe('error')
    expect(result.error).toContain('禁用')
    expect(launch).not.toHaveBeenCalled()
  })

  test('reports allowed Codex models from the account cache in priority order', async () => {
    const { writeFile } = await import('node:fs/promises')
    const { join } = await import('node:path')
    const profileDir = await tempDir()
    const disabledVendor = ['anthro', 'pic'].join('')
    const disabledFamily = ['cl', 'au', 'de'].join('')
    await writeFile(join(profileDir, 'models_cache.json'), JSON.stringify({
      models: [
        { slug: 'gpt-6.1-terra', visibility: 'list' },
        { slug: 'gpt-6.2-astra', visibility: 'list', priority: 20 },
        { slug: 'gpt-6.2-sol', visibility: 'list', priority: 30 },
        { slug: 'gpt-6.2-sol', visibility: 'list', priority: 10 },
        { slug: 'gpt-6-sol', visibility: 'hide', priority: 1 },
        { slug: 'gpt-6-luna', visibility: 'list', supported_in_api: false, priority: 2 },
        { slug: `${disabledVendor}-model`, visibility: 'list', priority: 3 },
        { slug: `${disabledFamily}-model`, visibility: 'list', priority: 4 },
        { slug: 42, visibility: 'list', priority: 5 },
      ],
    }))

    const launch = vi.fn(async () => output('Logged in using ChatGPT', 0))
    const result = await new CodexAdapter(launch).checkAuth(account({ profileDir, useDefaultHome: false }))

    expect(result.status).toBe('logged_in')
    expect(result.availableModels).toEqual(['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-terra'])
  })

  test('uses CODEX_HOME only for the isolated slot and rechecks device login', async () => {
    const profileDir = await tempDir()
    const isolated = account({ profileDir, useDefaultHome: false })
    const launch = vi.fn(async (_command, args: string[], options?: CliOptions) => {
      if (args.includes('--device-auth')) {
        options?.stdout?.('Go to https://auth.example.com/device')
        options?.stderr?.('Enter code ABCD-2345 to continue')
        return output()
      }
      return output(options?.env?.CODEX_HOME === profileDir ? 'Logged in using ChatGPT' : 'Not logged in', 0)
    })
    const adapter = new CodexAdapter(launch)
    expect((await adapter.checkAuth(account({ profileDir }))).status).toBe('not_logged_in')
    expect(launch.mock.calls[0]?.[2]?.env).toBe(process.env)
    const events: LoginEvent[] = []
    expect((await adapter.startLogin(isolated, event => events.push(event))).status).toBe('logged_in')
    expect(launch.mock.calls.slice(1).map(call => call[2]?.env?.CODEX_HOME)).toEqual([profileDir, profileDir])
    expect(events).toContainEqual({ type: 'verification', url: 'https://auth.example.com/device', code: 'ABCD-2345' })
  })

  test('logs out in the configured Codex slot and logs in again only after logout is confirmed', async () => {
    const profileDir = await tempDir()
    const isolated = account({ profileDir, useDefaultHome: false })
    let loggedIn = true
    const launch = vi.fn(async (_command: string, args: string[], _options?: CliOptions) => {
      if (args[0] === 'logout') loggedIn = false
      if (args[1] === '--device-auth') loggedIn = true
      return output(loggedIn ? 'Logged in using ChatGPT' : 'Not logged in')
    })
    const adapter = new CodexAdapter(launch)
    expect(await adapter.logout(isolated)).toEqual({ status: 'not_logged_in' })
    expect(launch.mock.calls.map(([, args]) => args)).toEqual([['logout'], ['login', 'status']])
    launch.mockClear()
    const emit = vi.fn()
    expect((await adapter.startLogin(isolated, emit, undefined, { relogin: true, method: 'device' })).status).toBe('logged_in')
    expect(launch.mock.calls.map(([, args]) => args)).toEqual([['logout'], ['login', 'status'], ['login', '--device-auth'], ['login', 'status']])
    expect(launch.mock.calls.every(([, , options]) => options?.env?.CODEX_HOME === profileDir)).toBe(true)
    expect(emit).toHaveBeenCalledWith({ type: 'progress', message: '已注销原账号，正在发起新账号授权…' })
  })

  test('starts Codex browser login without device flags and emits the callback before confirming authorization', async () => {
    const url = authorization('http://localhost:1455/auth/callback')
    const launch = vi.fn(async (_command: string, args: string[], options?: CliOptions) => {
      if (args.length === 1) options?.stdout?.(url)
      return output('Logged in using ChatGPT')
    })
    const emit = vi.fn()
    expect((await new CodexAdapter(launch).startLogin(account(), emit, undefined, { method: 'browser' })).status).toBe('logged_in')
    expect(launch.mock.calls.map(([, args]) => args)).toEqual([['login'], ['login', 'status']])
    expect(launch.mock.calls[0]?.[2]?.env).toMatchObject({ BROWSER: 'echo', NO_BROWSER: '1' })
    expect(emit).toHaveBeenCalledWith({ type: 'callback_relay', url, port: 1455, callbackPath: '/auth/callback' })
  })

  test('opens the target browser once per remote Codex authorization and keeps the callback on that host', async () => {
    const url = authorization('http://localhost:1455/auth/callback')
    const open = vi.fn(async () => ({ ok: true }))
    let loggedIn = true
    const launch = vi.fn(async (_command: string, args: string[], options?: CliOptions) => {
      if (args[0] === 'logout') loggedIn = false
      if (args.join(' ') === 'login') {
        options?.stdout?.('Starting local login server on http://localhost:1455.')
        options?.stdout?.(url)
        options?.stderr?.(url)
        loggedIn = true
      }
      return output(loggedIn ? 'Logged in using ChatGPT' : 'Not logged in')
    })
    vi.stubEnv('BROWSER', 'echo')
    vi.stubEnv('NO_BROWSER', '1')
    try {
      const events: LoginEvent[] = []
      const adapter = new CodexAdapter(launch, open)
      expect(await adapter.startLogin(account(), event => events.push(event), undefined, { method: 'remote_browser', relogin: true }))
        .toMatchObject({ status: 'logged_in' })
      expect(launch.mock.calls.map(([, args]) => args)).toEqual([['logout'], ['login', 'status'], ['login'], ['login', 'status']])
      expect(launch.mock.calls[2]?.[2]?.env?.NO_BROWSER).toBeUndefined()
      expect(launch.mock.calls[2]?.[2]?.env?.BROWSER).toBeUndefined()
      expect(open).toHaveBeenCalledExactlyOnceWith(url)
      expect(events.filter(event => event.type === 'verification')).toEqual([{ type: 'verification', url, code: undefined }])
      expect(events.some(event => event.type === 'callback_relay')).toBe(false)
      expect(events).toContainEqual({ type: 'progress', message: '已在目标主机拉起浏览器，请在目标主机完成账号授权…' })
    } finally { vi.unstubAllEnvs() }
  })

  test('passes the configured reasoning effort to Codex exec and exec resume', async () => {
    const launch = vi.fn(async (_command: string, _args: string[]) => output())
    const adapter = new CodexAdapter(launch)
    const configured = account({ provider: 'codex', reasoningEffort: 'xhigh' })
    for (const threadId of [undefined, 'f121aeb0-2086-4321-9872-737c88c25172']) {
      const result = await adapter.runTurn({ id: 'codex-effort', account: configured, threadId, prompt: 'hello' }, () => {})
      expect(result.status).toBe('completed')
    }
    expect(launch).toHaveBeenCalledTimes(2)
    for (const [, args] of launch.mock.calls) {
      const separator = args.indexOf('--')
      expect(args.slice(separator - 2, separator)).toEqual(['-c', 'model_reasoning_effort=xhigh'])
    }
  })

  test('streams JSONL tools and text, prefers the -o reply, and cleans up its temp file', async () => {
    const cwd = await tempDir()
    let path = ''
    const launch = vi.fn(async (_command, args: string[], options?: CliOptions) => {
      path = args[args.indexOf('-o') + 1]!
      const lines = [
        'non-JSON preamble',
        JSON.stringify({ type: 'thread.started', thread_id: 'session-example' }),
        JSON.stringify({ type: 'item.started', item: { id: 'tool', type: 'command_execution', command: 'test' } }),
        JSON.stringify({ type: 'item.completed', item: { id: 'tool', type: 'command_execution', command: 'test' } }),
        JSON.stringify({ type: 'agent_message.delta', item_id: 'msg', delta: '你好' }),
        JSON.stringify({ type: 'item.completed', item: { id: 'msg', type: 'agent_message', text: '你好，世界' } }),
      ]
      for (const line of lines) options?.stdout?.(line)
      await writeFile(path, '输出文件中的最终答复\n', 'utf8')
      return output()
    })
    const adapter = new CodexAdapter(launch)
    const events: TurnEvent[] = []
    const request: TurnRequest = { id: 'turn', account: account({ cwd, model: 'test-model', sandboxMode: 'workspace-write' }), prompt: '把这段中文交给 stdin' }
    expect(await adapter.runTurn(request, event => events.push(event))).toEqual({ status: 'completed', content: '输出文件中的最终答复', threadId: 'session-example' })
    expect(launch.mock.calls[0]?.[1]).toEqual(['exec', '--json', '--skip-git-repo-check', '-s', 'workspace-write', '-o', path, '-m', 'test-model', '-C', cwd, '--', '-'])
    expect(launch.mock.calls[0]?.[2]).toMatchObject({ input: request.prompt, cwd })
    expect(events).toEqual([
      { type: 'thread', threadId: 'session-example' },
      { type: 'tool', phase: 'started', name: 'command_execution', detail: 'test' },
      { type: 'tool', phase: 'completed', name: 'command_execution', detail: 'test' },
      { type: 'text', delta: '你好' }, { type: 'text', delta: '，世界' },
    ])
    await expect(access(path)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  test('extracts a Codex account email and plan from the id_token claims without exposing the token', async () => {
    const home = await tempDir()
    const payload = { email: 'dev@example.com', 'https://api.openai.com/auth': { chatgpt_plan_type: 'plus' } }
    const token = `header.${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')}.signature`
    await writeFile(join(home, 'auth.json'), JSON.stringify({ tokens: { id_token: token, access_token: 'never-read' } }), 'utf8')
    const launch = vi.fn(async () => output('Logged in using ChatGPT'))
    const auth = await new CodexAdapter(launch).checkAuth(account({ profileDir: home, useDefaultHome: false }))
    expect(auth).toMatchObject({ status: 'logged_in', accountLabel: 'dev@example.com · Plus' })
    expect(auth.accountLabel).not.toContain(token)
    expect(auth.accountLabel).not.toMatch(/header|signature|never-read/u)
  })

  test('recognizes a config.toml custom model_provider with a ready env_key without exposing the key', async () => {
    const home = await tempDir()
    await writeFile(join(home, 'config.toml'), [
      'model_provider = "openkodo"',
      '',
      '[model_providers.openkodo]',
      'name = "OpenKodo"',
      // Loopback discard port: model discovery fails fast instead of reaching the internet.
      'base_url = "http://127.0.0.1:1/v1"',
      'env_key = "OPENKODO_API_KEY"',
      '',
      '[model_providers.other]',
      'env_key = "OTHER_API_KEY"',
    ].join('\n'), 'utf8')
    const fixtureKey = 'fixture-custom-provider-value'
    vi.stubEnv('OPENKODO_API_KEY', fixtureKey)
    try {
      const launch = vi.fn(async () => output('Not logged in'))
      const auth = await new CodexAdapter(launch).checkAuth(account({ profileDir: home, useDefaultHome: false }))
      expect(auth).toEqual({
        status: 'api_key_ready',
        detail: 'Codex custom provider (OpenKodo) API key detected via OPENKODO_API_KEY',
        accountLabel: 'OpenKodo API Key',
      })
      expect(`${auth.detail}${auth.accountLabel}`).not.toContain(fixtureKey)
      expect(launch).not.toHaveBeenCalled()
    } finally { vi.unstubAllEnvs() }
  })

  test('reports a missing custom provider env_key and ignores comments in config.toml', async () => {
    const home = await tempDir()
    await writeFile(join(home, 'config.toml'), [
      '# model_provider = "ignored"',
      'model_provider = "openkodo"',
      '',
      '[model_providers."openkodo"]',
      'env_key = "OPENKODO_API_KEY"',
    ].join('\n'), 'utf8')
    vi.stubEnv('OPENKODO_API_KEY', '')
    try {
      const launch = vi.fn(async () => output('Logged in using ChatGPT'))
      expect(await new CodexAdapter(launch).checkAuth(account({ profileDir: home, useDefaultHome: false }))).toEqual({
        status: 'not_logged_in',
        detail: 'Codex custom provider (openkodo) requires environment variable OPENKODO_API_KEY',
      })
      expect(launch).not.toHaveBeenCalled()
    } finally { vi.unstubAllEnvs() }
  })

  test('treats an explicit Cursor "Not logged in" as unauthenticated even when credentials exist', async () => {
    const home = await tempDir()
    await writeFile(join(home, 'auth.json'), '{}', 'utf8')
    const unauthenticated = new CursorAdapter(async () => output('Not logged in. Run cursor-agent login.', 1))
    const denied = await unauthenticated.checkAuth(account({ provider: 'cursor', profileDir: home, useDefaultHome: false }))
    expect(denied).toMatchObject({ status: 'not_logged_in' })
    expect(denied.accountLabel).toBeUndefined()

    const authenticated = new CursorAdapter(async () => output('Logged in as dev@example.com (Pro)'))
    const allowed = await authenticated.checkAuth(account({ provider: 'cursor' }))
    expect(allowed).toMatchObject({ status: 'logged_in', accountLabel: 'dev@example.com' })
  })

  test('retries a failed resume once with the full prompt and ignores its stale output', async () => {
    const launch = vi.fn(async (_command, args: string[], options?: CliOptions) => {
      const path = args[args.indexOf('-o') + 1]!
      if (args[1] === 'resume') {
        await writeFile(path, 'stale output')
        return output('', 1, 'Missing thread')
      }
      options?.stdout?.('{"type":"thread.started","thread_id":"new"}')
      options?.stdout?.('{"type":"item.completed","item":{"id":"answer","type":"agent_message","text":"JSONL reply"}}')
      return output()
    })
    const events: TurnEvent[] = []
    const result = await new CodexAdapter(launch).runTurn({
      id: 'test', account: account(), threadId: 'lost', prompt: 'incremental', fallbackPrompt: 'full transcript',
    }, event => events.push(event))
    expect(result).toEqual({ status: 'completed', content: 'JSONL reply', threadId: 'new' })
    expect(launch.mock.calls.map(call => call[2]?.input)).toEqual(['incremental', 'full transcript'])
    expect(launch.mock.calls[0]?.[1]).toContain('sandbox_mode=read-only')
    expect(events[0]).toEqual({ type: 'reset' })
  })
})

describe('CodeBuddy adapter and installer allowlist', () => {
  test('keeps the global API key out of isolated slots and runs concurrent turns through the configured CLI', async () => {
    const profileDir = join(await tempDir(), 'slot')
    vi.stubEnv('CODEBUDDY_API_KEY', 'global-key')
    try {
      expect(await new CodeBuddyAdapter().checkAuth(account({ provider: 'codebuddy' }))).toMatchObject({ status: 'api_key_ready' })
      expect(await new CodeBuddyAdapter().checkAuth(account({ provider: 'codebuddy', useDefaultHome: false, profileDir }))).toMatchObject({ status: 'not_logged_in' })
    } finally { vi.unstubAllEnvs() }

    const cli = join(await tempDir(), 'codebuddy-cli.mjs')
    await writeFile(cli, [
      "const args = process.argv.slice(2)",
      "if (args.includes('--version')) { console.log('9.9.9'); process.exit(0) }",
      "let input = ''",
      "process.stdin.setEncoding('utf8')",
      "process.stdin.on('data', chunk => input += chunk)",
      "process.stdin.on('end', () => {",
      "  const session = args.includes('--resume') ? 'resumed-thread' : 'fresh-thread'",
      "  console.log(JSON.stringify({ type: 'assistant', session_id: session, message: { content: [{ type: 'text', text: 're:' + input.trim() }] } }))",
      "  console.log(JSON.stringify({ type: 'result', result: 're:' + input.trim(), session_id: session, is_error: false }))",
      "})",
    ].join('\n'))
    vi.stubEnv('CODEBUDDY_CLI_PATH', cli)
    try {
      const adapter = new CodeBuddyAdapter()
      const runs = await Promise.all([
        adapter.runTurn({ id: 'cb-1', account: account({ provider: 'codebuddy' }), prompt: 'ping' }, () => {}),
        adapter.runTurn({ id: 'cb-2', account: account({ provider: 'codebuddy' }), prompt: 'pong' }, () => {}),
      ])
      expect(runs.map(run => [run.status, run.content, run.threadId])).toEqual([
        ['completed', 're:ping', 'fresh-thread'], ['completed', 're:pong', 'fresh-thread'],
      ])
      expect((adapter as unknown as { command: string }).command).toBe('codebuddy')
    } finally { vi.unstubAllEnvs() }
  })

  test('retries a stale CodeBuddy session with the full fallback prompt', async () => {
    const cli = join(await tempDir(), 'codebuddy-lost.mjs')
    await writeFile(cli, [
      "const args = process.argv.slice(2)",
      "if (args.includes('--version')) { console.log('9.9.9'); process.exit(0) }",
      "let input = ''",
      "process.stdin.setEncoding('utf8')",
      "process.stdin.on('data', chunk => input += chunk)",
      "process.stdin.on('end', () => {",
      "  const index = args.indexOf('--resume')",
      "  if (index !== -1 && args[index + 1] === 'lost') {",
      "    console.log(JSON.stringify({ type: 'error', error: 'No conversation found with session ID: lost' }))",
      "    return",
      "  }",
      "  const session = index === -1 ? 'fresh-thread' : 'resumed-thread'",
      "  console.log(JSON.stringify({ type: 'assistant', session_id: session, message: { content: [{ type: 'text', text: 're:' + input.trim() }] } }))",
      "  console.log(JSON.stringify({ type: 'result', result: 're:' + input.trim(), session_id: session, is_error: false }))",
      "})",
    ].join('\n'))
    vi.stubEnv('CODEBUDDY_CLI_PATH', cli)
    try {
      const events: TurnEvent[] = []
      const result = await new CodeBuddyAdapter().runTurn({
        id: 'stale', account: account({ provider: 'codebuddy' }), threadId: 'lost', prompt: 'incremental', fallbackPrompt: 'full transcript',
      }, event => events.push(event))
      expect(result).toEqual({ status: 'completed', content: 're:full transcript', threadId: 'fresh-thread' })
      expect(events.some(event => event.type === 'reset')).toBe(true)
    } finally { vi.unstubAllEnvs() }
  })

  test('parses CodeBuddy assistant, tool, and session frames without duplicate tool starts', () => {
    const events: TurnEvent[] = []
    const parser = structuredStream(event => events.push(event))
    for (const frame of [
      { type: 'system', subtype: 'init', session_id: 'cb-thread' },
      { type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'tool_use', id: 'call-1', name: 'Read' } } },
      { type: 'assistant', session_id: 'cb-thread', message: { content: [{ type: 'thinking', thinking: 'plan' }, { type: 'tool_use', id: 'call-1', name: 'Read' }] } },
      { type: 'user', session_id: 'cb-thread', message: { content: [{ type: 'tool_result', tool_use_id: 'call-1' }] } },
      { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'pong' } } },
      { type: 'assistant', message: { content: [{ type: 'text', text: 'pong' }] } },
      { type: 'result', result: 'pong', session_id: 'cb-thread', is_error: false },
    ]) parser.read(JSON.stringify(frame))
    expect(parser.result()).toMatchObject({ threadId: 'cb-thread', content: 'pong' })
    expect(events).toEqual([
      { type: 'thread', threadId: 'cb-thread' },
      { type: 'tool', phase: 'started', name: 'Read' },
      { type: 'tool', phase: 'completed', name: 'Read' },
      { type: 'text', delta: 'pong' },
    ])
  })

  test('surfaces structured CodeBuddy error results', () => {
    const events: TurnEvent[] = []
    const parser = structuredStream(event => events.push(event))
    parser.read(JSON.stringify({ type: 'assistant', session_id: 'cb', message: { content: [{ type: 'text', text: 'Authentication required.' }] } }))
    parser.read(JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, session_id: 'cb', errors: ['Authentication required. Please use /login command to sign in to your account'] }))
    expect(parser.result()).toMatchObject({ error: 'Authentication required. Please use /login command to sign in to your account' })
    expect(events).toContainEqual({ type: 'error', message: 'Authentication required. Please use /login command to sign in to your account' })
  })

  test('reports a ready CodeBuddy API key without launching the CLI', async () => {
    vi.stubEnv('CODEBUDDY_API_KEY', 'test-key')
    try {
      expect(await new CodeBuddyAdapter().checkAuth(account({ provider: 'codebuddy' }))).toMatchObject({ status: 'api_key_ready' })
    } finally { vi.unstubAllEnvs() }
    expect(await new CodeBuddyAdapter().checkAuth(account({ provider: 'codebuddy', apiConfig: { baseUrl: '', apiKey: 'saved-key' } }))).toMatchObject({ status: 'api_key_ready' })
    vi.stubEnv('MESH_CODEBUDDY_KEY', 'env-key')
    try {
      expect(await new CodeBuddyAdapter().checkAuth(account({ provider: 'codebuddy', apiConfig: { baseUrl: '', apiKeyEnv: 'MESH_CODEBUDDY_KEY' } }))).toMatchObject({ status: 'api_key_ready' })
    } finally { vi.unstubAllEnvs() }
  })

  test('allowlists only official installable CLIs', () => {
    const installable = Object.keys(INSTALLABLE_PROVIDERS)
    expect(installable).toEqual(expect.arrayContaining(['codex', 'opencode', 'codebuddy', 'gemini', 'qwen', 'copilot', 'kimi']))
    expect(installable).not.toContain(['cl', 'au', 'de'].join(''))
    for (const [key, spec] of Object.entries(INSTALLABLE_PROVIDERS)) expect(spec?.provider).toBe(key)
  })

  test('rejects a disabled OpenCode auth prefix without launching', async () => {
    const events: LoginEvent[] = []
    const result = await new OpenCodeAdapter().startLogin(account({ provider: 'opencode', model: `${['anthro', 'pic'].join('')}/example-model` }), event => events.push(event))
    expect(result.status).toBe('not_logged_in')
    expect(result.detail).toContain('禁用')
    expect(events).toEqual([{ type: 'progress', message: expect.stringContaining('禁用') }])
  })

  test('recognizes the OpenCode Console stored subscription without a credentials count', async () => {
    const launch = vi.fn(async () => output('\u001b[32mOpenCode Console  Personal                    stored\u001b[0m'))
    const adapter = new OpenCodeAdapter(launch, async () => 'opencode')
    expect(await adapter.checkAuth(account({ provider: 'opencode' }))).toMatchObject({
      status: 'logged_in', accountLabel: 'OpenCode Console · Personal',
    })
    expect(launch).toHaveBeenCalledWith('opencode', ['auth', 'list'], expect.any(Object))
    launch.mockResolvedValueOnce(output(`${['Anthro', 'pic'].join('')}  Personal  stored\n1 credentials`))
    expect(await adapter.checkAuth(account({ provider: 'opencode' }))).toMatchObject({ status: 'not_logged_in' })
    launch.mockResolvedValueOnce(output('OpenCode Console  Personal  stored', 1))
    expect(await adapter.checkAuth(account({ provider: 'opencode' }))).toMatchObject({ status: 'unknown' })
  })
})

describe('real subprocess and SSE transport', () => {
  test('parses Qwen partial messages without duplicating the completed text', () => {
    const events: TurnEvent[] = []
    const parser = structuredStream(event => events.push(event))
    for (const frame of [
      { type: 'system', subtype: 'init', session_id: 'qwen-thread' },
      { type: 'stream_event', event: { type: 'message_start' } },
      { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '第一' } } },
      { type: 'assistant', message: { content: [{ type: 'text', text: '第一条' }] } },
      { type: 'result', result: '第一条' },
    ]) parser.read(JSON.stringify(frame))
    expect(parser.result()).toMatchObject({ threadId: 'qwen-thread', content: '第一条' })
    expect(events).toEqual([
      { type: 'thread', threadId: 'qwen-thread' }, { type: 'text', delta: '第一' }, { type: 'text', delta: '条' },
    ])
  })

  test('executes a Windows npm shim with UTF-8 stdin and literal arguments', async ({ skip }) => {
    if (process.platform !== 'win32') { skip(); return }
    const dir = await mkdtemp(join(tmpdir(), 'agent-mesh-命令行-'))
    dirs.push(dir)
    const shim = join(dir, 'shim.cmd')
    await writeFile(join(dir, 'entry.js'), 'process.stdin.setEncoding("utf8"); let data=""; process.stdin.on("data", x=>data+=x); process.stdin.on("end", ()=>console.log(JSON.stringify([process.argv[2],data])));')
    await writeFile(shim, '@echo off\r\nset "dp0=%~dp0"\r\nset "_prog=node"\r\n"%_prog%" "%dp0%\\entry.js" %*\r\n')
    const value = 'spaces 中文 & percent% ^ "quotes"'
    const prompt = '第一行\n第二行 🎉'
    const lines: string[] = []
    const env = { ...process.env }
    const path = Object.keys(env).find(name => name.toLowerCase() === 'path') ?? 'Path'
    env[path] = `${dir};${env[path] ?? ''}`
    const result = await spawnCli('shim', [value], { env, input: prompt, stdout: line => lines.push(line) })
    expect(result.code).toBe(0)
    expect(JSON.parse(lines[0]!)).toEqual([value, prompt])
  })

  test('launches a regular Windows batch wrapper only with safe arguments', async ({ skip }) => {
    if (process.platform !== 'win32') { skip(); return }
    const dir = await tempDir()
    const batch = join(dir, 'plain wrapper.cmd')
    await writeFile(batch, '@echo off\r\necho %~1\r\n')
    expect(await spawnCli(batch, ['literal words'])).toMatchObject({ code: 0, stdout: 'literal words\r\n' })
    await expect(spawnCli(batch, ['literal & second command'])).rejects.toThrow('cannot safely be passed')
  })

  test('aborts the subprocess and its descendant', async () => {
    const controller = new AbortController()
    let descendant = 0
    const script = 'const c=require("node:child_process").spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{stdio:"ignore"}); console.log(c.pid); setInterval(()=>{},1000);'
    const pending = spawnCli(process.execPath, ['-e', script], {
      signal: controller.signal, stdout: line => { descendant = Number(line); controller.abort() },
    })
    const watchdog = setTimeout(() => controller.abort(), 3_000)
    try {
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
      expect(descendant).toBeGreaterThan(0)
      if (process.platform === 'win32') await expect.poll(() => {
        try { process.kill(descendant, 0); return true } catch { return false }
      }).toBe(false)
    } finally { clearTimeout(watchdog); controller.abort() }
  })

  test('replaces custom CLI templates and passes request through stdin', async () => {
    const cwd = await tempDir()
    const adapter = createAdapters().get('custom-cli')!
    const result = await adapter.runTurn({
      id: 'custom', prompt: '中文', account: account({ provider: 'custom-cli', model: 'mesh-model', cwd, customCliConfig: {
        command: process.execPath, env: { CUSTOM_CWD: '{{cwd}}' }, args: ['-e', 'process.stdin.on("data", d=>console.log(process.argv[1], process.env.CUSTOM_CWD, process.env.AGENT_MESH_SANDBOX_MODE, d.toString()))', '{{model}}'],
      } }),
    }, () => {})
    expect(result).toEqual({ status: 'completed', content: `mesh-model ${cwd} read-only 中文` })
  })

  test('consumes chunked SSE and aborts a pending HTTP turn', async () => {
    const seen: Array<{ model: string; messages: { content: string }[] }> = []
    const server = createServer(async (request, response) => {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(chunk)
      seen.push(JSON.parse(Buffer.concat(chunks).toString()))
      expect(request.url).toBe('/v1/chat/completions')
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      if (seen.length === 3) {
        response.end([
          'data: {"choices":[{"delta":{"reasoning_content":"先检查"}}]}',
          'data: {"choices":[{"delta":{"reasoning":"上下文"}}]}',
          'data: {"choices":[{"delta":{"content":"最终答复"}}]}',
          'data: [DONE]',
          '',
        ].join('\n\n'))
        return
      }
      response.write('data: {"choices":[{"delta":{"content":"你')
      response.write('好"}}]}\r\n\r\n')
      if (seen.length === 1) response.end('data: {"choices":[{"delta":{"content":"世界"}}]}\n\ndata: [DONE]\n\n')
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const provider = createAdapters().get('openai-compat')!
    const api = account({ provider: 'openai-compat', model: 'mesh-model', apiConfig: { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/` } })
    try {
      const events: TurnEvent[] = []
      expect(await provider.runTurn({ id: 'normal', account: api, prompt: 'increment', fallbackPrompt: 'full' }, event => events.push(event))).toEqual({ status: 'completed', content: '你好世界' })
      expect(events).toEqual([{ type: 'text', delta: '你好' }, { type: 'text', delta: '世界' }])
      expect(seen[0]).toMatchObject({ model: 'mesh-model', messages: [{ content: 'full' }] })
      expect(await provider.runTurn({ id: 'abort', account: api, prompt: 'stop' }, () => provider.abort('abort'))).toEqual({ status: 'aborted', content: '' })

      const reasoningEvents: TurnEvent[] = []
      expect(await provider.runTurn({ id: 'reasoning', account: api, prompt: 'answer' }, event => reasoningEvents.push(event))).toEqual({ status: 'completed', content: '最终答复' })
      expect(reasoningEvents).toEqual([
        { type: 'log', message: '思考：先检查上下文' },
        { type: 'text', delta: '最终答复' },
      ])
    } finally {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })
})

describe('live model discovery', () => {
  const disabled = ['cl', 'au', 'de'].join('') + '-opus-5'
  const detail = (label: string) => `Codex custom provider (${label}) API key detected via OPENKODO_API_KEY`

  test('discovers filtered models from an OpenAI-compatible /v1/models endpoint', async () => {
    const authorization: Array<string | undefined> = []
    const { base, stop } = await startServer((request, response) => {
      authorization.push(request.headers.authorization)
      expect(request.url).toBe('/v1/models')
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ data: [
        { id: 'glm-4.5' }, { id: 'deepseek-chat' }, { id: 'gpt-5' }, { id: disabled },
        { id: '  deepseek-chat  ' }, { id: 'bad\u0000model' }, { id: 7 }, {},
      ] }))
    })
    const key = 'fixture-live-model-key'
    try {
      const auth = await createAdapters().get('openai-compat')!.checkAuth(account({
        provider: 'openai-compat', model: 'deepseek-chat', apiConfig: { baseUrl: `${base}/v1/`, apiKey: key },
      }))
      expect(auth).toEqual({ status: 'api_key_ready', availableModels: ['deepseek-chat', 'glm-4.5', 'gpt-5'] })
      expect(JSON.stringify(auth)).not.toContain(key)
      expect(authorization).toEqual([`Bearer ${key}`])
    } finally { await stop() }
  })

  test('discovers models for a Codex custom provider without exposing the key', async () => {
    const { base, stop } = await startServer((request, response) => {
      expect(request.url).toBe('/v1/models')
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ data: [{ id: 'gpt-5-codex' }, { id: disabled }, { id: 'glm-4.5' }] }))
    })
    const home = await tempDir()
    await writeFile(join(home, 'config.toml'), [
      'model_provider = "openkodo"',
      '',
      '[model_providers.openkodo]',
      'name = "OpenKodo"',
      `base_url = "${base}/v1"`,
      'env_key = "OPENKODO_API_KEY"',
    ].join('\n'), 'utf8')
    const fixtureKey = 'fixture-codex-live-key'
    vi.stubEnv('OPENKODO_API_KEY', fixtureKey)
    try {
      const launch = vi.fn(async () => output('Not logged in'))
      const auth = await new CodexAdapter(launch).checkAuth(account({ profileDir: home, useDefaultHome: false }))
      expect(auth).toEqual({ status: 'api_key_ready', detail: detail('OpenKodo'), accountLabel: 'OpenKodo API Key',
        availableModels: ['glm-4.5', 'gpt-5-codex'] })
      expect(JSON.stringify(auth)).not.toContain(fixtureKey)
      expect(launch).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllEnvs()
      await stop()
    }
  })

  test('degrades to api_key_ready when model discovery fails, times out, or drops the connection', async () => {
    const failing = await startServer((_request, response) => { response.writeHead(500); response.end('unavailable') })
    const flaky = await startServer(request => { request.socket.destroy() })
    const home = await tempDir()
    await writeFile(join(home, 'config.toml'), [
      'model_provider = "openkodo"',
      '',
      '[model_providers.openkodo]',
      'name = "OpenKodo"',
      `base_url = "${failing.base}/v1"`,
      'env_key = "OPENKODO_API_KEY"',
    ].join('\n'), 'utf8')
    vi.stubEnv('OPENKODO_API_KEY', 'fixture-failing-key')
    try {
      const auth = await new CodexAdapter(vi.fn()).checkAuth(account({ profileDir: home, useDefaultHome: false }))
      expect(auth).toEqual({ status: 'api_key_ready', detail: detail('OpenKodo'), accountLabel: 'OpenKodo API Key' })
      expect(auth.availableModels).toBeUndefined()

      const api = account({ provider: 'openai-compat', apiConfig: { baseUrl: `${flaky.base}/v1`, apiKey: 'fixture-flaky-key' } })
      expect(await createAdapters().get('openai-compat')!.checkAuth(api)).toEqual({ status: 'api_key_ready' })

      const aborted = new AbortController()
      aborted.abort()
      expect(await fetchOpenAiModels(`${failing.base}/v1`, undefined, aborted.signal)).toBeUndefined()
      expect(await fetchOpenAiModels(`${failing.base}/v1`)).toBeUndefined()
    } finally {
      vi.unstubAllEnvs()
      await failing.stop()
      await flaky.stop()
    }
  })
})
