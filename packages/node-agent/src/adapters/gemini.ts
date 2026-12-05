import { join } from 'node:path'
import type { AgentAccount, LoginOptions, TurnRequest } from '@agent-mesh/shared'
import { readJsonFile, safeIdentity } from './account-label.js'
import type { LoginEmitter, TurnEmitter } from './adapter.js'
import { credentialFile, homeFile, keyStatus, slotEnv, StructuredCliAdapter } from './structured-cli.js'

const keys = ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_APPLICATION_CREDENTIALS']

/** Gemini stores signed-in Google accounts in a plain, non-secret mapping file. */
async function geminiIdentity(home: string) {
  const accounts = await readJsonFile(join(home, '.gemini', 'google_accounts.json'))
  return safeIdentity(accounts?.active, 100) ?? safeIdentity(accounts?.email, 100)
}

export class GeminiAdapter extends StructuredCliAdapter {
  readonly provider = 'gemini'
  constructor() { super('gemini') }

  async checkAuth(account: AgentAccount) {
    const key = keyStatus(account, keys)
    if (key) return key
    const { home } = await slotEnv(account, 'GEMINI_CLI_HOME', keys)
    return await credentialFile(homeFile(home, '.gemini', 'oauth_creds.json'))
      ? { status: 'logged_in' as const, detail: 'OAuth credentials found on the node', accountLabel: await geminiIdentity(home) }
      : { status: 'not_logged_in' as const }
  }

  async startLogin(account: AgentAccount, emit: LoginEmitter, signal?: AbortSignal, options?: LoginOptions) {
    const instruction = 'On the node, run gemini and select an authentication method. Set GEMINI_CLI_HOME for an isolated account.'
    if (options?.method !== 'remote_browser') return this.localLogin(account, emit, instruction, signal)
    const { env } = await slotEnv(account, 'GEMINI_CLI_HOME', keys)
    return this.loginWithBrowser(account, emit, instruction, env, signal)
  }

  protected async run(request: TurnRequest, emit: TurnEmitter, signal: AbortSignal) {
    const { account } = request
    const { env } = await slotEnv(account, 'GEMINI_CLI_HOME', keys)
    if (account.apiConfig?.baseUrl) env.GOOGLE_GEMINI_BASE_URL = account.apiConfig.baseUrl
    const args = ['--prompt', '', '--output-format', 'stream-json', '--approval-mode', account.sandboxMode === 'read-only' ? 'plan' : 'auto_edit']
    if (account.model) args.push('--model', account.model)
    if (request.threadId) args.push('--resume', request.threadId)
    return this.execute(request, emit, signal, args, env, request.prompt, /approval mode overridden/iu)
  }
}
