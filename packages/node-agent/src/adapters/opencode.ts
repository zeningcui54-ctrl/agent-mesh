import { access, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { AgentAccount, AuthResult, DetectedProvider, LoginOptions, TurnRequest } from '@agent-mesh/shared'
import { resolveWindowsCommand, spawnCli } from '../spawn-cli.js'
import { joinLabel, safeIdentity } from './account-label.js'
import { browserLoginEnv, detectCli, loginLine, logoutForRelogin, prepareProfile, type LoginEmitter, type TurnEmitter } from './adapter.js'
import { StructuredCliAdapter } from './structured-cli.js'

const identityProvider = /^(opencode|openai|google|deepseek|moonshot|zhipu|github-copilot|xai|groq|mistral|azure)\b/iu
const disabledProvider = new RegExp([['anthro', 'pic'].join(''), ['cl', 'au', 'de'].join('')].join('|'), 'iu')

function parseOpenCodeAuth(code: number | null, output: string): AuthResult {
  if (code !== 0) return { status: 'unknown', detail: 'OpenCode could not list configured credentials' }
  const lines = output.replace(/\u001b\[[0-?]*[ -/]*[@-~]/gu, '').split(/\r?\n/u)
    .map(line => line.replace(/^[\s│┃┆┊]+|[\s│┃┆┊]+$/gu, '')).filter(Boolean)
  const allowed = lines.filter(line => !disabledProvider.test(line))
  const result = allowed.join('\n')
  const consoleRow = allowed.find(line => /\bOpenCode Console\b/iu.test(line))
  const stored = allowed.find(line => /\bstored\b/iu.test(line))
  const subscription = consoleRow?.match(/\bOpenCode Console\b\s+([A-Za-z][A-Za-z ]{0,24}?)(?=\s{2,}|\s+stored\b|$)/iu)?.[1]
  const publicPlan = subscription && /^(?:personal|free|plus|pro|team|business|enterprise|go|zen)$/iu.test(subscription.trim()) ? subscription.trim() : undefined
  const provider = allowed.map(line => identityProvider.exec(line)?.[1]).find(Boolean)
  const accountLabel = consoleRow ? joinLabel('OpenCode Console', publicPlan) : safeIdentity(provider, 60)
  if (stored || consoleRow || (/\b[1-9]\d*\s+credentials?\b/iu.test(result) && (allowed.length === lines.length || provider))) {
    return { status: 'logged_in', detail: 'OpenCode subscription / credentials found on the node', accountLabel }
  }
  if (/\b[1-9]\d*\s+environment variables?\b/iu.test(result) && (allowed.length === lines.length || provider)) {
    return { status: 'api_key_ready', detail: 'OpenCode environment credentials detected', accountLabel }
  }
  if (/\b0\s+credentials?\b|no credentials|no authenticated integrations/iu.test(result) || allowed.length !== lines.length) {
    return { status: 'not_logged_in', detail: '尚未登录 OpenCode 订阅或第三方提供商' }
  }
  return { status: 'unknown' }
}

async function desktopCli() {
  const root = process.env.APPDATA && join(process.env.APPDATA, 'ai.opencode.desktop', 'cli')
  if (!root) return undefined
  const entries = await readdir(root, { withFileTypes: true }).catch(() => [])
  const dirs = entries.filter(entry => entry.isDirectory()).map(entry => entry.name)
  const ranked = await Promise.all(dirs.map(async name => ({ name, mtime: await stat(join(root, name)).then(info => info.mtimeMs, () => 0) })))
  for (const { name } of ranked.sort((a, b) => b.mtime - a.mtime)) {
    const candidate = join(root, name, 'opencode-cli.exe')
    if (await access(candidate).then(() => true, () => false)) return candidate
  }
  return undefined
}

async function openCodeCommand() {
  if (process.platform === 'win32') {
    for (const name of ['opencode', 'opencode-cli']) {
      const found = await resolveWindowsCommand(name, process.env)
      if (found !== name) return found
    }
    // OpenCode Desktop bundles its CLI outside PATH.
    const bundled = await desktopCli()
    if (bundled) return bundled
  }
  return 'opencode'
}

async function openCodeEnv(account: AgentAccount) {
  const profile = await prepareProfile(account)
  if (!profile) return { ...process.env }
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const name of Object.keys(env)) if (/(?:API_KEY|AUTH_TOKEN|ACCESS_TOKEN)$/iu.test(name)) delete env[name]
  for (const name of ['config', 'data', 'cache', 'state']) env[`XDG_${name.toUpperCase()}_HOME`] = join(profile, name)
  return env
}

export class OpenCodeAdapter extends StructuredCliAdapter {
  readonly provider = 'opencode'
  private resolved?: string
  constructor(private readonly launch = spawnCli, private readonly resolve = openCodeCommand) { super('opencode', launch) }

  private async target() {
    if (this.resolved) return this.resolved
    const command = await this.resolve()
    if (command !== 'opencode') this.resolved = command
    return command
  }

  async detect(): Promise<DetectedProvider> {
    return detectCli(this.provider, await this.target(), this.launch)
  }

  async checkAuth(account: AgentAccount, signal = AbortSignal.timeout(15_000)): Promise<AuthResult> {
    try {
      const { code, stdout, stderr } = await this.launch(await this.target(), ['auth', 'list'], { env: await openCodeEnv(account), signal })
      return parseOpenCodeAuth(code, `${stdout}\n${stderr}`)
    } catch {
      return { status: 'unknown', detail: 'OpenCode is unavailable or could not list credentials' }
    }
  }

  async logout(account: AgentAccount, signal = AbortSignal.timeout(15_000)): Promise<AuthResult> {
    const target = await this.target()
    const env = await openCodeEnv(account)
    const help = await this.launch(target, ['auth', 'logout', '--help'], { env, signal }).catch(() => undefined)
    const args = ['auth', 'logout']
    const consoleLabel = /^OpenCode Console · ([A-Za-z][A-Za-z ]{0,24})$/u.exec(account.accountLabel ?? '')?.[1]
    if (help?.stdout.includes('<credential>') && consoleLabel) args.push('OpenCode Console', consoleLabel)
    const result = await this.launch(target, args, { env, signal }).catch(() => undefined)
    const status = await this.checkAuth(account, signal)
    return result?.code === 0 || status.status === 'not_logged_in' ? status : { ...status, detail: 'OpenCode 未确认注销，当前状态以检查结果为准。' }
  }

  async startLogin(account: AgentAccount, emit: LoginEmitter, signal?: AbortSignal, options?: LoginOptions) {
    const method = options?.method
    const line = loginLine(emit, { method, signal })
    const prefix = account.model?.includes('/') ? account.model.split('/')[0]!.trim().toLowerCase() : 'opencode'
    if (disabledProvider.test(prefix)) {
      const detail = '已按配置策略禁用该厂商，请选择 OpenCode 官方订阅、OpenAI、Google、DeepSeek、Kimi、智谱等提供商。'
      emit({ type: 'progress', message: detail })
      return { status: 'not_logged_in' as const, detail }
    }
    if (options?.relogin) {
      const failure = await logoutForRelogin(() => this.logout(account, signal), emit)
      if (failure) return failure
    }
    const target = await this.target()
    const env = browserLoginEnv(await openCodeEnv(account), method)
    const help = await this.launch(target, ['auth', 'login', '--help'], { env, signal }).catch(() => undefined)
    const args = ['auth', 'login', ...(help?.stdout.includes('<target>') ? [prefix || 'opencode'] : ['--provider', prefix || 'opencode'])]
    emit({ type: 'progress', message: `正在启动 OpenCode 授权登录（提供商：${prefix || 'opencode'}）…` })
    const result = await this.launch(target, args, { env, signal, stdout: line, stderr: line })
    await line.waitForBrowser()
    if (result.code !== 0) return this.localLogin(account, emit, `On the node, run opencode auth login --provider ${prefix || 'opencode'} (or opencode auth login) with the account XDG directories.`, signal)
    return this.checkAuth(account, signal)
  }

  protected async run(request: TurnRequest, emit: TurnEmitter, signal: AbortSignal) {
    const { account } = request
    if (account.model && disabledProvider.test(account.model)) throw new Error('OpenCode model provider is disabled')
    const env = await openCodeEnv(account)
    const permission = {
      '*': 'deny', read: 'allow', glob: 'allow', grep: 'allow', list: 'allow',
      edit: account.sandboxMode === 'workspace-write' ? 'allow' : 'deny', external_directory: 'deny',
    }
    env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ permission, agent: { build: { permission } } })
    const args = ['run', '--format', 'json', '--agent', 'build', '--pure']
    if (account.model) args.push('--model', account.model)
    if (request.threadId) args.push('--session', request.threadId)
    return this.execute(request, emit, signal, args, env, request.prompt, undefined, await this.target())
  }
}
