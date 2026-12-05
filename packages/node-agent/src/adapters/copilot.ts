import { join } from 'node:path'
import type { AgentAccount, AuthResult, DetectedProvider, LoginOptions, TurnRequest } from '@agent-mesh/shared'
import { spawnCli } from '../spawn-cli.js'
import { safeIdentity } from './account-label.js'
import { browserLoginEnv, detectCli, loginLine, logoutForRelogin, prepareProfile, type LoginEmitter, type TurnEmitter } from './adapter.js'
import { keyStatus, StructuredCliAdapter } from './structured-cli.js'

const keys = ['COPILOT_GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN']

async function copilotEnv(account: AgentAccount) {
  const profile = await prepareProfile(account)
  const env: NodeJS.ProcessEnv = { ...process.env }
  if (profile) {
    env.COPILOT_HOME = profile
    env.GH_CONFIG_DIR = join(profile, 'gh')
    env.XDG_CONFIG_HOME = join(profile, 'config')
    for (const key of keys) delete env[key]
  }
  const token = account.apiConfig?.apiKey || (account.apiConfig?.apiKeyEnv && process.env[account.apiConfig.apiKeyEnv])
  if (token) env.GH_TOKEN = token
  return env
}

export class CopilotAdapter extends StructuredCliAdapter {
  readonly provider = 'copilot'
  constructor() { super('copilot') }

  async detect(): Promise<DetectedProvider> {
    const direct = await detectCli('copilot', 'copilot')
    if (direct.installed) return direct
    return { provider: 'copilot', installed: false, detail: 'Install @github/copilot to enable GitHub Copilot CLI' }
  }

  async checkAuth(account: AgentAccount, signal = AbortSignal.timeout(15_000)): Promise<AuthResult> {
    const key = keyStatus(account, keys)
    if (key) return key
    const env = await copilotEnv(account)
    try {
      const gh = await spawnCli('gh', ['auth', 'status'], { env, signal })
      const output = `${gh.stdout}\n${gh.stderr}`
      if (gh.code === 0 && /logged in/iu.test(output)) {
        const account = safeIdentity(/account\s+([^\s()]+)/iu.exec(output)?.[1], 80)
        return { status: 'logged_in', detail: 'GitHub CLI authentication detected on the node', accountLabel: account ?? 'GitHub Copilot' }
      }
    } catch { /* gh may not be installed */ }
    return { status: 'not_logged_in', detail: 'Run copilot login or gh auth login on the node' }
  }

  async logout(account: AgentAccount, signal = AbortSignal.timeout(15_000)): Promise<AuthResult> {
    const key = keyStatus(account, keys)
    if (key) return { ...key, detail: '此账号通过环境变量授权，请在目标主机调整对应环境变量。' }
    const env = await copilotEnv(account)
    env.GH_PROMPT_DISABLED = '1'
    const help = await spawnCli('gh', ['auth', 'logout', '--help'], { env, signal }).catch(() => undefined)
    const args = ['auth', 'logout', '--hostname', 'github.com']
    if (help?.stdout.includes('--no-revoke')) args.push('--no-revoke')
    if (account.accountLabel && /^[a-z\d][a-z\d-]{0,38}$/iu.test(account.accountLabel) && account.accountLabel !== 'GitHub Copilot') {
      args.push('--user', account.accountLabel)
    }
    await spawnCli('gh', args, { env, signal }).catch(() => undefined)
    const auth = await this.checkAuth(account, signal)
    return auth.status === 'not_logged_in' ? auth : { ...auth, detail: 'GitHub CLI 未确认注销，当前状态以检查结果为准。' }
  }

  async startLogin(account: AgentAccount, emit: LoginEmitter, signal?: AbortSignal, options?: LoginOptions): Promise<AuthResult> {
    if (options?.relogin) {
      const failure = await logoutForRelogin(() => this.logout(account, signal), emit)
      if (failure) return failure
    }
    const env = await copilotEnv(account)
    const method = options?.method
    const line = loginLine(emit, { method, signal })
    try {
      const result = await spawnCli('gh', ['auth', 'login', '--web', '--git-protocol', 'https'], { env: browserLoginEnv(env, method), signal, stdout: line, stderr: line })
      await line.waitForBrowser()
      if (result.code === 0) return this.checkAuth(account, signal)
    } catch { /* Fall through to local login guidance */ }
    return this.localLogin(account, emit, 'On the node, run copilot and complete /login (or run gh auth login --web) to authorize your GitHub Copilot subscription.', signal)
  }

  protected async run(request: TurnRequest, emit: TurnEmitter, signal: AbortSignal) {
    const { account } = request
    const env = await copilotEnv(account)
    const args = ['-p', request.prompt, '--silent']
    if (account.model) args.push('--model', account.model)
    if (account.sandboxMode === 'workspace-write') args.push('--allow-all-tools')
    return this.execute(request, emit, signal, args, env, '')
  }
}
