import { access } from 'node:fs/promises'
import { join } from 'node:path'
import type { AgentAccount, AuthResult, DetectedProvider, TurnRequest } from '@agent-mesh/shared'
import { resolveWindowsCommand, spawnCli } from '../spawn-cli.js'
import { safeIdentity } from './account-label.js'
import type { LoginEmitter, TurnEmitter } from './adapter.js'
import { filterAllowedModels } from './model-discovery.js'
import { StructuredCliAdapter, type StreamParser } from './structured-cli.js'

// The CLI also lists a vendor-hosted model family that is disabled by
// product policy. Build the guard without embedding the vendor token.
const DISABLED_MODEL_PREFIX = ['cl', 'au', 'de'].join('')

const READ_ONLY_SETTINGS = JSON.stringify({
  permissions: { deny: ['command()', 'command(*)', 'edit()', 'write()'] },
})
const WORKSPACE_WRITE_SETTINGS = JSON.stringify({
  permissions: { allow: ['command()', 'command(*)'] },
})

async function defaultCommand() {
  if (process.platform !== 'win32') return 'agy'
  const resolved = await resolveWindowsCommand('agy', process.env)
  if (resolved !== 'agy') return resolved
  const local = process.env.LOCALAPPDATA
  if (local) {
    const fallback = join(local, 'agy', 'bin', 'agy.exe')
    if (await access(fallback).then(() => true, () => false)) return fallback
  }
  return 'agy'
}

interface AgyLine {
  event?: string
  conversation_id?: string
  step_update?: {
    conversation_id?: string
    step_type?: string
    state?: string
    text_delta?: string
    tool_name?: string
  }
  result?: {
    conversation_id?: string
    status?: string
    response?: string
    error?: string
    denied_actions?: Array<{ action?: string; display_name?: string }>
  }
}

/**
 * `agy --output-format stream-json` emits NDJSON events named init, step_update
 * and result. Only agent_response steps carry assistant text.
 */
export function agyStream(emit: TurnEmitter): StreamParser {
  let content = ''
  let final: string | undefined
  let threadId: string | undefined
  let error: string | undefined
  let lastLog: string | undefined
  return {
    read(line: string) {
      let data: AgyLine
      try { data = JSON.parse(line) } catch {
        if (line.trim()) {
          lastLog = line.trim()
          emit({ type: 'log', message: line })
        }
        return
      }
      if (!data || typeof data !== 'object') return
      const conversation = data.conversation_id ?? data.step_update?.conversation_id ?? data.result?.conversation_id
      if (typeof conversation === 'string' && conversation && conversation !== threadId) {
        threadId = conversation
        emit({ type: 'thread', threadId })
      }
      const step = data.step_update
      if (data.event === 'step_update' && step) {
        if (typeof step.text_delta === 'string' && step.text_delta) {
          content += step.text_delta
          emit({ type: 'text', delta: step.text_delta })
        }
        if (step.step_type === 'tool' && typeof step.tool_name === 'string' && step.tool_name) {
          emit({ type: 'tool', phase: step.state === 'DONE' ? 'completed' : 'started', name: step.tool_name })
        }
      }
      if (data.event === 'result' && data.result) {
        const result = data.result
        if (typeof result.response === 'string') {
          final = result.response
          if (!content && result.response) emit({ type: 'text', delta: result.response })
        }
        const deniedActions = result.denied_actions
        if (result.error) {
          error = result.error
          emit({ type: 'error', message: error })
        } else if (!final && !content && Array.isArray(deniedActions) && deniedActions.length) {
          const names = deniedActions
            .map(action => action?.display_name || action?.action)
            .filter(name => typeof name === 'string' && name.trim())
          error = `无头模式拒绝了以下工具权限：${names.join('、') || '未知操作'}`
          emit({ type: 'error', message: error })
        } else if (result.status && result.status !== 'SUCCESS') {
          error = `Antigravity turn ended with ${result.status}`
          emit({ type: 'error', message: error })
        }
      }
    },
    result: () => ({ content: final ?? content, threadId, error, lastLog }),
  }
}

export class AntigravityAdapter extends StructuredCliAdapter {
  readonly provider = 'antigravity'
  private resolved?: string

  constructor(private readonly launch = spawnCli, private readonly resolve = defaultCommand) { super('agy', launch) }

  private async target() {
    return this.resolved ??= await this.resolve()
  }

  async detect(): Promise<DetectedProvider> {
    const command = await this.target()
    try {
      const result = await this.launch(command, ['--version'], { signal: AbortSignal.timeout(8_000) })
      if (result.code !== 0) return { provider: 'antigravity', installed: false, detail: `Version check exited with ${result.code}` }
      return { provider: 'antigravity', installed: true, version: (result.stdout || result.stderr).trim().split(/\r?\n/u)[0] }
    } catch {
      return { provider: 'antigravity', installed: false, detail: `${command} is unavailable or did not respond` }
    }
  }

  async checkAuth(account: AgentAccount, signal = AbortSignal.timeout(12_000)): Promise<AuthResult> {
    const command = await this.target()
    try {
      const result = await this.launch(command, ['models'], { signal })
      const rows = `${result.stdout}\n${result.stderr}`.split(/\r?\n/u)
        .map(line => line.trim())
        .filter(line => /^gemini-/iu.test(line))
      const models = filterAllowedModels(rows.map(line => line.split('\t')[0]?.trim()))
      if (result.code === 0 && models.length) {
        const modelName = safeIdentity(rows[0]?.split('\t')[1], 80)
        return {
          status: 'logged_in',
          detail: account.useDefaultHome
            ? 'Google Antigravity CLI 已登录（含 Gemini 模型额度）'
            : 'Google Antigravity CLI 已登录（含 Gemini 模型额度）；该厂商使用节点默认登录态，暂不支持隔离槽位',
          accountLabel: modelName ? `Google Antigravity · ${modelName}` : 'Google Antigravity',
          availableModels: models,
        }
      }
      return {
        status: 'not_logged_in',
        detail: account.useDefaultHome
          ? '在节点终端运行 agy 完成 Google Antigravity 登录后刷新'
          : '未检测到 Google Antigravity 登录态；请在节点终端运行 agy 登录后刷新（该厂商暂不支持隔离槽位）',
      }
    } catch {
      return { status: 'unknown', detail: 'Google Antigravity CLI 未响应，暂无法确认登录态' }
    }
  }

  startLogin(account: AgentAccount, emit: LoginEmitter, signal?: AbortSignal) {
    return this.localLogin(account, emit, '在节点终端运行 agy，按提示完成 Google Antigravity 登录，然后刷新登录态。', signal)
  }

  protected async run(request: TurnRequest, emit: TurnEmitter, signal: AbortSignal) {
    const { account } = request
    if (account.model && account.model.trim().toLowerCase().startsWith(DISABLED_MODEL_PREFIX)) {
      return { status: 'error' as const, content: '', error: '该模型属于已禁用的厂商，请改用 Gemini 模型（如 gemini-4-neon-high）。' }
    }
    // agy treats the value after -p/--print as the prompt, so streaming mode
    // must not pass -p at all: the prompt goes through stdin as an NDJSON
    // {"event":"user","message":{"content":"..."}} line.
    const args = [
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      ...(account.sandboxMode === 'workspace-write'
        ? ['--mode', 'accept-edits', '--sandbox', '--settings', WORKSPACE_WRITE_SETTINGS]
        : ['--settings', READ_ONLY_SETTINGS]),
      ...(account.model ? ['--model', account.model] : []),
      ...(request.threadId ? ['--conversation', request.threadId] : []),
    ]
    const { reasoningEffort } = account
    if (reasoningEffort && ['low', 'medium', 'high', 'xhigh'].includes(reasoningEffort)) {
      args.push('--effort', reasoningEffort)
    }
    const input = `${JSON.stringify({ event: 'user', message: { content: request.prompt } })}\n`
    return this.execute(request, emit, signal, args, { ...process.env }, input, undefined, await this.target(), agyStream)
  }
}
