import { hostname, platform, release } from 'node:os'
import { WebSocket } from 'ws'
import { parseBrowserUrl, parseOAuthCallback, PROTOCOL_VERSION, websocketUrl, type AuthResult, type DetectedProvider, type HostFsListResult, type HubToNode, type NodeToHub, type OAuthCallback, type OpenUrlResult, type ProviderId, type VmActionResult, type VmEngine, type WorkspaceDirResult } from '@agent-mesh/shared'
import { createAdapters, installProviderCli, type Adapter, type Adapters } from './adapters/index.js'
import { discoverHub, lanAddresses, startPeerBeacon } from './discovery.js'
import { oauthRelayError, proxyOAuthCallback } from './oauth-relay.js'
import { openSystemBrowser } from './open-url.js'
import { WslVmProvider } from './wsl-manager.js'
import { redactUrlCredentials } from './vm-isolation.js'
import type { VmProvider } from './vm-provider.js'
import { ensureWorkspaceDir, listHostFs, type WorkspaceDirOptions } from './workspace-dir.js'

const CLI_AUTH_PROVIDERS: ReadonlySet<ProviderId> = new Set(['codex', 'antigravity', 'gemini', 'opencode', 'codebuddy', 'qwen', 'kimi', 'copilot', 'cursor'])
type LoginSession = { controller: AbortController; callback?: OAuthCallback; transfer?: Promise<void> }

/** Replaces complete secrets and bearer credentials before any log slicing. */
function redactSecrets(value: string, secrets: Array<string | undefined>) {
  const complete = [...new Set(secrets.filter((secret): secret is string => typeof secret === 'string' && secret.length >= 8))]
    .sort((left, right) => right.length - left.length)
  const redacted = complete.reduce((current, secret) => current.split(secret).join('***'), value)
  return redacted.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/giu, '$1***')
}

/**
 * Combined cancellation scope for a host request: the socket connection plus
 * the remaining time before the Hub's absolute deadline. Returns undefined when
 * the request must not run at all.
 */
function requestScope(deadlineAt: number | undefined, connection: AbortSignal): AbortSignal | undefined {
  if (connection.aborted || (typeof deadlineAt === 'number' && Date.now() >= deadlineAt)) return undefined
  if (typeof deadlineAt !== 'number') return connection
  return AbortSignal.any([connection, AbortSignal.timeout(Math.max(1, deadlineAt - Date.now()))])
}

export interface NodeAgentOptions {
  id: string
  nodeKey: string
  pairToken: string
  hubUrl?: string
  name?: string
  localKey?: string
  /** Initial operator tags supplied by `--tag` on first pairing. */
  tags?: string[]
  discoveryPort?: number
  rescanIntervalMs?: number
  enablePeerBeacon?: boolean
  adapters?: Adapters
  /** Virtual-host engine; defaults to WSL2 and is injectable for tests. */
  vmProvider?: VmProvider
  openBrowser?: (url: string) => Promise<OpenUrlResult>
  /** Overrides for host disk browsing and workspace creation; injectable for tests. */
  hostFs?: WorkspaceDirOptions
  onStatus?: (status: 'connecting' | 'connected' | 'disconnected', detail?: string) => void
}

export class NodeAgentClient {
  private readonly adapters: Adapters
  private readonly lifecycle = new AbortController()
  private readonly turns = new Map<string, Adapter>()
  private readonly auth = new Set<AbortController>()
  private readonly logins = new Map<string, LoginSession>()
  private readonly operations = new Set<Promise<void>>()
  private readonly vm: VmProvider
  /** Serialises every virtual-host mutation on this host. */
  private vmChain: Promise<unknown> = Promise.resolve()
  private socket?: WebSocket
  private loop?: Promise<void>
  private paired = false
  private latestProviders: DetectedProvider[] = []
  private scanRevision = 0

  constructor(private readonly options: NodeAgentOptions) {
    this.adapters = options.adapters ?? createAdapters()
    this.vm = options.vmProvider ?? new WslVmProvider()
  }

  start() {
    this.loop ??= this.connectLoop()
    return this
  }

  async stop() {
    this.lifecycle.abort()
    this.socket?.terminate()
    await this.loop
    await Promise.allSettled(this.operations)
    await Promise.resolve().then(() => this.vm.dispose?.()).catch(() => undefined)
  }

  private async scanProviders(publish?: (providers: DetectedProvider[]) => void): Promise<DetectedProvider[]> {
    const revision = ++this.scanRevision
    const results = await Promise.all([...this.adapters.values()].map(async adapter => {
      const detected = await adapter.detect().catch(() => ({ provider: adapter.provider, installed: false } as DetectedProvider))
      if (!detected.installed || !CLI_AUTH_PROVIDERS.has(adapter.provider)) return detected
      const probeAccount = {
        id: `probe-${adapter.provider}`,
        hostId: this.options.id,
        name: `probe-${adapter.provider}`,
        provider: adapter.provider,
        sandboxMode: 'read-only' as const,
        useDefaultHome: true,
        authStatus: 'unknown' as const,
        createdAt: '',
      }
      const auth: AuthResult = await adapter.checkAuth(probeAccount, AbortSignal.timeout(12_000)).catch(() => ({ status: 'unknown' }))
      return {
        ...detected,
        authStatus: auth.status,
        authDetail: auth.detail,
        accountLabel: auth.accountLabel,
        ...(auth.availableModels?.length ? { availableModels: auth.availableModels } : {}),
      }
    }))
    if (revision === this.scanRevision) {
      this.latestProviders = results
      publish?.(results)
    }
    return results
  }

  private async connectLoop() {
    const initialScan = this.scanProviders().then(() => undefined).catch(() => {})
    this.track(initialScan)
    let stopBeacon: (() => Promise<void>) | undefined
    const shouldBeacon = this.options.enablePeerBeacon ?? !this.options.localKey
    if (shouldBeacon) {
      stopBeacon = await startPeerBeacon(() => ({
        hostId: this.options.id,
        name: this.options.name ?? hostname(),
        hostname: hostname(),
        platform: `${platform()} ${release()}`,
        tags: this.options.tags,
        detectedProviders: this.latestProviders,
      }), this.options.discoveryPort).catch(() => undefined)
    }
    let failures = 0
    let discoveredHub: string | undefined
    const signal = this.lifecycle.signal
    try {
      while (!signal.aborted) {
        try {
          this.options.onStatus?.('connecting')
          let hub = this.options.hubUrl ?? discoveredHub
          if (!hub) {
            if (!this.options.pairToken) throw new Error('A pair token is required for automatic Hub discovery')
            hub = await discoverHub({ port: this.options.discoveryPort, pairToken: this.options.pairToken, signal })
          }
          if (signal.aborted) break
          const endpoint = hub
          await this.connect(endpoint, this.latestProviders, initialScan, () => { failures = 0; discoveredHub = endpoint })
          this.options.onStatus?.('disconnected')
        } catch (error) {
          if (failures >= 2) discoveredHub = undefined
          if (!signal.aborted) this.options.onStatus?.('disconnected', error instanceof Error ? error.message : String(error))
        }
        if (signal.aborted) break
        const { setTimeout: delay } = await import('node:timers/promises')
        await delay(Math.min(500 * 2 ** failures++, 30_000), undefined, { signal }).catch(() => {})
      }
    } finally {
      await stopBeacon?.()
    }
  }

  private connect(hub: string, detectedProviders: DetectedProvider[], initialScan: Promise<void>, onRegistered: () => void) {
    return new Promise<void>((resolve, reject) => {
      const socket = new WebSocket(websocketUrl(hub, '/ws/node'), { handshakeTimeout: 5_000, maxPayload: 8 * 1024 * 1024 })
      // Every connection owns a cancellation scope: a dropped socket must not leave queued VM work runnable.
      const connectionAbort = new AbortController()
      this.socket = socket
      let registered = false
      let lastPing = Date.now()
      let heartbeat: NodeJS.Timeout | undefined
      let rescanTimer: NodeJS.Timeout | undefined
      let lastSignature = JSON.stringify(detectedProviders)
      const registerTimeout = setTimeout(() => socket.terminate(), 8_000)
      const send = (frame: NodeToHub) => {
        if (socket.readyState !== WebSocket.OPEN) return
        try { socket.send(JSON.stringify(frame), error => { if (error) socket.terminate() }) } catch { socket.terminate() }
      }
      const publishProviders = (fresh: DetectedProvider[], force = false) => {
        if (connectionAbort.signal.aborted || socket.readyState !== WebSocket.OPEN) return
        const sig = JSON.stringify(fresh)
        if (force || sig !== lastSignature) {
          lastSignature = sig
          send({ type: 'node.providers', detectedProviders: fresh })
        }
      }
      const pushProviders = (force: boolean) => {
        this.track(this.scanProviders(fresh => publishProviders(fresh, force)).then(() => undefined).catch(() => {}))
      }
      socket.once('open', () => {
        const vmEngines: VmEngine[] = this.vm.engine === 'wsl2' && (process.platform === 'win32' || this.options.vmProvider) ? ['wsl2'] : []
        send({
          type: 'node.register', version: PROTOCOL_VERSION, nodeKey: this.options.nodeKey,
          pairToken: this.paired ? '' : this.options.pairToken, localKey: this.options.localKey,
          host: { id: this.options.id, hostname: hostname(), name: this.options.name ?? hostname(), ips: lanAddresses(), platform: `${platform()} ${release()}`, tags: this.options.tags, detectedProviders, vmEngines },
        })
      })
      socket.on('message', raw => {
        let frame: HubToNode
        try { frame = JSON.parse(raw.toString()) } catch { return }
        if (!frame || typeof frame !== 'object') return
        if (frame.type === 'node.registered' && !registered && frame.hostId === this.options.id) {
          registered = this.paired = true
          lastPing = Date.now()
          clearTimeout(registerTimeout)
          onRegistered()
          this.options.onStatus?.('connected')
          heartbeat = setInterval(() => {
            if (Date.now() - lastPing > 20_000) socket.terminate()
            else send({ type: 'node.heartbeat' })
          }, 5_000)
          this.track(initialScan.then(() => publishProviders(this.latestProviders)).catch(() => {}))
          const interval = this.options.rescanIntervalMs ?? 0
          if (interval > 0) rescanTimer = setInterval(() => pushProviders(false), interval)
          send({ type: 'node.heartbeat' })
        } else if (registered && frame.type === 'node.ping') {
          lastPing = Date.now()
          send({ type: 'node.pong', nonce: frame.nonce })
        } else if (registered && frame.type === 'node.rescan') {
          pushProviders(true)
        } else if (registered) {
          this.handle(frame, send, connectionAbort.signal)
        }
      })
      let failure: Error | undefined
      socket.on('error', error => { failure = error })
      socket.once('close', (code, reason) => {
        connectionAbort.abort()
        if (this.socket === socket) this.socket = undefined
        clearTimeout(registerTimeout)
        clearInterval(heartbeat)
        clearInterval(rescanTimer)
        for (const [id, adapter] of this.turns) adapter.abort(id)
        for (const controller of this.auth) controller.abort()
        if (!registered && (failure || (code !== 1000 && reason.length))) reject(failure ?? new Error(reason.toString()))
        else resolve()
      })
    })
  }

  private track(operation: Promise<void>) {
    this.operations.add(operation)
    void operation.finally(() => this.operations.delete(operation)).catch(() => {})
  }

  /** Runs virtual-host work strictly in order so base images and instances never race. */
  private enqueueVm(task: () => Promise<void>) {
    this.vmChain = this.vmChain.then(task, task)
    this.track(this.vmChain.then(() => undefined).catch(() => undefined))
  }

  private vmTask(
    requestId: string,
    send: (frame: NodeToHub) => void,
    work: (emit: (message: string) => void, signal: AbortSignal) => Promise<VmActionResult>,
    options: { serial?: boolean; deadlineAt?: number; connection?: AbortSignal; secrets?: Array<string | undefined> } = {},
  ) {
    const { serial = true, deadlineAt, connection, secrets = [] } = options
    const redact = (value: string) => redactUrlCredentials(redactSecrets(value, secrets))
    const redactValue = (value: unknown): unknown => {
      if (typeof value === 'string') return redact(value)
      if (Array.isArray(value)) return value.map(redactValue)
      if (value && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactValue(item)]))
      }
      return value
    }
    const redactResult = (result: VmActionResult): VmActionResult => redactValue(result) as VmActionResult
    const task = async () => {
      // A connection that already closed must never start queued work.
      if (connection?.aborted) return
      if (deadlineAt && Date.now() >= deadlineAt) {
        send({ type: 'vm.complete', requestId, result: { ok: false, detail: '请求已超过截止时间，任务未执行。' } })
        return
      }
      const controller = new AbortController()
      const timer = deadlineAt ? setTimeout(() => controller.abort(), Math.max(1, deadlineAt - Date.now())) : undefined
      const signal = connection ? AbortSignal.any([controller.signal, connection]) : controller.signal
      const emit = (message: string) => {
        if (typeof message !== 'string' || !message) return
        // Redact the whole message first: a token must never be sliced into an unmatchable fragment.
        send({ type: 'vm.event', requestId, message: redact(message).slice(0, 4000) })
      }
      try {
        send({ type: 'vm.complete', requestId, result: redactResult(await work(emit, signal)) })
      } catch (error) {
        const detail = connection?.aborted ? '连接已断开，操作已取消。'
          : controller.signal.aborted ? '任务已超过截止时间或被取消。' : error instanceof Error ? error.message : String(error)
        send({ type: 'vm.complete', requestId, result: { ok: false, detail: redact(detail) } })
      } finally {
        if (timer) clearTimeout(timer)
      }
    }
    if (serial) this.enqueueVm(task)
    else this.track(task())
  }

  private handle(frame: HubToNode, send: (frame: NodeToHub) => void, connection: AbortSignal) {
    if (frame.type === 'turn.abort') {
      this.turns.get(frame.requestId)?.abort(frame.requestId)
    } else if (frame.type === 'turn.run') {
      const request = frame.request
      const adapter = this.adapters.get(request.account.provider)
      if (!adapter || request.account.hostId !== this.options.id) {
        send({ type: 'turn.complete', requestId: request.id, result: { content: '', status: 'error', error: 'Provider or host is unavailable on this node' } })
        return
      }
      if (this.turns.has(request.id)) return
      this.turns.set(request.id, adapter)
      this.track(Promise.resolve().then(() => adapter.runTurn(request, event => send({ type: 'turn.event', requestId: request.id, event })))
        .then(result => send({ type: 'turn.complete', requestId: request.id, result }), error => send({ type: 'turn.complete', requestId: request.id, result: { content: '', status: 'error', error: String(error) } }))
        .finally(() => this.turns.delete(request.id)))
    } else if (frame.type === 'host.open_url') {
      if (typeof frame.requestId !== 'string') return
      const url = parseBrowserUrl(frame.url, true)
      this.track(Promise.resolve().then(() => url
        ? (this.options.openBrowser ?? openSystemBrowser)(url.href)
        : { ok: false, detail: '不允许打开此浏览器地址。' })
        .catch(() => ({ ok: false, detail: '目标主机未能打开默认浏览器。' }))
        .then(result => send({ type: 'host.open_url_result', requestId: frame.requestId, ...result })))
    } else if (frame.type === 'host.list_fs') {
      if (typeof frame.requestId !== 'string') return
      const path = typeof frame.path === 'string' ? frame.path : undefined
      const signal = requestScope(frame.deadlineAt, connection)
      if (!signal) {
        send({ type: 'host.list_fs_result', requestId: frame.requestId, result: { ok: false, detail: '请求已超过截止时间或连接已断开，未读取目录。' } })
        return
      }
      this.track(Promise.resolve().then(() => listHostFs({ path }, { ...this.options.hostFs, signal }))
        .catch((error: unknown): HostFsListResult => ({ ok: false, detail: `读取目录失败：${error instanceof Error ? error.message : String(error)}` }))
        .then(result => send({ type: 'host.list_fs_result', requestId: frame.requestId, result })))
    } else if (frame.type === 'host.ensure_dir') {
      if (typeof frame.requestId !== 'string') return
      const string = (value: unknown) => typeof value === 'string' ? value : undefined
      const request = { path: string(frame.path), parentPath: string(frame.parentPath), name: string(frame.name) }
      // An expired or disconnected request is dropped before any directory can be written.
      const signal = requestScope(frame.deadlineAt, connection)
      if (!signal) {
        send({ type: 'host.ensure_dir_result', requestId: frame.requestId, ok: false, detail: '请求已超过截止时间或连接已断开，未创建目录。' })
        return
      }
      this.track(Promise.resolve().then(() => ensureWorkspaceDir(request, { ...this.options.hostFs, signal }))
        .catch((error: unknown): WorkspaceDirResult => ({ ok: false, detail: `创建工作目录失败：${error instanceof Error ? error.message : String(error)}` }))
        .then(result => send({ type: 'host.ensure_dir_result', requestId: frame.requestId, ...result })))
    } else if (frame.type === 'auth.cancel') {
      this.logins.get(frame.requestId)?.controller.abort()
    } else if (frame.type === 'oauth.relay_request') {
      const session = this.logins.get(frame.requestId)
      if (!session || session.transfer || session.controller.signal.aborted) {
        send(oauthRelayError(frame.relayId, 403, 'No active callback session for this request'))
        return
      }
      const transfer = proxyOAuthCallback(frame, session.callback, session.controller.signal).then(send)
      session.transfer = transfer
      this.track(transfer.finally(() => { if (session.transfer === transfer) session.transfer = undefined }))
    } else if (frame.type === 'auth.check' || frame.type === 'auth.start_login' || frame.type === 'auth.logout') {
      if (!frame.account || typeof frame.requestId !== 'string') return
      const adapter = this.adapters.get(frame.account.provider)
      if (this.logins.has(frame.requestId)) return
      const controller = new AbortController()
      const session: LoginSession = { controller }
      if (frame.type === 'auth.start_login') this.logins.set(frame.requestId, session)
      this.auth.add(controller)
      const timer = setTimeout(() => controller.abort(), frame.type === 'auth.start_login' ? 15 * 60_000 : 15_000)
      this.track(Promise.resolve().then<AuthResult>(() => {
        if (!adapter || frame.account.hostId !== this.options.id) return { status: 'unknown', detail: 'Provider or host is unavailable on this node' }
        if (frame.type === 'auth.check') return adapter.checkAuth(frame.account, controller.signal)
        if (frame.type === 'auth.logout') return adapter.logout?.(frame.account, controller.signal) ?? { status: 'unknown', detail: 'This provider does not support CLI logout' }
        if (frame.type !== 'auth.start_login') return { status: 'unknown' }
        return adapter.startLogin(frame.account, event => {
          if (controller.signal.aborted || this.logins.get(frame.requestId) !== session) return
          if (event.type === 'callback_relay') {
            if (frame.method === 'remote_browser') return
            const callback = parseOAuthCallback(event.url)
            if (!callback || event.port !== callback.port || (event.callbackPath !== undefined && event.callbackPath !== callback.callbackPath) ||
                session.callback) return
            session.callback = callback
          }
          send({ type: 'auth.login_event', requestId: frame.requestId, event })
        }, controller.signal, { relogin: frame.relogin, method: frame.method })
      }).catch(() => ({ status: 'unknown' as const, detail: controller.signal.aborted ? 'Authorization operation cancelled or timed out' : 'Authorization command failed on the node' }))
        .then(async result => {
          await session.transfer
          this.logins.delete(frame.requestId)
          send({ type: 'auth.status', requestId: frame.requestId, result })
          if (frame.type !== 'auth.check') {
            await this.scanProviders(fresh => send({ type: 'node.providers', detectedProviders: fresh })).catch(() => undefined)
          }
        })
        .finally(() => { clearTimeout(timer); this.auth.delete(controller); this.logins.delete(frame.requestId) }))
    } else if (frame.type === 'provider.install') {
      const controller = new AbortController()
      this.auth.add(controller)
      const timer = setTimeout(() => controller.abort(), 5 * 60_000)
      this.track(installProviderCli(frame.provider, message => send({ type: 'provider.install_event', requestId: frame.requestId, message }), controller.signal)
        .then(async result => {
          let fresh: DetectedProvider[] | undefined
          await this.scanProviders(providers => {
            fresh = providers
            send({ type: 'node.providers', detectedProviders: providers })
          }).catch(() => undefined)
          send({ type: 'provider.install_complete', requestId: frame.requestId, result: { ...result, detectedProviders: fresh } })
        })
        .finally(() => { clearTimeout(timer); this.auth.delete(controller) }))
    } else if (frame.type === 'vm.inspect') {
      if (typeof frame.requestId !== 'string') return
      this.vmTask(frame.requestId, send, async (_emit, signal) => {
        const env = await this.vm.inspect(signal)
        return { ok: env.supported && env.wslInstalled, detail: env.detail, env }
      }, { serial: false, connection, secrets: [this.options.pairToken] })
    } else if (frame.type === 'vm.setup_wsl') {
      if (typeof frame.requestId !== 'string') return
      const distro = typeof frame.distro === 'string' ? frame.distro : undefined
      this.vmTask(frame.requestId, send, (emit, signal) => this.vm.setup(emit, distro, signal), { deadlineAt: frame.deadlineAt, connection, secrets: [this.options.pairToken] })
    } else if (frame.type === 'vm.create') {
      if (typeof frame.requestId !== 'string' || !frame.options || typeof frame.options !== 'object') return
      const options = frame.options
      this.vmTask(frame.requestId, send, (emit, signal) => this.vm.create(options, {
        hubUrl: frame.hubUrl, pairToken: frame.pairToken, scriptSha256: frame.scriptSha256, deadlineAt: frame.deadlineAt,
      }, emit, signal), { deadlineAt: frame.deadlineAt, connection, secrets: [frame.pairToken, this.options.pairToken] })
    } else if (frame.type === 'vm.start') {
      if (typeof frame.requestId !== 'string' || typeof frame.name !== 'string') return
      const { name, packs, proxyUrl, hubUrl, pairToken, scriptSha256 } = frame
      this.vmTask(frame.requestId, send, (emit, signal) => this.vm.start(name, {
        hubUrl, pairToken, scriptSha256, deadlineAt: frame.deadlineAt, packs, proxyUrl,
      }, emit, signal), { deadlineAt: frame.deadlineAt, connection, secrets: [pairToken, this.options.pairToken] })
    } else if (frame.type === 'vm.stop') {
      if (typeof frame.requestId !== 'string' || typeof frame.name !== 'string') return
      this.vmTask(frame.requestId, send, (emit, signal) => this.vm.stop(frame.name, emit, signal), { deadlineAt: frame.deadlineAt, connection, secrets: [this.options.pairToken] })
    } else if (frame.type === 'vm.delete') {
      if (typeof frame.requestId !== 'string' || typeof frame.name !== 'string') return
      this.vmTask(frame.requestId, send, (emit, signal) => this.vm.remove(frame.name, emit, signal), { deadlineAt: frame.deadlineAt, connection, secrets: [this.options.pairToken] })
    } else if (frame.type === 'vm.health_check') {
      if (typeof frame.requestId !== 'string' || typeof frame.name !== 'string') return
      this.vmTask(frame.requestId, send, (emit, signal) => this.vm.healthCheck(frame.name ?? '', emit, signal), { deadlineAt: frame.deadlineAt, connection, secrets: [this.options.pairToken] })
    } else if (frame.type === 'vm.apply_isolation') {
      if (typeof frame.requestId !== 'string' || typeof frame.name !== 'string') return
      const profile = frame.profile
      const isolationName = frame.name
      this.vmTask(frame.requestId, send, (emit, signal) => this.vm.applyIsolation(isolationName, profile, emit, signal), { deadlineAt: frame.deadlineAt, connection, secrets: [this.options.pairToken] })
    } else if (frame.type === 'vm.launch_browser') {
      if (typeof frame.requestId !== 'string' || typeof frame.name !== 'string') return
      const url = typeof frame.url === 'string' ? frame.url : undefined
      const browserName = frame.name
      const browserUrl = url
      this.vmTask(frame.requestId, send, (emit, signal) => this.vm.launchBrowser(browserName, browserUrl ?? '', emit, signal), { deadlineAt: frame.deadlineAt, connection, secrets: [this.options.pairToken] })
    }
  }
}
