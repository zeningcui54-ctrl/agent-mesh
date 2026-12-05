import { access } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { AgentAccount, AuthResult, TurnRequest, TurnResult } from '@agent-mesh/shared'
import { spawnCli } from '../spawn-cli.js'
import { AbortableAdapter, browserLoginEnv, detectCli, loginLine, prepareProfile, type LoginEmitter, type TurnEmitter } from './adapter.js'

export async function credentialFile(...paths: string[]) {
  for (const path of paths) {
    if (await access(path).then(() => true, () => false)) return true
  }
  return false
}

export function keyStatus(account: AgentAccount, nativeKeys: string[]): AuthResult | undefined {
  if (account.apiConfig?.apiKey || (account.apiConfig?.apiKeyEnv && process.env[account.apiConfig.apiKeyEnv])) return { status: 'api_key_ready' }
  if (account.useDefaultHome && nativeKeys.some(key => process.env[key])) return { status: 'api_key_ready' }
  return undefined
}

export async function slotEnv(account: AgentAccount, rootVariable: string, nativeKeys: string[]) {
  const profile = await prepareProfile(account)
  const env = { ...process.env }
  if (profile) {
    env[rootVariable] = profile
    for (const key of nativeKeys) delete env[key]
  }
  const apiKey = account.apiConfig?.apiKey || (account.apiConfig?.apiKeyEnv && process.env[account.apiConfig.apiKeyEnv])
  if (apiKey && nativeKeys[0]) env[nativeKeys[0]] = apiKey
  return { env, home: profile ?? process.env[rootVariable] ?? homedir() }
}

interface ContentBlock {
  type: string
  text?: string
  name?: string
  id?: string
  tool_use_id?: string
}

interface StreamLine {
  type?: string
  role?: string
  content?: string | ContentBlock[]
  message?: { role?: string; content?: string | ContentBlock[] }
  event?: { type?: string; delta?: { type?: string; text?: string }; content_block?: ContentBlock }
  delta?: boolean
  session_id?: string
  sessionID?: string
  part?: { text?: string; tool?: string; state?: { status?: string } }
  tool_name?: string
  tool_calls?: { function?: { name?: string } }[]
  result?: string
  error?: string | { message?: string; data?: { message?: string } }
  errors?: string[]
  is_error?: boolean
}

export interface StreamParser {
  read(line: string): void
  result(): { content: string; threadId?: string; error?: string; lastLog?: string }
}

export function structuredStream(emit: TurnEmitter): StreamParser {
  let content = ''
  let final: string | undefined
  let threadId: string | undefined
  let error: string | undefined
  let lastLog: string | undefined
  let partial = ''
  const tools = new Map<string, string>()
  const startTool = (block: ContentBlock) => {
    const name = block.name ?? 'tool'
    if (block.id) {
      if (tools.has(block.id)) return
      tools.set(block.id, name)
    }
    emit({ type: 'tool', phase: 'started', name })
  }
  const sendText = (text: string) => {
    if (!text) return
    content += text
    emit({ type: 'text', delta: text })
  }
  const messageText = (blocks?: string | ContentBlock[]) => typeof blocks === 'string' ? blocks
    : Array.isArray(blocks) ? blocks.filter(part => part?.type === 'text').map(part => part.text ?? '').join('') : ''
  return {
    read(line: string) {
      let data: StreamLine
      try { data = JSON.parse(line) } catch {
        if (line.trim()) {
          lastLog = line.trim()
          emit({ type: 'log', message: line })
        }
        return
      }
      if (!data || typeof data !== 'object') return
      const session = data.session_id ?? data.sessionID
      if (typeof session === 'string' && session && session !== threadId) {
        threadId = session
        emit({ type: 'thread', threadId })
      }
      if (data.type === 'stream_event' && data.event) {
        const { type, delta, content_block: block } = data.event
        if (type === 'message_start') partial = ''
        if (type === 'content_block_delta' && delta?.type === 'text_delta' && typeof delta.text === 'string') {
          partial += delta.text
          sendText(delta.text)
        }
        if (type === 'content_block_start' && block?.type === 'tool_use') startTool(block)
      } else if (data.type === 'assistant') {
        const text = messageText(data.message?.content)
        if (!partial || text.startsWith(partial)) sendText(text.slice(partial.length))
        partial = ''
        if (Array.isArray(data.message?.content)) for (const block of data.message.content) if (block?.type === 'tool_use') startTool(block)
      } else if (data.type === 'user') {
        if (Array.isArray(data.message?.content)) for (const block of data.message.content) {
          if (block?.type === 'tool_result') emit({ type: 'tool', phase: 'completed', name: (block.tool_use_id && tools.get(block.tool_use_id)) || 'tool' })
        }
      } else {
        const text = data.type === 'text' ? data.part?.text : data.role === 'assistant' ? messageText(data.content) : undefined
        if (typeof text === 'string') sendText(text)
      }
      if (Array.isArray(data.tool_calls)) for (const call of data.tool_calls) emit({ type: 'tool', phase: 'started', name: call?.function?.name ?? 'tool' })
      if (data.type === 'tool_use' || data.type === 'tool_result') {
        const phase = data.type === 'tool_result' || data.part?.state?.status === 'completed' ? 'completed' : 'started'
        emit({ type: 'tool', phase, name: data.tool_name ?? data.part?.tool ?? 'tool' })
      }
      if (data.type === 'error' || data.is_error || data.error) {
        const reported = Array.isArray(data.errors) ? data.errors.find(item => typeof item === 'string' && item.trim()) : undefined
        error = typeof data.error === 'string' ? data.error : data.error?.message ?? data.error?.data?.message ?? reported ?? data.result ?? 'CLI turn failed'
        emit({ type: 'error', message: error })
      } else if (data.type === 'result' && typeof data.result === 'string') {
        final = data.result
        if (!content && final) emit({ type: 'text', delta: final })
      }
    },
    result: () => ({ content: final || content, threadId, error, lastLog }),
  }
}

export abstract class StructuredCliAdapter extends AbortableAdapter {
  constructor(protected command: string, protected readonly launchCli = spawnCli) { super() }

  detect() { return detectCli(this.provider, this.command) }

  protected async execute(request: TurnRequest, emit: TurnEmitter, signal: AbortSignal, args: string[], env: NodeJS.ProcessEnv, input = request.prompt, rejectDiagnostic?: RegExp, command = this.command, parse: (emit: TurnEmitter) => StreamParser = structuredStream): Promise<TurnResult> {
    const parser = parse(emit)
    const policy = rejectDiagnostic ? new AbortController() : undefined
    const result = await this.launchCli(command, args, {
      input, env, signal: policy ? AbortSignal.any([signal, policy.signal]) : signal, cwd: request.account.cwd,
      stdout: parser.read,
      stderr: rejectDiagnostic && policy ? line => {
        if (rejectDiagnostic.test(line)) policy.abort(new Error(line.trim()))
      } : undefined,
    })
    const output = parser.result()
    if (result.code !== 0 || output.error) return { status: 'error', content: output.content, error: output.error ?? (result.stderr.trim() || `CLI exited with ${result.code}`) }
    if (!output.content.trim()) {
      return { status: 'error', content: output.content, error: result.stderr.trim() || output.lastLog || 'CLI returned no assistant reply' }
    }
    return { status: 'completed', content: output.content, threadId: output.threadId ?? request.threadId }
  }

  protected async localLogin(account: AgentAccount, emit: LoginEmitter, instruction: string, signal?: AbortSignal) {
    const result = await this.checkAuth(account, signal)
    if (result.status === 'logged_in' || result.status === 'api_key_ready') return result
    const detail = `${instruction}${account.useDefaultHome ? '' : ` Use the configured slot at ${account.profileDir}.`}`
    emit({ type: 'progress', message: detail })
    return { ...result, detail }
  }

  protected async loginWithBrowser(account: AgentAccount, emit: LoginEmitter, instruction: string, env: NodeJS.ProcessEnv, signal?: AbortSignal, args?: string[]) {
    const cliEnv = browserLoginEnv(env, 'remote_browser')
    if (!args) {
      // These CLI families have released interactive-only builds. Invoke a
      // login command only if the installed build advertises it.
      const helpSignal = AbortSignal.timeout(5_000)
      const options = { env: cliEnv, signal: signal ? AbortSignal.any([signal, helpSignal]) : helpSignal }
      const help = await this.launchCli(this.command, ['--help'], options).catch(() => undefined)
      const output = help?.stdout ?? ''
      if (/^[ \t]*(?:(?:gemini|qwen)\s+)?login(?=\s{2,}|\s+\[|$)/imu.test(output)) args = ['login']
      else if (/^[ \t]*(?:(?:gemini|qwen)\s+)?auth(?=\s{2,}|\s+\[|$)/imu.test(output)) {
        const authHelp = await this.launchCli(this.command, ['auth', '--help'], options).catch(() => undefined)
        if (/^[ \t]*(?:(?:gemini|qwen)\s+auth\s+)?login(?=\s{2,}|\s+\[|$)/imu.test(authHelp?.stdout ?? '')) args = ['auth', 'login']
      }
    }
    if (args && !signal?.aborted) {
      const line = loginLine(emit, { method: 'remote_browser', signal })
      await this.launchCli(this.command, args, { env: cliEnv, signal, stdout: line, stderr: line }).catch(() => undefined)
      await line.waitForBrowser()
    }
    return this.localLogin(account, emit, instruction, signal)
  }
}

export function homeFile(home: string, directory: string, file: string) { return join(home, directory, file) }
