import { createServer, type IncomingMessage } from 'node:http'
import { isIPv4 } from 'node:net'
import { networkInterfaces, type NetworkInterfaceInfo } from 'node:os'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import express, { type ErrorRequestHandler } from 'express'
import { WebSocket, WebSocketServer } from 'ws'
import { NodeAgentClient, lanAddresses, startDiscovery } from '@agent-mesh/node-agent'
import { DISCOVERY_PORT, type HostNode, type HubToUi } from '@agent-mesh/shared'
import { mountApi } from './api.js'
import { installCliCommand, installCliScript, installWslCommand, installWslScript, joinCommand, joinLinuxCommand, joinLinuxScript, joinLinuxScriptSha256, joinScript } from './bootstrap.js'
import { NodeBroker, tokenMatches } from './broker.js'
import { HttpError } from './errors.js'
import { systemPing } from './network.js'
import { DiscussionOrchestrator } from './orchestrator.js'
import { PipelineOrchestrator } from './pipeline-orchestrator.js'
import { JsonStore, newToken } from './store.js'
import { WorkerManager } from './worker-manager.js'

export interface HubOptions {
  port?: number
  host?: string
  dataDir?: string
  discoveryPort?: number
  disableDiscovery?: boolean
  disableLocalNode?: boolean
  adminToken?: string
  ping?: typeof systemPing
}

function loopback(address?: string) {
  const host = address?.replace(/^::ffff:/u, '')
  return host === '::1' || (host && isIPv4(host) && host.startsWith('127.')) ? true : false
}

function safeErrorSummary(error: unknown) {
  if (typeof error !== 'object' || error === null) return 'unknown-error'
  const record = error as Record<string, unknown>
  const fields: string[] = []
  for (const key of ['name', 'code', 'errno', 'syscall', 'status'] as const) {
    const field = record[key]
    if (typeof field === 'string' || typeof field === 'number') fields.push(`${key}=${String(field)}`)
  }
  return fields.length ? fields.join(' ') : 'unknown-error'
}

function localHostname(request: IncomingMessage) {
  try {
    const host = new URL(`http://${request.headers.host}`).hostname
    return host === 'localhost' || loopback(host.replace(/^\[|\]$/gu, ''))
  } catch { return false }
}

function originMatches(request: IncomingMessage) {
  const origin = request.headers.origin
  if (!origin) return true
  try { return new URL(origin).host === request.headers.host } catch { return false }
}

function bearer(request: IncomingMessage) { return /^Bearer (.+)$/iu.exec(request.headers.authorization ?? '')?.[1] }

function ipv4ToInt(address: string) {
  return address.split('.').reduce((value, part) => ((value << 8) | Number(part)) >>> 0, 0) >>> 0
}

/**
 * Picks a local IPv4 address whose real netmask contains the target host.
 * This replaces the old `/24` prefix guess, which fails on /16 or /22 LANs.
 */
export function hubAddressForTarget(targetIps: readonly string[], port: number, interfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces()) {
  const candidates: { address: string; netmask: string }[] = []
  for (const list of Object.values(interfaces)) {
    for (const item of list ?? []) {
      if (item.family !== 'IPv4' || item.internal || !isIPv4(item.address) || !isIPv4(item.netmask)) continue
      candidates.push({ address: item.address, netmask: item.netmask })
    }
  }
  for (const ip of targetIps) {
    if (!isIPv4(ip)) continue
    const target = ipv4ToInt(ip)
    for (const candidate of candidates) {
      const mask = ipv4ToInt(candidate.netmask)
      if (((target & mask) >>> 0) === ((ipv4ToInt(candidate.address) & mask) >>> 0)) return `http://${candidate.address}:${port}`
    }
  }
  return undefined
}

export async function startHub(options: HubOptions = {}) {
  const host = options.host ?? process.env.HOST ?? '0.0.0.0'
  const port = options.port ?? Number(process.env.PORT ?? 3890)
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid Hub port')
  const approvedToken = options.adminToken ?? process.env.AGENT_MESH_ADMIN_TOKEN
  const localKey = newToken()
  const store = await JsonStore.open(options.dataDir ?? process.env.AGENT_MESH_DATA_DIR ?? resolve('.agent-mesh'))
  const app = express()
  const server = createServer(app)
  const ws = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024 })
  ws.on('error', error => console.error('AgentMesh WebSocket server error:', safeErrorSummary(error)))
  const ui = new Set<WebSocket>()
  let ready = false
  const push = (frame: HubToUi) => {
    if (!ui.size) return
    const payload = JSON.stringify(frame)
    for (const socket of ui) if (socket.readyState === WebSocket.OPEN) {
      if (socket.bufferedAmount > 8 * 1024 * 1024) socket.terminate()
      else {
        try { socket.send(payload, error => { if (error) socket.terminate() }) } catch { socket.terminate() }
      }
    }
  }
  let actualPort = port
  const broker = new NodeBroker(store, push, localKey, () => actualPort)
  const discussions = new DiscussionOrchestrator(store, broker, push)
  const workers = new WorkerManager(store, broker, push)
  const pipelines = new PipelineOrchestrator(store, broker, push)
  const permitsAdmin = (request: IncomingMessage, token = bearer(request)) => {
    if (!originMatches(request)) return false
    return (loopback(request.socket.remoteAddress) && localHostname(request)) || (!!approvedToken && tokenMatches(token, approvedToken))
  }
  const hubEndpoint = (request: IncomingMessage, target?: HostNode) => {
    const lan = lanAddresses()
    if (target) {
      const match = hubAddressForTarget(target.ips ?? [], actualPort)
      if (match) return match
    }
    const connectedAddress = request.socket.localAddress?.replace(/^::ffff:/u, '')
    const bound = isIPv4(host) && host !== '0.0.0.0' ? host : undefined
    const ip = (connectedAddress && lan.includes(connectedAddress) ? connectedAddress : undefined)
      ?? (bound && bound !== '127.0.0.1' ? bound : undefined) ?? lan[0] ?? '127.0.0.1'
    return `http://${ip}:${actualPort}`
  }

  app.disable('x-powered-by')
  app.get('/api/health', (_request, response) => response.json({ status: 'ok', service: 'agent-mesh', ready, hostsOnline: store.state.hosts.filter(node => node.status === 'online').length }))
  app.get('/bootstrap/join.ps1', async (request, response) => {
    if (!originMatches(request) || (!permitsAdmin(request) && !tokenMatches(bearer(request), store.state.pairToken))) throw new HttpError(401, 'Pairing token required')
    response.set('Cache-Control', 'no-store').type('text/plain').send(await joinScript(hubEndpoint(request), store.state.pairToken))
  })
  app.get('/bootstrap/install-cli.ps1', (request, response) => {
    if (!originMatches(request) || (!permitsAdmin(request) && !tokenMatches(bearer(request), store.state.pairToken))) throw new HttpError(401, 'Pairing token required')
    response.set('Cache-Control', 'no-store').type('text/plain').send(installCliScript())
  })
  app.get('/bootstrap/install-wsl.ps1', (request, response) => {
    // This script carries no secrets and installs only allowlisted distros.
    if (!originMatches(request)) throw new HttpError(401, 'Origin not allowed')
    response.set('Cache-Control', 'no-store').type('text/plain').send(installWslScript())
  })
  app.get('/bootstrap/join-linux.sh', async (request, response) => {
    const token = bearer(request)
    if (!originMatches(request) || (!permitsAdmin(request) && !tokenMatches(token, store.state.pairToken) && !broker.validVmJoinToken(token))) {
      throw new HttpError(401, 'Pairing token required')
    }
    response.set('Cache-Control', 'no-store').type('text/plain').send(await joinLinuxScript())
  })
  app.use('/api', (request, response, next) => {
    if (!permitsAdmin(request)) { response.status(401).json({ error: 'Hub administration requires localhost or AGENT_MESH_ADMIN_TOKEN' }); return }
    response.set('Cache-Control', 'no-store')
    next()
  })
  app.use('/api', express.json({ limit: '1mb' }))
  app.get('/api/network/info', async (request, response, next) => {
    try {
      const hub = hubEndpoint(request)
      const pairToken = store.state.pairToken
      const scriptSha256 = await joinLinuxScriptSha256()
      response.json({
        ips: lanAddresses(), port: actualPort, discoveryPort: options.discoveryPort ?? DISCOVERY_PORT, hubUrl: hub, pairToken,
        joinCommand: joinCommand(hub, pairToken), installCliCommand: installCliCommand(hub, pairToken),
        joinLinuxCommand: joinLinuxCommand(hub, scriptSha256), installWslCommand: installWslCommand(hub),
      })
    } catch (error) {
      next(error)
    }
  })
  mountApi(app, store, broker, discussions, workers, pipelines, push, options.ping, options.discoveryPort, hubEndpoint)
  app.use('/api', (_request, response) => response.status(404).json({ error: 'Unknown API endpoint' }))
  const webRoot = fileURLToPath(new URL('../../web-ui/dist/', import.meta.url))
  app.use(express.static(webRoot))
  // Support a future UI using client-side routing.
  app.get('/{*path}', (request, response, next) => {
    if (!request.accepts('html') || request.path.includes('.')) { next(); return }
    response.sendFile(resolve(webRoot, 'index.html'), error => { if (error) next() })
  })
  const handleError: ErrorRequestHandler = (error, _request, response, next) => {
    if (response.headersSent) { next(error); return }
    if (error instanceof HttpError) { response.status(error.status).json({ error: error.message }); return }
    if (error?.type === 'entity.parse.failed') { response.status(400).json({ error: 'Invalid JSON body' }); return }
    if (error?.type === 'entity.too.large') { response.status(413).json({ error: 'Request body too large' }); return }
    console.error('AgentMesh request failed:', safeErrorSummary(error))
    response.status(500).json({ error: 'Hub request failed' })
  }
  app.use(handleError)

  server.on('upgrade', (request, socket, head) => {
    socket.on('error', () => socket.destroy())
    if (!ready) { socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n'); return }
    let path: URL
    try { path = new URL(request.url ?? '/', 'http://localhost') } catch { socket.destroy(); return }
    if (path.pathname === '/ws/node') {
      if (!originMatches(request) || request.headers.origin) { socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); return }
      ws.handleUpgrade(request, socket, head, client => broker.accept(client, loopback(request.socket.remoteAddress)))
    } else if (path.pathname === '/ws/ui') {
      if (!permitsAdmin(request, bearer(request) ?? path.searchParams.get('token') ?? undefined)) { socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n'); return }
      ws.handleUpgrade(request, socket, head, client => {
        ui.add(client)
        client.on('error', () => client.terminate())
        client.once('close', () => ui.delete(client))
        client.on('message', raw => {
          try {
            if (JSON.parse(raw.toString())?.type === 'ui.ping') {
              try { client.send(JSON.stringify({ type: 'ui.pong' }), error => { if (error) client.terminate() }) } catch { client.terminate() }
            }
          } catch { client.close(1007, 'Invalid UI frame') }
        })
        try { client.send(JSON.stringify({ type: 'ui.ready' }), error => { if (error) client.terminate() }) } catch { client.terminate() }
      })
    } else socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => { server.removeListener('error', reject); resolve() })
  })
  server.on('error', error => console.error('AgentMesh HTTP server error:', safeErrorSummary(error)))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Hub could not determine its bound port')
  actualPort = address.port
  const advertisedHost = host === '0.0.0.0' ? '127.0.0.1' : host === '::' ? '::1' : host
  const url = `http://${advertisedHost.includes(':') ? `[${advertisedHost}]` : advertisedHost}:${actualPort}`
  let stopDiscovery: (() => Promise<void>) | undefined
  let localNode: NodeAgentClient | undefined
  try {
    if (!(options.disableDiscovery ?? process.env.DISABLE_DISCOVERY === '1')) {
      const bindAddress = isIPv4(address.address) && address.address !== '0.0.0.0' ? address.address : undefined
      stopDiscovery = await startDiscovery(actualPort, options.discoveryPort, { bindAddress, getPairToken: () => store.state.pairToken })
    }
    if (!(options.disableLocalNode ?? process.env.DISABLE_LOCAL_NODE === '1')) {
      localNode = new NodeAgentClient({ id: 'local', nodeKey: newToken(), localKey, pairToken: store.state.pairToken, hubUrl: url }).start()
    }
  } catch (error) {
    await stopDiscovery?.()
    for (const client of ws.clients) client.terminate()
    try { ws.close() } catch { /* ignore websocket close errors during rollback */ }
    ;(server as { closeAllConnections?: () => void }).closeAllConnections?.()
    await Promise.race([
      new Promise<void>(resolve => server.close(() => resolve())),
      new Promise<void>(resolve => setTimeout(resolve, 2_000)),
    ])
    throw error
  }
  ready = true
  let closing: Promise<void> | undefined
  const close = () => closing ??= (async () => {
    ready = false
    const httpClosed = new Promise<void>(resolve => server.close(() => resolve()))
    broker.closeAuth()
    try {
      await Promise.race([
        Promise.allSettled([discussions.shutdown(), workers.shutdown(), pipelines.shutdown()]),
        new Promise<void>(resolve => setTimeout(resolve, 4_000)),
      ])
    } finally {
      const websocketClosed = new Promise<void>(resolve => ws.close(() => resolve()))
      broker.close()
      for (const socket of ui) socket.terminate()
      ;(server as { closeAllConnections?: () => void }).closeAllConnections?.()
      await Promise.allSettled([httpClosed, websocketClosed, stopDiscovery?.(), localNode?.stop()])
      await store.save().catch(() => {})
    }
  })()
  return { app, server, url, port: actualPort, store, close }
}
