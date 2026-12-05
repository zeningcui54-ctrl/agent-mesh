import { join } from 'node:path'
import type { AgentAccount, AuthResult, DetectedProvider, LoginOptions, TurnRequest } from '@agent-mesh/shared'
import { spawnCli } from '../spawn-cli.js'
import { safeIdentity } from './account-label.js'
import { browserLoginEnv, detectCli, loginLine, logoutForRelogin, type LoginEmitter, type TurnEmitter } from './adapter.js'
import { credentialFile, keyStatus, slotEnv, StructuredCliAdapter } from './structured-cli.js'

const keys = ['CURSOR_API_KEY']
const NOT_LOGGED_IN = /not logged in|unauthenticated|logged out/iu
const LOGGED_IN = /logged in|authenticated/iu

function cursorIdentity(output: string) {
  const email = output.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/u)?.[0]
  return safeIdentity(email ?? /logged in as\s+([^\r\n,;]+)/iu.exec(output)?.[1], 100)
}

export class CursorAdapter extends StructuredCliAdapter {
  readonly provider = 'cursor'
  constructor(private readonly launch = spawnCli) { super('cursor-agent', launch) }

  async detect(): Promise<DetectedProvider> {
    const primary = await detectCli('cursor', 'cursor-agent', this.launch)
    if (primary.installed) return primary
    return { provider: 'cursor', installed: false, detail: 'Install Cursor CLI (cursor-agent) on the node' }
  }

  async checkAuth(account: AgentAccount, signal = AbortSignal.timeout(15_000)): Promise<AuthResult> {
    const key = keyStatus(account, keys)
    if (key) return key
    const { env, home } = await slotEnv(account, 'CURSOR_CONFIG_DIR', keys)
    try {
      const status = await this.launch(this.command, ['status'], { env, signal })
      const output = `${status.stdout}\n${status.stderr}`
      // "Not logged in" contains "logged in", so the negative signal must win
      // before the authenticated pattern is considered.
      if (NOT_LOGGED_IN.test(output)) {
        return { status: 'not_logged_in', detail: 'Run cursor-agent login or set CURSOR_API_KEY on the node' }
      }
      if (status.code === 0 && LOGGED_IN.test(output)) {
        return { status: 'logged_in', detail: 'Cursor subscription session detected on the node', accountLabel: cursorIdentity(output) }
      }
    } catch { /* fall back to credential file check */ }
    if (await credentialFile(join(home, '.cursor', 'auth.json'), join(home, 'auth.json'))) {
      return { status: 'logged_in', detail: 'Cursor credentials found on the node' }
    }
    return { status: 'not_logged_in', detail: 'Run cursor-agent login or set CURSOR_API_KEY on the node' }
  }

  async logout(account: AgentAccount, signal = AbortSignal.timeout(15_000)): Promise<AuthResult> {
    const key = keyStatus(account, keys)
    if (key) return { ...key, detail: '此账号通过环境变量授权，请在目标主机调整对应环境变量。' }
    const { env } = await slotEnv(account, 'CURSOR_CONFIG_DIR', keys)
    await this.launch(this.command, ['logout'], { env, signal }).catch(() => undefined)
    const auth = await this.checkAuth(account, signal)
    return auth.status === 'not_logged_in' ? auth : { ...auth, detail: 'Cursor 未确认注销，当前状态以检查结果为准。' }
  }

  async startLogin(account: AgentAccount, emit: LoginEmitter, signal?: AbortSignal, options?: LoginOptions): Promise<AuthResult> {
    if (options?.relogin) {
      const failure = await logoutForRelogin(() => this.logout(account, signal), emit)
      if (failure) return failure
    }
    const { env } = await slotEnv(account, 'CURSOR_CONFIG_DIR', keys)
    const method = options?.method
    const line = loginLine(emit, { method, signal })
    try {
      const result = await this.launch(this.command, ['login'], { env: browserLoginEnv(env, method), signal, stdout: line, stderr: line })
      await line.waitForBrowser()
      if (result.code === 0) return this.checkAuth(account, signal)
    } catch { /* Fall through */ }
    return this.localLogin(account, emit, 'On the node, run cursor-agent login or set CURSOR_API_KEY to authorize your Cursor subscription.', signal)
  }

  protected async run(request: TurnRequest, emit: TurnEmitter, signal: AbortSignal) {
    const { account } = request
    const { env } = await slotEnv(account, 'CURSOR_CONFIG_DIR', keys)
    const args = ['-p', '--output-format', 'stream-json']
    if (account.sandboxMode === 'read-only') args.push('--mode', 'plan')
    if (account.model) args.push('--model', account.model)
    if (request.threadId) args.push('--resume', request.threadId)
    return this.execute(request, emit, signal, args, env)
  }
}
