import { execFile } from 'node:child_process'
import { isIP, isIPv4 } from 'node:net'
import { performance } from 'node:perf_hooks'
import { promisify } from 'node:util'
import { lanAddresses, scanUdpPeers } from '@agent-mesh/node-agent'
import { DISCOVERY_PORT, type HostNode, type LanPeerDevice } from '@agent-mesh/shared'

const exec = promisify(execFile)

export function validPingTarget(target: unknown): target is string {
  if (typeof target !== 'string' || !target || target.length > 253) return false
  if (/^[a-f0-9:.]+$/iu.test(target) && isIP(target)) return true
  if (/^[\d.]+$/u.test(target)) return false
  return target.replace(/\.$/u, '').split('.').every(label => /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/iu.test(label))
}

export async function systemPing(target: string) {
  const windows = process.platform === 'win32'
  const args = windows ? ['-n', '1', '-w', '1500', target] : ['-c', '1', target]
  const began = performance.now()
  try {
    const { stdout } = await exec(windows ? 'ping.exe' : 'ping', args, { timeout: 2_500, windowsHide: true })
    const timing = stdout.match(/[=<]\s*(\d+(?:\.\d+)?)\s*ms\b/iu)
    const reachable = !windows || !!timing || /\bTTL\s*=/iu.test(stdout)
    return { target, reachable, rttMs: reachable ? (timing ? Number(timing[1]) : Math.round(performance.now() - began)) : null }
  } catch {
    return { target, reachable: false, rttMs: null }
  }
}

function isLanUnicast(ip: string): boolean {
  if (!isIPv4(ip)) return false
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some(part => !Number.isInteger(part) || part < 0 || part > 255)) return false
  const [a, b, , d] = parts as [number, number, number, number]
  if (a === 127 || a === 0 || a >= 224) return false
  if (a === 169 && b === 254) return false
  if (d === 0 || d === 255) return false
  return true
}

export async function listArpLanIps(): Promise<string[]> {
  try {
    const { stdout } = await exec(process.platform === 'win32' ? 'arp.exe' : 'arp', ['-a'], { timeout: 3_000, windowsHide: true })
    const own = new Set(lanAddresses())
    const found = new Set<string>()
    for (const match of stdout.matchAll(/\b(\d{1,3}(?:\.\d{1,3}){3})\b/gu)) {
      const ip = match[1]!
      if (isLanUnicast(ip) && !own.has(ip)) found.add(ip)
    }
    return [...found].slice(0, 36)
  } catch {
    return []
  }
}

async function mapLimited<T, R>(items: T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let cursor = 0
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++
      results[index] = await work(items[index]!)
    }
  }))
  return results
}

export async function scanLanPeers(
  hosts: HostNode[],
  options: { discoveryPort?: number; ping?: typeof systemPing; skipArp?: boolean } = {},
): Promise<LanPeerDevice[]> {
  const ping = options.ping ?? systemPing
  const timestamp = new Date().toISOString()
  const devices = new Map<string, LanPeerDevice>()

  // 1. Seed with all paired hosts (local + remote).
  for (const host of hosts) {
    const ip = host.primaryIp || host.ips[0] || (host.isLocal ? '127.0.0.1' : host.id)
    devices.set(ip, {
      ip,
      hostId: host.id,
      name: host.name,
      label: host.label,
      tags: host.tags,
      hostname: host.hostname,
      paired: true,
      reachable: host.status === 'online',
      rttMs: host.rttMs,
      source: 'host',
      platform: host.platform,
      detectedProviders: host.detectedProviders,
      lastSeenAt: host.lastSeenAt,
    })
  }

  // 2. LocalSend-style UDP peer broadcast discovery + OS ARP LAN neighbor table in parallel.
  const [udpPeers, arpIps] = await Promise.all([
    scanUdpPeers({ port: options.discoveryPort ?? DISCOVERY_PORT, timeoutMs: 1_200 }).catch(() => []),
    options.skipArp ? Promise.resolve([]) : listArpLanIps(),
  ])

  for (const peer of udpPeers) {
    const matchedHost = hosts.find(host => host.id === peer.hostId || host.ips.includes(peer.ip) || host.primaryIp === peer.ip)
    const key = matchedHost ? (matchedHost.primaryIp || matchedHost.ips[0] || peer.ip) : peer.ip
    const existing = devices.get(key)
    devices.set(key, {
      ip: peer.ip,
      hostId: matchedHost?.id ?? peer.hostId,
      name: matchedHost?.name ?? peer.name ?? peer.hostname,
      label: matchedHost?.label ?? existing?.label,
      tags: matchedHost?.tags ?? peer.tags ?? existing?.tags,
      hostname: peer.hostname ?? matchedHost?.hostname,
      paired: !!matchedHost,
      reachable: true,
      rttMs: existing?.rttMs ?? null,
      source: matchedHost ? 'host' : 'udp',
      platform: peer.platform ?? matchedHost?.platform,
      detectedProviders: peer.detectedProviders.length ? peer.detectedProviders : existing?.detectedProviders,
      lastSeenAt: timestamp,
    })
  }

  // 3. Ping newly discovered ARP LAN IPs (concurrently, fast) so fresh PCs/Win11 VMs appear automatically.
  const knownHostIps = new Set(hosts.flatMap(host => [host.primaryIp, ...host.ips].filter(Boolean)))
  const candidates = arpIps.filter(ip => !devices.has(ip) && !knownHostIps.has(ip))
  if (candidates.length) {
    const probes = await mapLimited(candidates, 12, ip => ping(ip))
    for (const probe of probes) {
      if (!probe.reachable) continue
      devices.set(probe.target, {
        ip: probe.target,
        paired: false,
        reachable: true,
        rttMs: probe.rttMs,
        source: 'arp',
        lastSeenAt: timestamp,
      })
    }
  }

  return [...devices.values()].sort((a, b) => {
    const rank = (d: LanPeerDevice) => (d.paired && d.reachable ? 0 : d.source === 'udp' ? 1 : d.reachable ? 2 : 3)
    const diff = rank(a) - rank(b)
    return diff !== 0 ? diff : a.ip.localeCompare(b.ip)
  })
}
