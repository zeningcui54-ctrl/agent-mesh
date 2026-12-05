import type { AgentAccount, AuthResult, DetectedProvider, TurnRequest, TurnResult } from '@agent-mesh/shared'
import { spawnCli } from '../spawn-cli.js'
import { AbortableAdapter, prepareProfile, type LoginEmitter, type TurnEmitter } from './adapter.js'

export class CustomCliAdapter extends AbortableAdapter {
  readonly provider = 'custom-cli'

  async detect(): Promise<DetectedProvider> { return { provider: this.provider, installed: true, detail: 'Built-in command template adapter' } }

  async checkAuth(account: AgentAccount): Promise<AuthResult> {
    if (account.customCliConfig?.command && account.customCliConfig.operatorAuthorized) {
      return { status: 'logged_in', detail: '操作者已确认自定义命令的授权与沙箱支持。' }
    }
    return { status: 'unknown', detail: account.customCliConfig?.command ? 'Authentication is managed by the configured executable' : 'Configure customCliConfig.command' }
  }

  async startLogin(account: AgentAccount, emit: LoginEmitter) {
    const result = await this.checkAuth(account)
    if (result.detail) emit({ type: 'progress', message: result.detail })
    return result
  }

  protected async run(request: TurnRequest, emit: TurnEmitter, signal: AbortSignal): Promise<TurnResult> {
    const { account } = request
    const config = account.customCliConfig
    if (!config) throw new Error('Configure customCliConfig before running a turn')
    const profile = await prepareProfile(account)
    const values = {
      model: account.model ?? '', cwd: account.cwd ?? process.cwd(), profileDir: profile ?? '',
      sandboxMode: config.sandboxValues?.[account.sandboxMode] ?? account.sandboxMode,
    }
    const interpolate = (value: string) => value.replace(/\{\{(model|cwd|profileDir|sandboxMode)\}\}/gu, (_, name: keyof typeof values) => values[name])
    const env = { ...process.env, ...Object.fromEntries(Object.entries(config.env ?? {}).map(([key, value]) => [key, interpolate(value)])) }
    env.AGENT_MESH_SANDBOX_MODE = account.sandboxMode
    if (profile) env.AGENT_MESH_PROFILE_DIR = profile
    let content = ''
    const result = await spawnCli(interpolate(config.command), (config.args ?? []).map(interpolate), {
      env, cwd: account.cwd, signal, input: request.fallbackPrompt ?? request.prompt,
      stdout: line => {
        const delta = `${content ? '\n' : ''}${line}`
        content += delta
        if (delta) emit({ type: 'text', delta })
      },
    })
    return result.code === 0 ? { status: 'completed', content } : { status: 'error', content, error: result.stderr.trim() || `CLI exited with ${result.code}` }
  }
}
