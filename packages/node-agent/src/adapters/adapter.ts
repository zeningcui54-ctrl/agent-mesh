import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { parseBrowserUrl, parseOAuthCallback, type AgentAccount, type AuthResult, type DetectedProvider, type LoginEvent, type LoginMethod, type LoginOptions, type OpenUrlResult, type ProviderId, type TurnEvent, type TurnRequest, type TurnResult } from '@agent-mesh/shared'
import { openSystemBrowser } from '../open-url.js'
import { spawnCli } from '../spawn-cli.js'

export type TurnEmitter = (event: TurnEvent) => void
export type LoginEmitter = (event: LoginEvent) => void

export interface Adapter {
  readonly provider: ProviderId
  detect(): Promise<DetectedProvider>
  checkAuth(account: AgentAccount, signal?: AbortSignal): Promise<AuthResult>
  startLogin(account: AgentAccount, emit: LoginEmitter, signal?: AbortSignal, options?: LoginOptions): Promise<AuthResult>
  logout?(account: AgentAccount, signal?: AbortSignal): Promise<AuthResult>
  runTurn(request: TurnRequest, emit: TurnEmitter): Promise<TurnResult>
  abort(requestId: string): void
}

export abstract class AbortableAdapter implements Adapter {
  abstract readonly provider: ProviderId
  abstract detect(): Promise<DetectedProvider>
  abstract checkAuth(account: AgentAccount, signal?: AbortSignal): Promise<AuthResult>
  abstract startLogin(account: AgentAccount, emit: LoginEmitter, signal?: AbortSignal, options?: LoginOptions): Promise<AuthResult>
  protected abstract run(request: TurnRequest, emit: TurnEmitter, signal: AbortSignal): Promise<TurnResult>
  private readonly running = new Map<string, AbortController>()

  async runTurn(request: TurnRequest, emit: TurnEmitter): Promise<TurnResult> {
    if (this.running.has(request.id)) return { status: 'error', content: '', error: 'Duplicate turn ID' }
    const controller = new AbortController()
    this.running.set(request.id, controller)
    try {
      const { account } = request
      if (account.sandboxMode === 'workspace-write' && !account.cwd) throw new Error('workspace-write requires cwd on the node')
      const resolved = account.cwd ? { ...request, account: { ...account, cwd: resolve(account.cwd) } } : request
      const result = await this.run(resolved, emit, controller.signal)
      controller.signal.throwIfAborted()
      return result
    } catch (error) {
      return controller.signal.aborted
        ? { status: 'aborted', content: '' }
        : { status: 'error', content: '', error: error instanceof Error ? error.message : String(error) }
    } finally {
      this.running.delete(request.id)
    }
  }

  abort(requestId: string) { this.running.get(requestId)?.abort() }
}

export async function detectCli(provider: ProviderId, command: string, launch = spawnCli): Promise<DetectedProvider> {
  try {
    const result = await launch(command, ['--version'], { signal: AbortSignal.timeout(8_000) })
    return result.code === 0
      ? { provider, installed: true, version: (result.stdout || result.stderr).trim().split(/\r?\n/u)[0] }
      : { provider, installed: false, detail: `Version check exited with ${result.code}` }
  } catch {
    return { provider, installed: false, detail: `${command} is unavailable or did not respond` }
  }
}

export function profilePath(account: AgentAccount) {
  if (account.useDefaultHome) return undefined
  if (!account.profileDir) throw new Error('An isolated account requires profileDir')
  return resolve(account.profileDir)
}

export async function prepareProfile(account: AgentAccount) {
  const path = profilePath(account)
  if (path) await mkdir(path, { recursive: true })
  return path
}

const ansi = /\u001b\[[0-?]*[ -/]*[@-~]/gu
const links = /https?:\/\/[^\s<>"'\u001b]+/giu

export function extractOAuthRelay(line: string) {
  for (const match of line.replace(ansi, '').matchAll(links)) {
    const callback = parseOAuthCallback(match[0].replace(/[).,]+$/u, ''))
    if (callback) {
      const { url, port, callbackPath } = callback
      return { url, port, callbackPath }
    }
  }
}

export function browserLoginEnv(env: NodeJS.ProcessEnv, method?: LoginMethod) {
  if (method !== 'remote_browser') return { ...env, BROWSER: 'echo', NO_BROWSER: '1' }
  return Object.fromEntries(Object.entries(env).filter(([key]) => !/^(?:NO_BROWSER|BROWSER)$/iu.test(key)))
}

export async function logoutForRelogin(logout: () => Promise<AuthResult>, emit: LoginEmitter) {
  const status = await logout()
  if (status.status !== 'not_logged_in') return { ...status, detail: status.detail ?? '无法确认旧账号已注销。' }
  emit({ type: 'progress', message: '已注销原账号，正在发起新账号授权…' })
}

export function loginLine(emit: LoginEmitter, settings?: {
  method?: LoginMethod
  signal?: AbortSignal
  openBrowser?: (url: string) => Promise<OpenUrlResult>
}) {
  let url: string | undefined
  let code: string | undefined
  let relayUrl: string | undefined
  let launch: Promise<void> | undefined
  const remoteBrowser = settings?.method === 'remote_browser'
  const read = (line: string) => {
    if (settings?.signal?.aborted) return
    const clean = line.replace(ansi, '').trim()
    const relay = extractOAuthRelay(clean)
    if (relay && !remoteBrowser) {
      if (relayUrl !== relay.url) emit({ type: 'callback_relay', ...relay })
      relayUrl = relay.url
      return
    }
    const candidate = relay?.url ?? clean.match(links)?.[0]?.replace(/[).,]+$/u, '')
    const parsed = parseBrowserUrl(candidate)
    if (candidate && (!parsed || parsed.hash ||
      ['client_secret', 'access_token', 'refresh_token', 'id_token', 'code'].some(key => parsed.searchParams.has(key)) ||
      (!remoteBrowser && parsed.searchParams.has('redirect_uri')))) return
    const nextUrl = parsed?.href
    if (remoteBrowser && nextUrl && !launch) {
      const open = settings?.openBrowser ?? openSystemBrowser
      launch = Promise.resolve().then(() => settings?.signal?.aborted ? undefined : open(nextUrl))
        .catch(() => ({ ok: false }))
        .then(result => {
          if (!result || settings?.signal?.aborted) return
          emit({ type: 'progress', message: result.ok
            ? '已在目标主机拉起浏览器，请在目标主机完成账号授权…'
            : '目标主机未能自动打开浏览器，可使用已显示的授权链接。' })
        })
    }
    const nextCode = clean.match(/\b[A-Z0-9]{4,5}-[A-Z0-9]{4,5}\b/u)?.[0]
    if ((nextUrl && nextUrl !== url) || (nextCode && nextCode !== code)) {
      url = nextUrl ?? url
      code = nextCode ?? code
      emit({ type: 'verification', url, code })
    }
    if (clean && !nextUrl && !nextCode && !/(?:\b(?:token|secret|password|api[_ -]?key|code|state)\b\s*[:=]|\bbearer\s+\S+)/iu.test(clean)) {
      emit({ type: 'progress', message: clean.slice(0, 500) })
    }
  }
  return Object.assign(read, { waitForBrowser: () => launch })
}
