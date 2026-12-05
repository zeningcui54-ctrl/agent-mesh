import { join } from 'node:path'
import type { AgentAccount, LoginOptions, TurnRequest } from '@agent-mesh/shared'
import { jsonRecord, readJsonFile, safeIdentity } from './account-label.js'
import type { LoginEmitter, TurnEmitter } from './adapter.js'
import { credentialFile, keyStatus, slotEnv, StructuredCliAdapter } from './structured-cli.js'

const keys = ['OPENAI_API_KEY', 'QWENCLOUD_API_KEY', 'QWENCLOUD_TOKEN_PLAN_API_KEY', 'BAILIAN_TOKEN_PLAN_API_KEY', 'DASHSCOPE_API_KEY', 'QWEN_API_KEY']

async function qwenIdentity(roots: string[]) {
  for (const root of roots) for (const file of ['settings.json', 'account.json', 'config.json']) {
    const data = await readJsonFile(join(root, file))
    if (!data) continue
    const nested = jsonRecord(data.account) ?? jsonRecord(data.user)
    const label = safeIdentity(data.email, 100) ?? safeIdentity(data.username, 80) ?? safeIdentity(nested?.email, 100) ?? safeIdentity(nested?.username, 80)
    if (label) return label
  }
  return undefined
}

export class QwenAdapter extends StructuredCliAdapter {
  readonly provider = 'qwen'
  constructor() { super('qwen') }

  async checkAuth(account: AgentAccount) {
    const key = keyStatus(account, keys)
    if (key) return key
    const { home } = await slotEnv(account, 'QWEN_HOME', keys)
    const roots = account.useDefaultHome && !process.env.QWEN_HOME ? [join(home, '.qwen')] : [home, join(home, '.qwen')]
    return await credentialFile(...roots.map(root => join(root, 'oauth_creds.json')))
      ? { status: 'logged_in' as const, detail: 'OAuth credentials found on the node', accountLabel: await qwenIdentity(roots) }
      : { status: 'unknown' as const, detail: 'Use /auth on the node or configure an account API key' }
  }

  async startLogin(account: AgentAccount, emit: LoginEmitter, signal?: AbortSignal, options?: LoginOptions) {
    const instruction = 'On the node, run qwen then /auth. Set QWEN_HOME for an isolated account.'
    if (options?.method !== 'remote_browser') return this.localLogin(account, emit, instruction, signal)
    const { env } = await slotEnv(account, 'QWEN_HOME', keys)
    if (!account.useDefaultHome && env.QWEN_HOME) env.HOME = env.USERPROFILE = env.QWEN_HOME
    return this.loginWithBrowser(account, emit, instruction, env, signal)
  }

  protected async run(request: TurnRequest, emit: TurnEmitter, signal: AbortSignal) {
    const { account } = request
    const { env } = await slotEnv(account, 'QWEN_HOME', keys)
    // Older builds resolve configuration via the OS home rather than QWEN_HOME.
    if (!account.useDefaultHome && env.QWEN_HOME) env.HOME = env.USERPROFILE = env.QWEN_HOME
    if (account.apiConfig?.baseUrl) env.OPENAI_BASE_URL = account.apiConfig.baseUrl
    const args = ['--output-format', 'stream-json', '--include-partial-messages', '--approval-mode', account.sandboxMode === 'read-only' ? 'plan' : 'auto-edit']
    if (account.apiConfig?.apiKey || account.apiConfig?.apiKeyEnv) args.push('--auth-type', 'openai')
    if (account.model) args.push('--model', account.model)
    if (request.threadId) args.push('--resume', request.threadId)
    return this.execute(request, emit, signal, args, env)
  }
}
