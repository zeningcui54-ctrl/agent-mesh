import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { createSocket } from 'node:dgram'
import { isIPv4 } from 'node:net'
import { networkInterfaces } from 'node:os'
import { DISCOVERY_PEER_REQUEST, DISCOVERY_PORT, DISCOVERY_REQUEST, PROTOCOL_VERSION, PROVIDERS, type DetectedProvider } from '@agent-mesh/shared'

// Real LAN adapters must win over virtual TUN/proxy adapters. The rank is
// deterministic: ordinary 192.168 hosts first, then 10/8 and 172.16/12, then
// 192.168.x.1 style gateways, other addresses, and finally the 198.18/15
// proxy TUN range and 169.254/16 link-local range.
export function lanAddressRank(address: string): number {
  if (!isIPv4(address)) return 70
  const [first, second, , fourth] = address.split('.').map(Number)
  if (first === 192 && second === 168) return fourth === 1 ? 30 : 0
  if (first === 10) return 10
  if (first === 172 && second! >= 16 && second! <= 31) return 20
  if (first === 198 && (second === 18 || second === 19)) return 50
  if (first === 169 && second === 254) return 60
  return 40
}

export function sortLanAddresses(addresses: Iterable<string>): string[] {
  const numeric = (address: string) => isIPv4(address)
    ? address.split('.').map(Number)
    : [999, 999, 999, 999]
  return [...new Set(addresses)].sort((left, right) => {
    const byRank = lanAddressRank(left) - lanAddressRank(right)
    if (byRank !== 0) return byRank
    const a = numeric(left)
    const b = numeric(right)
    for (let index = 0; index < 4; index++) {
      const delta = a[index]! - b[index]!
      if (delta !== 0) return delta
    }
    return left.localeCompare(right)
  })
}

export function lanAddresses(): string[] {
  return sortLanAddresses(Object.values(networkInterfaces()).flatMap(entries => entries ?? [])
    .filter(info => info.family === 'IPv4' && !info.internal).map(info => info.address))
}

function broadcastAddresses(): string[] {
  const addresses = new Set(['255.255.255.255'])
  for (const entries of Object.values(networkInterfaces())) {
    for (const info of entries ?? []) {
      if (info.family !== 'IPv4' || info.internal) continue
      const mask = info.netmask.split('.').map(Number)
      addresses.add(info.address.split('.').map((part, index) => Number(part) | (255 ^ mask[index]!)).join('.'))
    }
  }
  return [...addresses]
}

function pairProof(token: string, nonce: string, port: number) {
  return createHmac('sha256', token).update(`${DISCOVERY_REQUEST}:${nonce}:${port}`).digest()
}

export function discoverHub(options: { port?: number; signal?: AbortSignal; timeoutMs?: number; pairToken?: string } = {}): Promise<string> {
  const { port = DISCOVERY_PORT, signal, timeoutMs = 3_000, pairToken } = options
  const nonce = pairToken ? randomBytes(16).toString('hex') : undefined
  const probe = nonce ? `${DISCOVERY_REQUEST}:${nonce}` : DISCOVERY_REQUEST
  signal?.throwIfAborted()
  return new Promise((resolve, reject) => {
    const socket = createSocket('udp4')
    let settled = false
    const finish = (error?: unknown, url?: string) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      try { socket.close() } catch { /* ignore close errors during settlement */ }
      if (url) resolve(url)
      else reject(error)
    }
    const abort = () => finish(signal?.reason)
    const timer = setTimeout(() => finish(new Error('No Hub answered LAN discovery')), timeoutMs)
    signal?.addEventListener('abort', abort, { once: true })
    socket.on('error', finish)
    socket.on('message', (message, info) => {
      try {
        const advert = JSON.parse(message.toString())
        if (advert?.type !== 'agent-mesh:hub' || advert.version !== PROTOCOL_VERSION || !Number.isInteger(advert.port) || advert.port < 1 || advert.port > 65535) return
        if (pairToken && nonce && (advert.nonce !== nonce || typeof advert.proof !== 'string' || !/^[a-f0-9]{64}$/u.test(advert.proof)
          || !timingSafeEqual(Buffer.from(advert.proof, 'hex'), pairProof(pairToken, nonce, advert.port)))) return
        finish(undefined, `http://${info.address}:${advert.port}`)
      } catch { /* Ignore datagrams from other applications. */ }
    })
    socket.bind(0, () => {
      if (settled) return
      try {
        socket.setBroadcast(true)
        socket.send(probe, port, '127.0.0.1', () => {})
        for (const target of broadcastAddresses()) socket.send(probe, port, target, () => {})
      } catch (error) { finish(error) }
    })
  })
}

export async function startDiscovery(hubPort: number, port = DISCOVERY_PORT, options: { bindAddress?: string; getPairToken?: () => string } = {}): Promise<() => Promise<void>> {
  const socket = createSocket({ type: 'udp4', reuseAddr: true })
  const advert = { type: 'agent-mesh:hub', version: PROTOCOL_VERSION, port: hubPort }
  const payload = JSON.stringify(advert)
  socket.on('message', (message, info) => {
    const probe = message.toString()
    if (probe === DISCOVERY_REQUEST) {
      try { socket.send(payload, info.port, info.address, () => {}) } catch { /* ignore transient adapter errors */ }
      return
    }
    if (!probe.startsWith(`${DISCOVERY_REQUEST}:`)) return
    const nonce = probe.slice(DISCOVERY_REQUEST.length + 1)
    const token = options.getPairToken?.()
    if (!token || !/^[0-9a-f]{32}$/u.test(nonce)) return
    const proof = pairProof(token, nonce, hubPort).toString('hex')
    try { socket.send(JSON.stringify({ ...advert, nonce, proof }), info.port, info.address, () => {}) } catch { /* ignore transient adapter errors */ }
  })
  await new Promise<void>((resolve, reject) => {
    socket.once('error', reject)
    socket.bind(port, options.bindAddress, () => {
      socket.removeListener('error', reject)
      let lastErrorLoggedAt = 0
      socket.on('error', (error: Error) => {
        const now = Date.now()
        if (now - lastErrorLoggedAt < 60_000) return
        lastErrorLoggedAt = now
        const code = (error as NodeJS.ErrnoException).code
        console.warn(`AgentMesh discovery socket error: ${code ?? error.name}`)
      })
      try { socket.setBroadcast(true); resolve() } catch (error) { reject(error) }
    })
  }).catch(error => {
    try { socket.close() } catch { /* ignore close errors during bind failure */ }
    throw error
  })
  // The receive port also accepts unicast discovery probes from nodes.
  const announce = () => {
    if (options.bindAddress && isIPv4(options.bindAddress) && options.bindAddress.startsWith('127.')) return
    for (const target of broadcastAddresses()) {
      try { socket.send(payload, port, target, () => {}) } catch { /* ignore transient adapter errors */ }
    }
  }
  announce()
  const announcements = setInterval(announce, 5_000)
  return () => new Promise(resolve => { clearInterval(announcements); try { socket.close(() => resolve()) } catch { resolve() } })
}

export interface PeerAdvert {
  ip: string
  hostId?: string
  name?: string
  hostname?: string
  platform?: string
  tags?: string[]
  detectedProviders: DetectedProvider[]
}

export async function startPeerBeacon(getSnapshot: () => Omit<PeerAdvert, 'ip'>, port = DISCOVERY_PORT): Promise<() => Promise<void>> {
  const socket = createSocket({ type: 'udp4', reuseAddr: true })
  socket.on('message', (message, info) => {
    if (message.toString() !== DISCOVERY_PEER_REQUEST) return
    const snapshot = getSnapshot()
    const payload = JSON.stringify({ type: 'agent-mesh:peer', version: PROTOCOL_VERSION, ...snapshot })
    try { socket.send(payload, info.port, info.address, () => {}) } catch { /* ignore transient adapter errors */ }
  })
  await new Promise<void>((resolve, reject) => {
    socket.once('error', reject)
    socket.bind(port, () => {
      socket.removeListener('error', reject)
      let lastErrorLoggedAt = 0
      socket.on('error', (error: Error) => {
        const now = Date.now()
        if (now - lastErrorLoggedAt < 60_000) return
        lastErrorLoggedAt = now
        const code = (error as NodeJS.ErrnoException).code
        console.warn(`AgentMesh peer beacon socket error: ${code ?? error.name}`)
      })
      try { socket.setBroadcast(true) } catch { /* ignore */ }
      resolve()
    })
  }).catch(() => {
    try { socket.close() } catch { /* ignore close errors during bind failure */ }
    return undefined
  })
  return () => new Promise(resolve => { try { socket.close(() => resolve()) } catch { resolve() } })
}

export function scanUdpPeers(options: { port?: number; timeoutMs?: number } = {}): Promise<PeerAdvert[]> {
  const { port = DISCOVERY_PORT, timeoutMs = 1_200 } = options
  return new Promise(resolve => {
    const socket = createSocket('udp4')
    const peers = new Map<string, PeerAdvert>()
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { socket.close() } catch { /* ignore */ }
      resolve([...peers.values()])
    }
    const timer = setTimeout(finish, timeoutMs)
    socket.on('error', finish)
    socket.on('message', (message, info) => {
      try {
        const data = JSON.parse(message.toString())
        if (data?.type !== 'agent-mesh:peer' || data.version !== PROTOCOL_VERSION) return
        const detectedProviders: DetectedProvider[] = Array.isArray(data.detectedProviders)
          ? data.detectedProviders.filter((item: DetectedProvider) => item && PROVIDERS.includes(item.provider) && typeof item.installed === 'boolean')
          : []
        peers.set(info.address, {
          ip: info.address,
          hostId: typeof data.hostId === 'string' ? data.hostId : undefined,
          name: typeof data.name === 'string' ? data.name : undefined,
          hostname: typeof data.hostname === 'string' ? data.hostname : undefined,
          platform: typeof data.platform === 'string' ? data.platform : undefined,
          tags: Array.isArray(data.tags) ? data.tags.filter((tag: unknown): tag is string => typeof tag === 'string' && !!tag.trim()).slice(0, 12) : undefined,
          detectedProviders,
        })
      } catch { /* ignore unrelated packets */ }
    })
    socket.bind(0, () => {
      if (settled) return
      try {
        socket.setBroadcast(true)
        socket.send(DISCOVERY_PEER_REQUEST, port, '127.0.0.1', () => {})
        for (const target of broadcastAddresses()) socket.send(DISCOVERY_PEER_REQUEST, port, target, () => {})
      } catch { finish() }
    })
  })
}
