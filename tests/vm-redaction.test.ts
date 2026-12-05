import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { afterEach, describe, expect, test } from 'vitest'
import { WebSocket, WebSocketServer } from 'ws'
import { NodeAgentClient, type Adapter, type VmProvider } from '@agent-mesh/node-agent'
import type { NodeToHub, VmEnvStatus } from '@agent-mesh/shared'

const cleanup: (() => Promise<unknown>)[] = []
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close() })

function mockAdapter(): Adapter {
  return {
    provider: 'codex',
    detect: async () => ({ provider: 'codex', installed: false }),
    checkAuth: async () => ({ status: 'unknown' }),
    startLogin: async () => ({ status: 'unknown' }),
    runTurn: async () => ({ status: 'completed', content: '' }),
    abort: () => undefined,
  }
}

describe('node-side VM log redaction', () => {
  test('never sends a token fragment when a log message or result crosses the 4000 character cut', async () => {
    const server = createServer()
    const wss = new WebSocketServer({ server })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('no test port')
    const url = `http://127.0.0.1:${address.port}`
    cleanup.push(async () => {
      for (const client of wss.clients) client.terminate()
      await new Promise<void>(resolve => wss.close(() => resolve()))
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    })

    const token = randomUUID()
    const messages: NodeToHub[] = []
    let peer: WebSocket | undefined
    const nodeId = 'redaction-node'
    wss.on('connection', socket => {
      peer = socket
      socket.on('message', raw => {
        const frame = JSON.parse(raw.toString()) as NodeToHub
        messages.push(frame)
        if (frame.type === 'node.register') socket.send(JSON.stringify({ type: 'node.registered', hostId: nodeId }))
      })
    })

    const vm = { name: 'amesh-linux-1', label: 'linux-1', engine: 'wsl2' as const, state: 'stopped' as const, version: 2 }
    const env = (): VmEnvStatus => ({
      engine: 'wsl2', supported: true, wslInstalled: true, defaultVersion: 2, templateDistros: ['Ubuntu'],
      baseImageCached: true, vms: [{ ...vm }],
    })
    const provider: VmProvider = {
      engine: 'wsl2',
      inspect: async () => env(),
      setup: async () => ({ ok: true }),
      create: async () => ({ ok: true }),
      start: async () => ({ ok: true }),
      stop: async (name, emit) => {
        if (name === 'amesh-fail') throw new Error(`stop failed for ${token}`)
        const prefix = 'x'.repeat(3990)
        emit(`${prefix}${token}`)
        return { ok: true, detail: `${prefix}${token}`, env: { ...env(), detail: `Authorization: Bearer ${token}` } }
      },
      remove: async () => ({ ok: true }),
    }
    const node = new NodeAgentClient({
      id: nodeId, nodeKey: randomUUID(), pairToken: token, hubUrl: url,
      enablePeerBeacon: false, rescanIntervalMs: 0, adapters: new Map([['codex', mockAdapter()]]), vmProvider: provider,
    }).start()
    cleanup.push(() => node.stop())
    await expect.poll(() => messages.some(frame => frame.type === 'node.register')).toBe(true)

    peer!.send(JSON.stringify({ type: 'vm.stop', requestId: 'redact-ok', name: 'amesh-linux-1' }))
    peer!.send(JSON.stringify({ type: 'vm.stop', requestId: 'redact-fail', name: 'amesh-fail' }))
    await expect.poll(() => messages.filter(frame => frame.type === 'vm.complete').length).toBe(2)

    const events = messages.filter((frame): frame is Extract<NodeToHub, { type: 'vm.event' }> => frame.type === 'vm.event')
    expect(events.length).toBeGreaterThan(0)
    for (const event of events) {
      expect(event.message).not.toContain(token)
      expect(event.message).not.toContain(token.slice(0, 10))
      expect(event.message).not.toContain(token.slice(10))
    }
    expect(events.some(event => event.message.includes('***'))).toBe(true)

    const completed = messages.filter((frame): frame is Extract<NodeToHub, { type: 'vm.complete' }> => frame.type === 'vm.complete')
    const okResult = completed.find(frame => frame.requestId === 'redact-ok')!.result
    expect(okResult.detail).not.toContain(token)
    expect(okResult.detail).not.toContain(token.slice(0, 10))
    expect(okResult.detail).toContain('***')
    expect(okResult.env?.detail).toBe('Authorization: Bearer ***')
    const failed = completed.find(frame => frame.requestId === 'redact-fail')!.result
    expect(failed.detail).not.toContain(token)
    expect(failed.detail).toContain('***')
  })
})
