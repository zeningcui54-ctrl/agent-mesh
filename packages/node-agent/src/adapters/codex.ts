import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentAccount, AuthResult, LoginOptions, OpenUrlResult, TurnRequest, TurnResult } from '@agent-mesh/shared'
import { openSystemBrowser } from '../open-url.js'
import { spawnCli } from '../spawn-cli.js'
import { formatPlan, joinLabel, jsonRecord, jwtClaims, readJsonFile, safeIdentity } from './account-label.js'
import { AbortableAdapter, browserLoginEnv, detectCli, loginLine, logoutForRelogin, prepareProfile, type LoginEmitter, type TurnEmitter } from './adapter.js'
import { fetchOpenAiModels, filterAllowedModels } from './model-discovery.js'

async function codexEnv(account: AgentAccount) {
  const profile = await prepareProfile(account)
  return profile ? { ...process.env, CODEX_HOME: profile } : process.env
}

/**
 * Read the public identity claims from the Codex id_token. Only email and the
 * ChatGPT plan type are extracted; the token itself is never returned, logged,
 * or sent anywhere.
 */
export async function codexAccountLabel(env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
  const home = env.CODEX_HOME?.trim() || join(homedir(), '.codex')
  const auth = await readJsonFile(join(home, 'auth.json'))
  const claims = jwtClaims(jsonRecord(auth?.tokens)?.id_token)
  if (!claims) return undefined
  const profile = jsonRecord(claims['https://api.openai.com/auth'])
  const email = safeIdentity(claims.email, 100)
  const plan = formatPlan(profile?.chatgpt_plan_type)
  return joinLabel(email, plan) ?? joinLabel(safeIdentity(claims.name, 80), plan)
}

export async function codexCachedModels(env: NodeJS.ProcessEnv = process.env): Promise<string[] | undefined> {
  const home = env.CODEX_HOME?.trim() || join(homedir(), '.codex')
  const cache = await readJsonFile(join(home, 'models_cache.json'))
  if (!Array.isArray(cache?.models)) return undefined

  const entries: { slug: string; priority: number }[] = []
  for (const value of cache.models) {
    const model = jsonRecord(value)
    if (!model || typeof model.slug !== 'string' || model.visibility === 'hide' || model.supported_in_api === false) continue
    const priority = typeof model.priority === 'number' && Number.isFinite(model.priority)
      ? model.priority
      : Number.MAX_SAFE_INTEGER
    entries.push({ slug: model.slug, priority })
  }

  entries.sort((a, b) => a.priority - b.priority)
  const ordered = entries.map(entry => entry.slug.trim())
  const allowed = new Set(filterAllowedModels(ordered))
  const models = [...new Set(ordered.filter(slug => allowed.has(slug)))]
  return models.length ? models : undefined
}

const ENV_KEY_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u

function envValue(env: NodeJS.ProcessEnv, name: string) {
  if (env[name] !== undefined) return env[name]
  if (process.platform !== 'win32') return undefined
  const match = Object.keys(env).find(key => key.toLowerCase() === name.toLowerCase())
  return match ? env[match] : undefined
}

/**
 * Recognize an isolated Codex slot configured against an OpenAI Responses
 * compatible gateway through `model_provider` + `env_key` in config.toml.
 * Only the environment variable name and a sanitized provider label reach the
 * result. The key value is used solely as an outbound bearer header for
 * model discovery on `base_url`; it is never returned, logged, or stored.
 */
export async function codexCustomProviderAuth(env: NodeJS.ProcessEnv = process.env): Promise<AuthResult | undefined> {
  const home = env.CODEX_HOME?.trim() || join(homedir(), '.codex')
  let text: string
  try { text = await readFile(join(home, 'config.toml'), 'utf8') } catch { return undefined }
  let provider: string | undefined
  let section: string[] | undefined
  let envKey: string | undefined
  let baseUrl: string | undefined
  let name: string | undefined
  const sections = new Set<string>()
  for (const line of text.split(/\r?\n/u)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const header = /^\[([^[\]]+)\]$/u.exec(trimmed)
    if (header) {
      section = header[1]!.split('.').map(part => part.trim().replace(/^(["'])(.*)\1$/u, '$2'))
      sections.add(section.join('.'))
      continue
    }
    const pair = /^([A-Za-z0-9_-]+)\s*=\s*"([^"]*)"/u.exec(trimmed)
    if (!pair) continue
    const key = pair[1]
    const value = pair[2]
    if (!key || value === undefined) continue
    if (!section) {
      if (key === 'model_provider') provider = value
      continue
    }
    if (!provider || section.length !== 2 || section[0] !== 'model_providers' || section[1] !== provider) continue
    if (key === 'env_key') envKey = value
    if (key === 'base_url') baseUrl = value
    if (key === 'name') name = value
  }
  const id = safeIdentity(provider, 80)
  if (!id || !sections.has(`model_providers.${id}`)) return undefined
  const keyName = envKey?.trim()
  if (!keyName || !ENV_KEY_NAME.test(keyName)) return undefined
  const label = safeIdentity(name, 60) ?? id
  const key = envValue(env, keyName)?.trim()
  if (key) {
    const models = baseUrl ? await fetchOpenAiModels(baseUrl, key) : undefined
    return {
      status: 'api_key_ready',
      detail: `Codex custom provider (${label}) API key detected via ${keyName}`,
      accountLabel: `${label} API Key`,
      ...(models?.length ? { availableModels: models } : {}),
    }
  }
  return { status: 'not_logged_in', detail: `Codex custom provider (${label}) requires environment variable ${keyName}` }
}

interface CodexLine {
  type?: string
  thread_id?: string
  delta?: string
  item_id?: string
  message?: string
  error?: { message?: string }
  item?: { id?: string; type?: string; text?: string; command?: string; name?: string; tool?: string }
}

export function codexJsonl(emit: TurnEmitter) {
  let threadId: string | undefined
  let lastReply = ''
  let error: string | undefined
  const fragments = new Map<string, string>()
  return {
    read(line: string) {
      let event: CodexLine
      try { event = JSON.parse(line) } catch { return }
      if (!event || typeof event !== 'object') return
      if (typeof event.thread_id === 'string' && event.thread_id !== threadId) {
        threadId = event.thread_id
        emit({ type: 'thread', threadId })
      }
      if (typeof event.delta === 'string' && (!event.item || event.item.type === 'agent_message') && !String(event.type ?? '').includes('reasoning')) {
        const key = event.item_id ?? event.item?.id ?? ''
        fragments.set(key, (fragments.get(key) ?? '') + event.delta)
        emit({ type: 'text', delta: event.delta })
        return
      }
      const item = event.item
      if (item?.type === 'agent_message' && typeof item.text === 'string' && (event.type === 'item.updated' || event.type === 'item.completed')) {
        const key = item.id ?? ''
        const previous = fragments.get(key) ?? ''
        const delta = item.text.startsWith(previous) ? item.text.slice(previous.length) : ''
        fragments.set(key, item.text)
        if (delta) emit({ type: 'text', delta })
        if (event.type === 'item.completed') lastReply = item.text
      }
      const phase = event.type === 'item.started' ? 'started' : event.type === 'item.updated' ? 'updated' : event.type === 'item.completed' ? 'completed' : undefined
      if (phase && item?.type && /tool|command|file_change|web_search/u.test(item.type)) {
        emit({ type: 'tool', phase, name: item.tool ?? item.name ?? item.type, detail: item.command })
      }
      if (event.type === 'error' || event.type === 'turn.failed') {
        error = event.error?.message ?? event.message ?? 'Codex reported a turn error'
        emit({ type: 'error', message: error })
      }
    },
    result: () => ({ threadId, content: lastReply || [...fragments.values()].join(''), error }),
  }
}

export class CodexAdapter extends AbortableAdapter {
  readonly provider = 'codex'

  constructor(private readonly launch = spawnCli, private readonly openBrowser: (url: string) => Promise<OpenUrlResult> = openSystemBrowser) { super() }

  detect() { return detectCli(this.provider, 'codex', this.launch) }

  async checkAuth(account: AgentAccount, signal = AbortSignal.timeout(15_000)): Promise<AuthResult> {
    try {
      const env = await codexEnv(account)
      const custom = await codexCustomProviderAuth(env)
      if (custom) return custom
      const result = await this.launch('codex', ['login', 'status'], { env, signal })
      const status = `${result.stdout}\n${result.stderr}`
      if (/\bnot logged in\b/iu.test(status)) return { status: 'not_logged_in' }
      if (/\blogged in\b/iu.test(status)) {
        const models = await codexCachedModels(env)
        return {
          status: 'logged_in',
          accountLabel: await codexAccountLabel(env),
          ...(models?.length ? { availableModels: models } : {}),
        }
      }
      return { status: 'unknown', detail: `Codex login status exited with ${result.code}` }
    } catch (error) {
      return { status: 'unknown', detail: error instanceof Error ? error.message : String(error) }
    }
  }

  async logout(account: AgentAccount, signal = AbortSignal.timeout(15_000)): Promise<AuthResult> {
    await this.launch('codex', ['logout'], { env: await codexEnv(account), signal }).catch(() => undefined)
    const auth = await this.checkAuth(account, signal)
    return auth.status === 'not_logged_in' ? auth : { ...auth, detail: 'Codex 未确认注销，当前状态以检查结果为准。' }
  }

  async startLogin(account: AgentAccount, emit: LoginEmitter, signal = AbortSignal.timeout(15 * 60_000), options?: LoginOptions) {
    if (options?.relogin) {
      const failure = await logoutForRelogin(() => this.logout(account, signal), emit)
      if (failure) return failure
    }
    const method = options?.method
    const line = loginLine(emit, { method, signal, openBrowser: this.openBrowser })
    const env = await codexEnv(account)
    const browser = method === 'browser' || method === 'remote_browser'
    const args = browser ? ['login'] : ['login', '--device-auth']
    const result = await this.launch('codex', args, { env: browser ? browserLoginEnv(env, method) : env, signal, stdout: line, stderr: line })
    await line.waitForBrowser()
    const auth = await this.checkAuth(account, signal)
    if (result.code !== 0 && auth.status !== 'logged_in') return { ...auth, detail: `Codex ${browser ? 'browser' : 'device'} login exited with ${result.code}` }
    return auth
  }

  protected async run(request: TurnRequest, emit: TurnEmitter, signal: AbortSignal): Promise<TurnResult> {
    const dir = await mkdtemp(join(tmpdir(), 'agent-mesh-codex-'))
    const output = join(dir, 'reply.txt')
    try {
      const { account } = request
      const env = await codexEnv(account)
      const attempt = async (prompt: string, threadId?: string) => {
        const parser = codexJsonl(emit)
        const args = threadId
          ? ['exec', 'resume', '--json', '--skip-git-repo-check', '-c', `sandbox_mode=${account.sandboxMode}`, '-o', output]
          : ['exec', '--json', '--skip-git-repo-check', '-s', account.sandboxMode, '-o', output]
        if (account.model) args.push('-m', account.model)
        if (!threadId && account.cwd) args.push('-C', account.cwd)
        const { reasoningEffort } = account
        if (reasoningEffort && ['low', 'medium', 'high', 'xhigh'].includes(reasoningEffort)) {
          args.push('-c', `model_reasoning_effort=${reasoningEffort}`)
        }
        // Terminate option processing before the thread ID and stdin marker.
        args.push('--', ...(threadId ? [threadId] : []), '-')
        const result = await this.launch('codex', args, { cwd: account.cwd, env, signal, input: prompt, stdout: parser.read })
        const parsed = parser.result()
        const writtenReply = await readFile(output, 'utf8').catch(error => {
          if (error.code === 'ENOENT') return ''
          throw error
        })
        const content = writtenReply.trim() ? writtenReply.trimEnd() : parsed.content
        const outcome: TurnResult = result.code === 0
          ? { status: 'completed', content, threadId: parsed.threadId ?? threadId }
          : { status: 'error', content, error: parsed.error || result.stderr.trim() || `Codex exited with ${result.code}` }
        return outcome
      }
      const result = await attempt(request.prompt, request.threadId)
      if (result.status !== 'error' || !request.threadId || request.fallbackPrompt === undefined) return result
      signal.throwIfAborted()
      await rm(output, { force: true })
      emit({ type: 'reset' })
      return await attempt(request.fallbackPrompt)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }
}
