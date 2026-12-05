import { join, resolve } from 'node:path'
import type { AgentAccount, AuthResult, DetectedProvider, TurnRequest } from '@agent-mesh/shared'
import { resolveNodeRuntime, spawnCli } from '../spawn-cli.js'
import { jsonRecord, readJsonFile, safeIdentity } from './account-label.js'
import type { LoginEmitter, TurnEmitter } from './adapter.js'
import { credentialFile, keyStatus, slotEnv, StructuredCliAdapter } from './structured-cli.js'

const keys = ['CODEBUDDY_API_KEY', 'CODEBUDDY_AUTH_TOKEN']
const commands = ['codebuddy', 'cbc']
const identityFiles = ['user-state.json', 'account.json', 'profile.json', 'config.json', 'settings.json']

async function codebuddyIdentity(roots: string[]) {
  for (const root of roots) {
    for (const file of identityFiles) {
      const data = await readJsonFile(join(root, file))
      if (!data) continue
      const nested = jsonRecord(data.user) ?? jsonRecord(data.account) ?? jsonRecord(data.profile)
      const uin = typeof data.uin === 'number' ? String(data.uin) : data.uin
      for (const value of [data.email, data.username, data.nickname, data.displayName, uin,
        nested?.email, nested?.username, nested?.nickname, nested?.displayName]) {
        const label = safeIdentity(value, 100)
        if (label) return label
      }
    }
  }
  return undefined
}

interface LaunchTarget { command: string; prefix: string[]; env?: NodeJS.ProcessEnv; source?: 'env' }

export class CodeBuddyAdapter extends StructuredCliAdapter {
  readonly provider = 'codebuddy'
  private preferred?: LaunchTarget

  constructor(private readonly launch = spawnCli) { super('codebuddy') }

  private async configuredTarget(): Promise<LaunchTarget | undefined> {
    const path = process.env.CODEBUDDY_CLI_PATH?.trim()
    if (!path) return undefined
    if (!/\.m?js$/iu.test(path)) return { command: path, prefix: [], source: 'env' }
    // CODEBUDDY_CLI_PATH points at a .mjs entry. Running it with the Electron
    // binary would start a second GUI instance and trigger single-instance
    // popups, so resolve a real Node runtime instead.
    const runtime = await resolveNodeRuntime(process.env)
    return { command: runtime.executable, prefix: [resolve(path)], env: runtime.env, source: 'env' }
  }

  private async target(): Promise<LaunchTarget | undefined> {
    if (this.preferred) return this.preferred
    for (const command of commands) {
      const probe = await this.launch(command, ['--version'], { signal: AbortSignal.timeout(8_000) }).catch(() => undefined)
      if (probe?.code === 0) return (this.preferred = { command, prefix: [] })
    }
    return this.configuredTarget()
  }

  async detect(): Promise<DetectedProvider> {
    const target = await this.target()
    if (!target) return { provider: 'codebuddy', installed: false, detail: 'Install npm install -g @tencent-ai/codebuddy-code, or point CODEBUDDY_CLI_PATH at the CLI entry file' }
    try {
      const result = await this.launch(target.command, [...target.prefix, '--version'], { env: target.env, signal: AbortSignal.timeout(8_000) })
      if (result.code !== 0) return { provider: 'codebuddy', installed: false, detail: `Version check exited with ${result.code}` }
      return {
        provider: 'codebuddy', installed: true,
        version: (result.stdout || result.stderr).trim().split(/\r?\n/u)[0],
        detail: target.source === 'env' ? 'Launched from CODEBUDDY_CLI_PATH' : undefined,
      }
    } catch {
      return { provider: 'codebuddy', installed: false, detail: `${target.command} is unavailable or did not respond` }
    }
  }

  async checkAuth(account: AgentAccount): Promise<AuthResult> {
    const key = keyStatus(account, keys)
    if (key) return { status: key.status, detail: 'CodeBuddy API key detected on the node', accountLabel: 'WorkBuddy API Key' }
    const { home } = await slotEnv(account, 'CODEBUDDY_CONFIG_DIR', keys)
    // WorkBuddy builds resolve the config root from CODEBUDDY_CONFIG_DIR, while
    // older installs keep credentials under the OS home directory.
    const roots = account.useDefaultHome && !process.env.CODEBUDDY_CONFIG_DIR
      ? [join(home, '.workbuddy'), join(home, '.codebuddy'), join(home, '.config', 'codebuddy'), home]
      : [home]
    const signedIn = await credentialFile(...roots.flatMap(root =>
      ['auth.json', 'credentials.json', '.credentials.json'].map(file => join(root, file))))
    return signedIn
      ? { status: 'logged_in', detail: 'CodeBuddy login configuration found on the node', accountLabel: (await codebuddyIdentity(roots)) ?? 'WorkBuddy API Key' }
      : { status: 'not_logged_in', detail: 'Run codebuddy on the node to sign in, or set CODEBUDDY_API_KEY' }
  }

  startLogin(account: AgentAccount, emit: LoginEmitter, signal?: AbortSignal) {
    return this.localLogin(account, emit, 'On the node, run codebuddy and complete the sign-in, or set CODEBUDDY_API_KEY for this account. Use CODEBUDDY_CONFIG_DIR for an isolated slot.', signal)
  }

  protected async run(request: TurnRequest, emit: TurnEmitter, signal: AbortSignal) {
    const { account } = request
    const { env } = await slotEnv(account, 'CODEBUDDY_CONFIG_DIR', keys)
    if (env.CODEBUDDY_CONFIG_DIR) {
      env.CODEBUDDY_HOME = env.CODEBUDDY_CONFIG_DIR
      env.WORKBUDDY_CONFIG_DIR = env.CODEBUDDY_CONFIG_DIR
    }
    const target = (await this.target()) ?? { command: 'codebuddy', prefix: [] }
    if (target.env?.ELECTRON_RUN_AS_NODE) env.ELECTRON_RUN_AS_NODE = target.env.ELECTRON_RUN_AS_NODE
    const attempt = async (prompt: string, threadId?: string) => {
      const args = [
        ...target.prefix, '-p', '--output-format', 'stream-json', '--include-partial-messages',
        '--permission-mode', account.sandboxMode === 'workspace-write' ? 'acceptEdits' : 'plan',
        ...(account.model ? ['--model', account.model] : []),
        ...(threadId ? ['--resume', threadId] : []),
      ]
      return this.execute(request, emit, signal, args, env, prompt, undefined, target.command)
    }
    const result = await attempt(request.prompt, request.threadId)
    if (result.status !== 'error' || !request.threadId || request.fallbackPrompt === undefined
      || !/no conversation found|session .*not found|could not find (?:the )?session/iu.test(result.error ?? '')) return result
    signal.throwIfAborted()
    emit({ type: 'reset' })
    return attempt(request.fallbackPrompt)
  }
}
