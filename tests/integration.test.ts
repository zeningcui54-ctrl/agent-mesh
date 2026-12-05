import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { createSocket } from 'node:dgram'
import { lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { createServer, request as httpRequest, type RequestListener } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { afterEach, expect, test, vi } from 'vitest'
import { WebSocket, WebSocketServer } from 'ws'
import { NodeAgentClient, discoverHub, type Adapter, type VmProvider } from '@agent-mesh/node-agent'
import { startHub, hubAddressForTarget, type HubOptions } from '@agent-mesh/hub-server'
import { NodeBroker } from '../packages/hub-server/src/broker.js'
import { JsonStore } from '../packages/hub-server/src/store.js'
import { PROTOCOL_VERSION, websocketUrl, type AgentAccount, type HostFsListResult, type HostNode, type HubToNode, type HubToUi, type LanPeerDevice, type LoginOptions, type NodeToHub, type PipelinePreset, type PipelineRun, type Room, type RoomMessage, type TurnRequest, type VmBrowserLaunchResult, type VmEnvHealthReport, type VmEnvStatus, type VmInstance, type VmIsolationProfile, type WorkerDispatch } from '@agent-mesh/shared'

const execute = promisify(execFile)
const cleanup: (() => Promise<unknown>)[] = []
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close() })

async function setup(options: HubOptions = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'agent-mesh-hub-test-'))
  cleanup.push(() => rm(dataDir, { recursive: true, force: true }))
  const hub = await startHub({ port: 0, host: '127.0.0.1', dataDir, disableDiscovery: true, disableLocalNode: true, ...options })
  cleanup.push(hub.close)
  const api = async <T>(path: string, body?: object, method = body ? 'POST' : 'GET'): Promise<T> => {
    const response = await fetch(`${hub.url}${path}`, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
    if (!response.ok) throw new Error(`${response.status} ${await response.text()}`)
    if (response.status === 204) return undefined as T
    return await response.json()
  }
  const pair = await api<{ pairToken: string; joinCommand: string }>('/api/network/info')
  return { hub, api, pair, dataDir }
}

function mockAdapter(name: string, requests: TurnRequest[], aborts: string[] = []): Adapter {
  const active = new Map<string, AbortController>()
  return {
    provider: 'codex',
    detect: async () => ({ provider: 'codex', installed: true, version: 'mock' }),
    checkAuth: async () => ({ status: 'logged_in' }),
    startLogin: async (_account, emit) => {
      emit({ type: 'verification', url: 'https://example.test/device', code: 'MESH-1234' })
      return { status: 'logged_in' }
    },
    runTurn: async (request, emit) => {
      requests.push(request)
      const controller = new AbortController()
      active.set(request.id, controller)
      const threadId = request.threadId ?? `${name}-${request.id}`
      try {
        emit({ type: 'thread', threadId })
        emit({ type: 'text', delta: `${name} says ` })
        await delay(request.prompt.includes('WAIT_FOR_ABORT') ? 25_000 : 35, undefined, { signal: controller.signal })
        emit({ type: 'text', delta: 'hello' })
        return { status: 'completed', threadId, content: `${name} says hello` }
      } catch {
        return { status: 'aborted', content: '' }
      } finally { active.delete(request.id) }
    },
    abort: id => { aborts.push(id); active.get(id)?.abort() },
  }
}

async function subscribe(url: string) {
  const socket = new WebSocket(websocketUrl(url, '/ws/ui'))
  const events: HubToUi[] = []
  socket.on('message', raw => events.push(JSON.parse(raw.toString())))
  await new Promise<void>((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject) })
  cleanup.push(async () => {
    if (socket.readyState === WebSocket.CLOSED) return
    await new Promise<void>(resolve => { socket.once('close', resolve); socket.terminate() })
  })
  return events
}

async function testHttp(handler?: RequestListener, port = 0) {
  const server = createServer(handler)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Could not bind test HTTP socket')
  const close = () => new Promise<void>(resolve => {
    server.close(() => resolve())
    server.closeAllConnections()
  })
  cleanup.push(close)
  return { server, port: address.port, url: `http://127.0.0.1:${address.port}`, close }
}

function browserAuthorization(port: number) {
  const url = new URL('https://accounts.example.test/authorize')
  url.searchParams.set('redirect_uri', `http://localhost:${port}/auth/callback`)
  url.searchParams.set('state', 'ok')
  return { type: 'callback_relay' as const, url: url.href, port, callbackPath: '/auth/callback' }
}

test('the host open-url endpoint forwards HTTPS to the paired node and rejects other protocols', async () => {
  const { hub, api, pair } = await setup()
  const nodeId = 'desktop-opener'
  const openBrowser = vi.fn(async (_url: string) => ({ ok: true }))
  const node = new NodeAgentClient({
    id: nodeId, nodeKey: randomUUID(), pairToken: pair.pairToken, hubUrl: hub.url,
    adapters: new Map([['codex', mockAdapter(nodeId, [])]]), openBrowser, enablePeerBeacon: false, rescanIntervalMs: 0,
  }).start()
  cleanup.push(() => node.stop())
  await expect.poll(async () => (await api<HostNode[]>('/api/hosts'))[0]?.status).toBe('online')
  const path = `/api/hosts/${nodeId}/open-url`
  const url = 'https://auth.openai.com/authorize?client_id=fixture&state=example'
  expect(await api(path, { url })).toEqual({ ok: true })
  expect(openBrowser).toHaveBeenCalledExactlyOnceWith(url)
  for (const invalid of ['file:///C:/a', 'http://localhost:1455/result', 'https://user:pass@auth.example.test', 'https://auth.example.test/\nother']) {
    await expect(api(path, { url: invalid })).rejects.toThrow(/^400/u)
  }
  expect(openBrowser).toHaveBeenCalledTimes(1)
  await node.stop()
  await expect.poll(async () => (await api<HostNode[]>('/api/hosts'))[0]?.status).toBe('offline')
  await expect(api(path, { url })).rejects.toThrow(/^409/u)
})

test('the host fs and workspaces endpoints browse disks and create workspace directories on the paired node', async () => {
  const { hub, api, pair } = await setup()
  const nodeId = 'fs-worker'
  const browseDir = await mkdtemp(join(tmpdir(), 'agent-mesh-fs-browse-'))
  cleanup.push(() => rm(browseDir, { recursive: true, force: true }))
  await mkdir(join(browseDir, 'existing'))
  await mkdir(join(browseDir, '$RECYCLE.BIN'))
  await writeFile(join(browseDir, 'note.txt'), 'x')
  const realBrowse = await realpath(browseDir)
  const node = new NodeAgentClient({
    id: nodeId, nodeKey: randomUUID(), pairToken: pair.pairToken, hubUrl: hub.url,
    adapters: new Map([['codex', mockAdapter(nodeId, [])]]), enablePeerBeacon: false, rescanIntervalMs: 0,
    hostFs: { homedir: browseDir },
  }).start()
  cleanup.push(() => node.stop())
  await expect.poll(async () => (await api<HostNode[]>('/api/hosts'))[0]?.status).toBe('online')
  const fsPath = `/api/hosts/${nodeId}/fs`
  const workspaces = `/api/hosts/${nodeId}/workspaces`
  const browse = (path: string) => api<HostFsListResult>(`${fsPath}?path=${encodeURIComponent(path)}`)

  const overview = await api<HostFsListResult>(fsPath)
  expect(overview).toMatchObject({ ok: true, platform: expect.stringContaining(process.platform), entries: [] })
  expect(overview.disks?.length).toBeGreaterThan(0)
  expect(overview.disks?.every(disk => !!disk.path && disk.totalGb > 0 && disk.freeGb! >= 0)).toBe(true)
  expect(overview.quickPaths).toEqual([
    { name: '用户目录', path: browseDir },
    { name: '默认工作区', path: join(browseDir, 'AgentMeshWorkspaces') },
  ])

  const listed = await browse(browseDir)
  expect(listed).toMatchObject({ ok: true, currentPath: realBrowse, parentPath: dirname(realBrowse) })
  expect(listed.truncated).not.toBe(true)
  expect(listed.entries).toEqual([{ name: 'existing', path: join(realBrowse, 'existing') }])
  expect(listed.disks).toHaveLength(overview.disks!.length)
  await expect(browse(join(browseDir, 'note.txt'))).rejects.toThrow(/^400 .*目标路径不是目录/u)
  for (const path of ['..', 'relative/dir', `${browseDir}${sep}..${sep}escape`, `${browseDir}${sep}missing`, `${browseDir}\u0000x`]) {
    await expect(browse(path), path).rejects.toThrow(/^400/u)
  }
  await expect(api(`${fsPath}?path=${'a'.repeat(4097)}`)).rejects.toThrow(/^400/u)
  await expect(api(`${fsPath}?path=%00`)).rejects.toThrow(/^400/u)
  await expect(api(fsPath, undefined, 'POST')).rejects.toThrow(/^404/u)

  expect(await api(workspaces, { parentPath: browseDir, name: 'ws-new' })).toEqual({
    hostId: nodeId, ok: true, path: join(realBrowse, 'ws-new'), created: true, detail: '已新建工作目录。',
  })
  expect((await stat(join(browseDir, 'ws-new'))).isDirectory()).toBe(true)
  expect(await api(workspaces, { parentPath: browseDir, name: ' ws-new ' })).toMatchObject({ ok: true, path: join(realBrowse, 'ws-new'), created: false })
  const quick = await api<{ path: string; created: boolean }>(workspaces, { name: 'ws-quick' })
  expect(quick).toMatchObject({ ok: true, created: true, path: join(realBrowse, 'AgentMeshWorkspaces', 'ws-quick') })
  expect((await stat(quick.path)).isDirectory()).toBe(true)
  expect(await api(workspaces, { path: join(browseDir, 'nested', 'deep', 'ws-full') })).toMatchObject({ ok: true, created: true, path: join(realBrowse, 'nested', 'deep', 'ws-full') })
  expect((await browse(browseDir)).entries?.map(entry => entry.name)).toEqual(['AgentMeshWorkspaces', 'existing', 'nested', 'ws-new'])

  for (const body of [{}, { path: 'relative' }, { path: `${browseDir}${sep}..${sep}x` }, { path: browseDir, name: 'x' }, { parentPath: browseDir }, { parentPath: browseDir, name: 'CON' },
    { parentPath: browseDir, name: 'a/b' }, { parentPath: browseDir, name: 'ws-new\u0000' }, { parentPath: browseDir, name: 42 }, { parentPath: `${browseDir}${sep}missing`, name: 'x' }, { name: '' }]) {
    await expect(api(workspaces, body), JSON.stringify(body)).rejects.toThrow(/^400/u)
  }
  expect((await readdir(browseDir)).sort()).toEqual(['$RECYCLE.BIN', 'AgentMeshWorkspaces', 'existing', 'nested', 'note.txt', 'ws-new'])

  await node.stop()
  await expect.poll(async () => (await api<HostNode[]>('/api/hosts'))[0]?.status).toBe('offline')
  await expect(api(fsPath)).rejects.toThrow(/^409/u)
  await expect(api(workspaces, { name: 'x' })).rejects.toThrow(/^409/u)
  await expect(api('/api/hosts/missing-node/fs')).rejects.toThrow(/^404/u)
  await expect(api('/api/hosts/missing-node/workspaces', { name: 'x' })).rejects.toThrow(/^404/u)
})

/** Registers a scripted raw node and resolves with the socket that carries its Hub frames. */
async function scriptedNode(hubUrl: string, pairToken: string, id: string, onFrame: (frame: HubToNode, socket: WebSocket) => void) {
  const socket = new WebSocket(websocketUrl(hubUrl, '/ws/node'))
  cleanup.push(async () => { socket.terminate() })
  socket.on('message', data => {
    const frame = JSON.parse(data.toString()) as HubToNode
    if (frame.type !== 'node.registered' && frame.type !== 'node.ping') onFrame(frame, socket)
  })
  await new Promise<void>((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject) })
  socket.send(JSON.stringify({ type: 'node.register', version: PROTOCOL_VERSION, nodeKey: randomUUID(), pairToken, host: {
    id, name: id, hostname: 'target', ips: ['127.0.0.1'], platform: 'win32', detectedProviders: [],
  } }))
  return socket
}

test('the Hub bounds node-reported directory data and only settles requests from the owning socket', async () => {
  const { hub, api, pair } = await setup()
  let held: Extract<HubToNode, { type: 'host.ensure_dir' }> | undefined
  let intruder: WebSocket | undefined
  let ownerReplies = false
  const owner = await scriptedNode(hub.url, pair.pairToken, 'fs-owner', (frame, socket) => {
    if (frame.type === 'host.list_fs') {
      socket.send(JSON.stringify({ type: 'host.list_fs_result', requestId: frame.requestId, result: {
        ok: true, platform: 'win32<script>', currentPath: 'C:\\Users\u0007', parentPath: 'C:\\Users', truncated: 'yes',
        disks: [{ path: 'C:\\', name: 'C 盘', totalGb: 500.04, freeGb: 239.2 }, { path: 'D:\\', name: 'bad', totalGb: 'x', freeGb: 1 }, { path: 'E:\\', name: 'E 盘', totalGb: -1, freeGb: 1 }],
        quickPaths: [{ name: '用户目录', path: 'C:\\Users' }, { name: '', path: 'C:\\' }],
        entries: [
          ...Array.from({ length: 250 }, (_, index) => ({ name: `dir-${index}`, path: `C:\\dir-${index}` })),
          { name: 'bad', path: 'C:\\x\u0000y' }, { name: 'link', path: 5 }, null, 'junk',
        ],
      } }))
    } else if (frame.type === 'host.ensure_dir') {
      held = frame
      if (ownerReplies) socket.send(JSON.stringify({ type: 'host.ensure_dir_result', requestId: frame.requestId, ok: true, path: 'D:\\bad\u0000path', created: true }))
      else intruder?.send(JSON.stringify({ type: 'host.ensure_dir_result', requestId: frame.requestId, ok: true, path: 'C:\\spoofed', created: true }))
    }
  })
  await scriptedNode(hub.url, pair.pairToken, 'fs-intruder', (_frame, socket) => { intruder = socket })
  await expect.poll(async () => (await api<HostNode[]>('/api/hosts')).filter(host => host.status === 'online').length).toBe(2)

  const listed = await api<HostFsListResult>('/api/hosts/fs-owner/fs?path=C%3A%5C')
  expect(listed).toEqual({
    ok: true, parentPath: 'C:\\Users',
    disks: [{ path: 'C:\\', name: 'C 盘', totalGb: 500, freeGb: 239.2 }],
    quickPaths: [{ name: '用户目录', path: 'C:\\Users' }],
    entries: Array.from({ length: 200 }, (_, index) => ({ name: `dir-${index}`, path: `C:\\dir-${index}` })),
  })

  // A result spoofed from another socket is ignored; the owner's own answer settles the request.
  const pending = api<{ path: string; created: boolean }>('/api/hosts/fs-owner/workspaces', { name: 'demo' })
  await expect.poll(() => held?.type).toBe('host.ensure_dir')
  await delay(50)
  owner.send(JSON.stringify({ type: 'host.ensure_dir_result', requestId: held.requestId, ok: true, path: 'D:\\real', created: true }))
  expect(await pending).toEqual({ hostId: 'fs-owner', ok: true, path: 'D:\\real', created: true })

  // Results whose path cannot be used are refused instead of being handed to the page.
  ownerReplies = true
  await expect(api('/api/hosts/fs-owner/workspaces', { name: 'demo' })).rejects.toThrow(/^400 .*目标主机返回了无效的工作目录路径。/u)
})

test('the Hub reports a silent node as 504 and a dropped node as 502 instead of 400', async () => {
  const { hub, api, pair } = await setup()
  const received: Extract<HubToNode, { type: 'host.list_fs' | 'host.ensure_dir' }>[] = []
  // A node that never answers any directory request.
  const silent = await scriptedNode(hub.url, pair.pairToken, 'fs-silent', frame => { received.push(frame as Extract<HubToNode, { type: 'host.list_fs' | 'host.ensure_dir' }>) })
  await expect.poll(async () => (await api<HostNode[]>('/api/hosts')).find(host => host.id === 'fs-silent')?.status).toBe('online')
  const failure = (request: Promise<unknown>) => request.catch((error: Error) => error.message)
  const fsPath = '/api/hosts/fs-silent/fs?path=C%3A%5C'
  const workspaces = '/api/hosts/fs-silent/workspaces'
  // Waits on real time: polling helpers must not be mixed with the Hub's own request timers.
  const waitForFrames = async (count: number) => { while (received.length < count) await delay(10) }

  // Every request carries an absolute deadline the node can honour.
  const listing = failure(api(fsPath))
  const creating = failure(api(workspaces, { name: 'demo' }))
  await waitForFrames(2)
  for (const frame of received) {
    const remaining = frame.deadlineAt! - Date.now()
    expect(remaining).toBeGreaterThan(0)
    expect(remaining).toBeLessThanOrEqual(15_000)
  }
  // The Hub gives the node the full 15 seconds before reporting a timeout.
  expect(await listing).toMatch(/^504 .*目标主机响应超时，请稍后重试。/u)
  expect(await creating).toMatch(/^504 .*目标主机响应超时，请稍后重试。/u)

  // A socket that closes while the request is pending is a disconnect, not a bad request.
  received.length = 0
  const droppedList = failure(api(fsPath))
  const droppedDir = failure(api(workspaces, { name: 'demo' }))
  await waitForFrames(2)
  silent.terminate()
  expect(await droppedList).toMatch(/^502 .*目标主机已断开连接。/u)
  expect(await droppedDir).toMatch(/^502 .*目标主机已断开连接。/u)
}, 30_000)

test('the node drops expired host directory requests without touching the disk', async () => {
  const { server, url } = await testHttp()
  const wss = new WebSocketServer({ server })
  cleanup.push(() => new Promise<void>(resolve => { for (const client of wss.clients) client.terminate(); wss.close(() => resolve()) }))
  const nodeId = 'deadline-node'
  const home = await mkdtemp(join(tmpdir(), 'agent-mesh-deadline-'))
  cleanup.push(() => rm(home, { recursive: true, force: true }))
  const frames: NodeToHub[] = []
  let peer: WebSocket | undefined
  wss.on('connection', socket => {
    peer = socket
    socket.on('message', raw => {
      const frame = JSON.parse(raw.toString()) as NodeToHub
      frames.push(frame)
      if (frame.type === 'node.register') socket.send(JSON.stringify({ type: 'node.registered', hostId: nodeId }))
    })
  })
  const node = new NodeAgentClient({
    id: nodeId, nodeKey: randomUUID(), pairToken: randomUUID(), hubUrl: url, enablePeerBeacon: false, rescanIntervalMs: 0,
    adapters: new Map([['codex', mockAdapter(nodeId, [])]]), hostFs: { homedir: home },
  }).start()
  cleanup.push(() => node.stop())
  await expect.poll(() => frames.some(frame => frame.type === 'node.heartbeat')).toBe(true)
  const send = (frame: object) => { peer!.send(JSON.stringify(frame)) }
  // Waits on real time so the node's own clock is never advanced underneath a deadline check.
  const results = () => frames.filter(frame => frame.type === 'host.ensure_dir_result' || frame.type === 'host.list_fs_result')
  const waitForResults = async (count: number) => { while (results().length < count) await delay(10) }
  const dirResult = (requestId: string) => ({ type: 'host.ensure_dir_result', requestId, ok: false, detail: '请求已超过截止时间或连接已断开，未创建目录。' })

  // Deadlines that already passed are refused outright, whatever the mode.
  const expired = { deadlineAt: Date.now() - 1_000 }
  send({ type: 'host.ensure_dir', requestId: 'expired-full', path: join(home, 'nested', 'deep', 'ws'), ...expired })
  send({ type: 'host.ensure_dir', requestId: 'expired-parent', parentPath: home, name: 'ws', ...expired })
  send({ type: 'host.ensure_dir', requestId: 'expired-quick', name: 'ws', ...expired })
  send({ type: 'host.list_fs', requestId: 'expired-list', path: home, ...expired })
  await waitForResults(4)
  expect(results()).toEqual(expect.arrayContaining([
    dirResult('expired-full'), dirResult('expired-parent'), dirResult('expired-quick'),
    { type: 'host.list_fs_result', requestId: 'expired-list', result: { ok: false, detail: '请求已超过截止时间或连接已断开，未读取目录。' } },
  ]))
  expect(await readdir(home)).toEqual([])

  // The same request still runs when its deadline is in the future.
  send({ type: 'host.ensure_dir', requestId: 'live-quick', name: 'ws', deadlineAt: Date.now() + 15_000 })
  await waitForResults(5)
  expect(results().at(-1)).toMatchObject({ type: 'host.ensure_dir_result', requestId: 'live-quick', ok: true, created: true })
  expect((await stat(join(home, 'AgentMeshWorkspaces', 'ws'))).isDirectory()).toBe(true)
})

test('the Hub leaves the callback port free for remote_browser even if a node advertises a relay', async () => {
  const { hub, api, pair } = await setup()
  const events = await subscribe(hub.url)
  const reservation = await testHttp()
  const { port } = reservation
  await reservation.close()
  const callback = browserAuthorization(port)
  const socket = new WebSocket(websocketUrl(hub.url, '/ws/node'))
  cleanup.push(async () => { socket.terminate() })
  const methods: string[] = []
  socket.on('message', data => {
    const frame = JSON.parse(data.toString()) as HubToNode
    if (frame.type === 'auth.start_login') {
      methods.push(frame.method ?? '')
      socket.send(JSON.stringify({ type: 'auth.login_event', requestId: frame.requestId, event: callback }))
      socket.send(JSON.stringify({ type: 'auth.login_event', requestId: frame.requestId, event: { type: 'verification', url: callback.url } }))
    }
  })
  await new Promise<void>((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject) })
  socket.send(JSON.stringify({ type: 'node.register', version: PROTOCOL_VERSION, nodeKey: randomUUID(), pairToken: pair.pairToken, host: {
    id: 'remote-login-browser', name: 'Remote login browser', hostname: 'target', ips: ['127.0.0.1'], platform: 'win32',
    detectedProviders: [{ provider: 'codex', installed: true, authStatus: 'logged_in' }],
  } }))
  await expect.poll(async () => (await api<AgentAccount[]>('/api/accounts')).length).toBe(1)
  const [account] = await api<AgentAccount[]>('/api/accounts')
  const auth = await api<{ requestId: string }>(`/api/accounts/${account!.id}/login`, { method: 'remote_browser' })
  await expect.poll(() => events).toContainEqual(expect.objectContaining({ type: 'auth.login_event', requestId: auth.requestId,
    event: { type: 'verification', url: callback.url } }))
  expect(methods).toEqual(['remote_browser'])
  expect(events.some(event => event.type === 'auth.login_event' && event.event.type === 'callback_relay')).toBe(false)
  await testHttp(undefined, port)
})

test('relays browser OAuth through the paired node, preserves the exact callback, and releases the listener after login', async () => {
  const { hub, api, pair } = await setup()
  const events = await subscribe(hub.url)
  const received: Array<{ url?: string; cookie?: string; authorization?: string }> = []
  let markComplete: () => void
  const completed = new Promise<void>(resolve => { markComplete = resolve })
  const remote = await testHttp((request, response) => {
    received.push({ url: request.url, cookie: request.headers.cookie, authorization: request.headers.authorization })
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Set-Cookie': 'sample=callback' }).end('<html><h1>Login complete</h1></html>')
    markComplete()
  })
  const reservation = await testHttp()
  const { port, url: hubCallback } = reservation
  await reservation.close()
  // CI runs both machines in one process, so only the node's explicitly
  // selected loopback fetch is mapped to its fixture server's own port.
  const fetchHttp = globalThis.fetch.bind(globalThis)
  const proxy = vi.fn<typeof fetch>((input, init) => {
    const target = new URL(String(input))
    if (target.origin === hubCallback && init?.redirect === 'manual') {
      return fetchHttp(`${remote.url}${target.pathname}${target.search}`, init)
    }
    return fetchHttp(input, init)
  })
  vi.stubGlobal('fetch', proxy)
  cleanup.push(async () => { vi.unstubAllGlobals() })
  let loggedIn = false
  const options: LoginOptions[] = []
  const node = new NodeAgentClient({ id: 'browser-node', nodeKey: randomUUID(), pairToken: pair.pairToken, hubUrl: hub.url, enablePeerBeacon: false,
    adapters: new Map([['codex', {
      ...mockAdapter('browser', []),
      checkAuth: async () => loggedIn ? { status: 'logged_in', accountLabel: 'Browser Test · Plus' } : { status: 'not_logged_in' },
      startLogin: async (_account, emit, signal, requested) => {
        options.push(requested ?? {})
        emit(browserAuthorization(port))
        await Promise.race([completed, delay(15_000, undefined, { signal, ref: false }).then(() => { throw new Error('Callback fixture timed out') })])
        loggedIn = true
        return { status: 'logged_in', accountLabel: 'Browser Test · Plus' }
      },
    }]]) }).start()
  cleanup.push(() => node.stop())
  await expect.poll(async () => (await api<HostNode[]>('/api/hosts'))[0]?.status).toBe('online')
  const account = await api<AgentAccount>('/api/accounts', { hostId: 'browser-node', provider: 'codex', name: 'Browser OAuth' })
  const { requestId } = await api<{ requestId: string }>(`/api/accounts/${account.id}/login`, { method: 'browser', relogin: true })
  await expect.poll(() => events.find(frame => frame.type === 'auth.login_event' && frame.requestId === requestId &&
    frame.event.type === 'callback_relay')?.type).toBe('auth.login_event')
  expect(events).toContainEqual(expect.objectContaining({ type: 'auth.login_event', requestId, event: expect.objectContaining({ relayReady: true }) }))
  expect((await fetch(`${hubCallback}/other?code=test123&state=ok`)).status).toBe(404)
  expect((await fetch(`${hubCallback}/auth/callback?code=test123&state=wrong`)).status).toBe(400)
  expect(received).toEqual([])
  const response = await fetch(`${hubCallback}/auth/callback?code=test123&state=ok`, {
    headers: { Cookie: 'fixture=browser', Authorization: 'Basic fixture' },
  })
  expect(response.status).toBe(200)
  expect(response.headers.get('content-type')).toContain('text/html')
  expect(response.headers.get('set-cookie')).toBeNull()
  expect(await response.text()).toBe('<html><h1>Login complete</h1></html>')
  expect(received).toEqual([{ url: '/auth/callback?code=test123&state=ok', cookie: undefined, authorization: undefined }])
  expect(options).toEqual([{ method: 'browser', relogin: true }])
  await expect.poll(async () => (await api<AgentAccount[]>('/api/accounts')).find(item => item.id === account.id)?.accountLabel).toBe('Browser Test · Plus')
  await testHttp(undefined, port)
}, 20_000)

test('the node rejects relay requests outside its active registered callback port and path', async () => {
  const { server, url } = await testHttp()
  const wss = new WebSocketServer({ server })
  cleanup.push(() => new Promise<void>(resolve => { for (const client of wss.clients) client.terminate(); wss.close(() => resolve()) }))
  const messages: NodeToHub[] = []
  let peer: WebSocket | undefined
  const nodeId = 'strict-relay-node'
  wss.on('connection', socket => {
    peer = socket
    socket.on('message', raw => {
      const frame = JSON.parse(raw.toString()) as NodeToHub
      messages.push(frame)
      if (frame.type === 'node.register') socket.send(JSON.stringify({ type: 'node.registered', hostId: nodeId }))
    })
  })
  const node = new NodeAgentClient({ id: nodeId, nodeKey: randomUUID(), pairToken: randomUUID(), hubUrl: url, enablePeerBeacon: false,
    adapters: new Map([['codex', { ...mockAdapter('strict', []), startLogin: async (_account, emit, signal) => {
      emit(browserAuthorization(1455))
      await delay(10_000, undefined, { signal })
      return { status: 'not_logged_in' }
    } }]]) }).start()
  cleanup.push(() => node.stop())
  await expect.poll(() => messages.some(frame => frame.type === 'node.heartbeat')).toBe(true)
  const account: AgentAccount = { id: 'strict-account', hostId: nodeId, name: 'Strict relay', provider: 'codex', createdAt: '',
    sandboxMode: 'read-only', authStatus: 'unknown', useDefaultHome: true }
  peer!.send(JSON.stringify({ type: 'auth.start_login', requestId: 'login', account, method: 'browser' }))
  await expect.poll(() => messages.some(frame => frame.type === 'auth.login_event' && frame.event.type === 'callback_relay')).toBe(true)
  for (const [relayId, requestId, port, path] of [
    ['port', 'login', 1456, '/auth/callback?state=ok'],
    ['path', 'login', 1455, '//127.0.0.1:1456/auth/callback?state=ok'],
    ['session', 'inactive', 1455, '/auth/callback?state=ok'],
  ] as const) {
    peer!.send(JSON.stringify({ type: 'oauth.relay_request', relayId, requestId, port, path, method: 'GET', headers: {} }))
    await expect.poll(() => messages.some(frame => frame.type === 'oauth.relay_response' && frame.relayId === relayId && frame.status === 403)).toBe(true)
  }
  peer!.send(JSON.stringify({ type: 'auth.cancel', requestId: 'login' }))
})

test('an occupied loopback callback reports device fallback and frees the login slot', async () => {
  const { hub, api, pair } = await setup()
  const events = await subscribe(hub.url)
  const occupied = await testHttp((_request, response) => response.end('Original listener'))
  const nodeId = 'occupied-callback'
  const node = new NodeAgentClient({ id: nodeId, nodeKey: randomUUID(), pairToken: pair.pairToken, hubUrl: hub.url, enablePeerBeacon: false,
    adapters: new Map([['codex', { ...mockAdapter(nodeId, []), startLogin: async (_account, emit, signal, options) => {
      if (options?.method === 'device') return { status: 'logged_in', accountLabel: 'Device Test' }
      emit(browserAuthorization(occupied.port))
      await delay(15_000, undefined, { signal })
      return { status: 'unknown' }
    } }]]) }).start()
  cleanup.push(() => node.stop())
  await expect.poll(async () => (await api<AgentAccount[]>('/api/accounts')).length).toBe(1)
  const account = (await api<AgentAccount[]>('/api/accounts'))[0]!
  const path = `/api/accounts/${account.id}/login`
  const { requestId } = await api<{ requestId: string }>(path, { method: 'browser' })
  await expect.poll(() => events).toContainEqual(expect.objectContaining({
    type: 'auth.login_event', requestId, event: expect.objectContaining({ relayReady: false, error: '主控机回调端口被占用，请改用设备码授权' }),
  }))
  expect(await fetch(occupied.url).then(response => response.text())).toBe('Original listener')
  const fallback = await api<{ requestId: string }>(path, { method: 'device' })
  expect(fallback.requestId).not.toBe(requestId)
  await expect.poll(() => events).toContainEqual(expect.objectContaining({
    type: 'auth.status', requestId: fallback.requestId, result: expect.objectContaining({ status: 'logged_in', accountLabel: 'Device Test' }),
  }))
})

test('logout updates account and default provider detection and clears the previous identity', async () => {
  const { hub, api, pair } = await setup()
  const nodeId = 'logout-node'
  let loggedIn = true
  const node = new NodeAgentClient({ id: nodeId, nodeKey: randomUUID(), pairToken: pair.pairToken, hubUrl: hub.url, enablePeerBeacon: false,
    adapters: new Map([['codex', {
      ...mockAdapter(nodeId, []),
      checkAuth: async () => loggedIn ? { status: 'logged_in', accountLabel: 'Old identity' } : { status: 'not_logged_in' },
      logout: async () => { loggedIn = false; return { status: 'not_logged_in' } },
    }]]) }).start()
  cleanup.push(() => node.stop())
  await expect.poll(async () => (await api<AgentAccount[]>('/api/accounts'))[0]?.accountLabel).toBe('Old identity')
  const account = (await api<AgentAccount[]>('/api/accounts'))[0]!
  await expect(api(`/api/accounts/${account.id}/login`, { method: 'unknown' })).rejects.toThrow(/400/u)
  await api(`/api/accounts/${account.id}/logout`, {})
  await expect.poll(async () => (await api<HostNode[]>('/api/hosts'))[0]?.detectedProviders[0]?.authStatus).toBe('not_logged_in')
  const current = (await api<AgentAccount[]>('/api/accounts'))[0]
  expect(current).toMatchObject({ authStatus: 'not_logged_in' })
  expect(current?.accountLabel).toBeUndefined()
})

test('remote registration and provider reports provision defaults once, including after reconnect', async () => {
  const { hub, api, pair, dataDir } = await setup()
  const frames = await subscribe(hub.url)
  const nodeKey = randomUUID()
  const nodeId = 'remote-workstation'
  const providers = [
    { provider: 'codex', installed: true, authStatus: 'logged_in', accountLabel: 'Plus' },
    { provider: 'gemini', installed: true, authStatus: 'api_key_ready' },
    { provider: 'cursor', installed: true, authStatus: 'not_logged_in' },
  ]
  const connect = async (detectedProviders: typeof providers) => {
    const socket = new WebSocket(websocketUrl(hub.url, '/ws/node'))
    cleanup.push(async () => { socket.terminate() })
    await new Promise<void>((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject) })
    socket.on('message', raw => {
      const frame = JSON.parse(raw.toString())
      if (frame.type === 'node.ping') socket.send(JSON.stringify({ type: 'node.pong', nonce: frame.nonce }))
    })
    socket.send(JSON.stringify({ type: 'node.register', version: PROTOCOL_VERSION, nodeKey, pairToken: pair.pairToken,
      host: { id: nodeId, name: 'Workstation Prime', hostname: 'workstation', platform: 'win32', ips: ['192.168.1.12'], detectedProviders } }))
    return socket
  }
  const socket = await connect(providers.slice(0, 1))
  const accounts = () => api<AgentAccount[]>('/api/accounts')
  await expect.poll(async () => (await accounts()).length).toBe(1)
  const [codex] = await accounts()
  expect(codex).toMatchObject({ hostId: nodeId, name: 'workstation-prime-codex', authStatus: 'logged_in', accountLabel: 'Plus', useDefaultHome: true })
  expect(codex?.id).toMatch(/^[a-f0-9-]{36}$/u)
  expect((await api<HostNode[]>('/api/hosts'))[0]).toMatchObject({ isLocal: false })
  await api(`/api/hosts/${nodeId}`, { label: 'Build Room' }, 'PATCH')
  await api('/api/accounts', { hostId: nodeId, name: 'build-room-gemini', provider: 'opencode' })
  socket.send(JSON.stringify({ type: 'node.providers', detectedProviders: providers }))
  await expect.poll(async () => (await accounts()).find(item => item.provider === 'gemini')?.name).toBe('build-room-gemini-2')
  expect((await accounts()).some(item => item.provider === 'cursor')).toBe(false)
  expect(frames.some(frame => frame.type === 'account.updated' && frame.account.id === codex?.id)).toBe(true)
  await api(`/api/accounts/${codex!.id}`, undefined, 'DELETE')
  const persisted = JSON.parse(await readFile(join(dataDir, 'hub.json'), 'utf8')) as { autoProvisioned: string[] }
  expect(persisted.autoProvisioned).toEqual(expect.arrayContaining([`${nodeId}:codex`, `${nodeId}:gemini`]))
  await connect(providers)
  await expect.poll(async () => (await api<HostNode[]>('/api/hosts'))[0]?.rttMs).not.toBeNull()
  expect((await accounts()).some(item => item.provider === 'codex')).toBe(false)
  expect(hub.store.state.autoProvisioned).toEqual(expect.arrayContaining([`${nodeId}:codex`, `${nodeId}:gemini`]))
})

test('preset CRUD and a cross-host pipeline work through HTTP, WebSocket and amesh', async () => {
  const { hub, api, pair } = await setup()
  const frames = await subscribe(hub.url)
  const requests: TurnRequest[] = []
  for (const name of ['pipeline-planner', 'pipeline-executor']) {
    const node = new NodeAgentClient({ id: name, name, nodeKey: randomUUID(), pairToken: pair.pairToken, hubUrl: hub.url,
      enablePeerBeacon: false, adapters: new Map([['codex', mockAdapter(name, requests)]]) }).start()
    cleanup.push(() => node.stop())
  }
  await expect.poll(async () => (await api<AgentAccount[]>('/api/accounts')).length).toBe(2)
  const [planner, executor] = ['pipeline-planner', 'pipeline-executor'].map(id => hub.store.state.accounts.find(account => account.hostId === id)!)
  const config = { plannerAccountId: planner!.id, executorAccountIds: [executor!.id], requirePlanApproval: true }
  await expect(api('/api/presets', { ...config, name: 'Invalid workspace', executorSandboxMode: 'workspace-write' })).rejects.toThrow(/400.*requires cwd/u)
  const preset = await api<PipelinePreset>('/api/presets', { ...config, name: 'Cross-host', tier: 'max' })
  expect(preset).toMatchObject({ maxReworkRounds: 3, executorSandboxMode: 'read-only' })
  expect(await api<PipelinePreset[]>('/api/presets')).toHaveLength(1)
  const updated = await api<PipelinePreset>(`/api/presets/${preset.id}`, { name: 'LAN delivery', tier: 'light' }, 'PATCH')
  expect(updated).toMatchObject({ name: 'LAN delivery', tier: 'light', maxReworkRounds: 0 })
  const pipeline = await api<PipelineRun>('/api/pipelines', { presetId: preset.id, title: 'LAN task', goal: 'Deliver across hosts',
    attachments: [{ name: 'Criteria', content: 'Verify the result' }] })
  const path = `/api/pipelines/${pipeline.id}`
  const read = () => api<PipelineRun>(path)
  await expect.poll(async () => (await read()).status).toBe('awaiting_approval')
  expect((await read()).steps[0]).toMatchObject({ stage: 'plan', hostId: 'pipeline-planner' })
  await api(`${path}/interject`, { content: 'Include validation results' })
  const cli = async <T>(...args: string[]) => {
    const { stdout } = await execute(process.execPath, ['packages/cli/dist/main.js', '--hub', hub.url, '--json', 'pipeline', ...args], { timeout: 5_000, windowsHide: true })
    return JSON.parse(stdout) as T
  }
  await cli('approve', pipeline.id)
  await expect.poll(async () => (await read()).status).toBe('completed')
  expect(requests[1]?.account.hostId).toBe('pipeline-executor')
  expect(requests[1]?.prompt).toContain('Include validation results')
  expect(await cli<PipelineRun[]>('list')).toEqual([expect.objectContaining({ id: pipeline.id, status: 'completed' })])
  const exported = await fetch(`${hub.url}${path}/export`)
  expect(exported.headers.get('content-type')).toContain('text/markdown')
  expect(await exported.text()).toContain('Verify the result')
  const next = await cli<PipelineRun>('start', '--title', 'Hold for abort', '--goal', 'Write a plan', '--planner', planner!.name,
    '--executors', executor!.name, '--tier', 'light', '--approve-plan')
  await expect.poll(async () => (await api<PipelineRun>(`/api/pipelines/${next.id}`)).status).toBe('awaiting_approval')
  await cli('abort', next.id)
  expect((await api<PipelineRun>(`/api/pipelines/${next.id}`)).status).toBe('aborted')
  await api(path, undefined, 'DELETE')
  await api(`/api/presets/${preset.id}`, undefined, 'DELETE')
  await expect.poll(() => frames.map(frame => frame.type)).toEqual(expect.arrayContaining([
    'preset.updated', 'preset.removed', 'pipeline.updated', 'pipeline.removed', 'pipeline.step', 'pipeline.step_delta', 'pipeline.step_complete',
  ]))
}, 20_000)

test('creates an idle workspace with an auto title, chats with the planner, and approves execution', async () => {
  const { hub, api, pair } = await setup()
  const requests: TurnRequest[] = []
  for (const name of ['chat-planner', 'chat-executor']) {
    const node = new NodeAgentClient({ id: name, name, nodeKey: randomUUID(), pairToken: pair.pairToken, hubUrl: hub.url,
      enablePeerBeacon: false, adapters: new Map([['codex', mockAdapter(name, requests)]]) }).start()
    cleanup.push(() => node.stop())
  }
  await expect.poll(async () => (await api<AgentAccount[]>('/api/accounts')).length).toBe(2)
  const planner = hub.store.state.accounts.find(account => account.hostId === 'chat-planner')!
  const executor = hub.store.state.accounts.find(account => account.hostId === 'chat-executor')!
  const pipeline = await api<PipelineRun>('/api/pipelines', {
    plannerAccountId: planner.id, executorAccountIds: [executor.id], requirePlanApproval: true,
  })
  expect(pipeline).toMatchObject({ status: 'idle', goal: '', steps: [] })
  expect(pipeline.title.startsWith('编排工作台 · ')).toBe(true)
  expect(requests).toEqual([])
  const path = `/api/pipelines/${pipeline.id}`
  const chatted = await api<PipelineRun>(`${path}/chat`, { content: '帮我交付跨机导出' })
  expect(chatted.steps[0]).toMatchObject({ stage: 'human', content: '帮我交付跨机导出' })
  await expect.poll(async () => (await api<PipelineRun>(path)).status).toBe('awaiting_approval')
  const awaiting = await api<PipelineRun>(path)
  expect(awaiting).toMatchObject({ goal: '帮我交付跨机导出', title: '帮我交付跨机导出' })
  expect(awaiting.steps.map(step => step.stage)).toEqual(['human', 'plan'])
  await api(`${path}/approve`, {})
  await expect.poll(async () => (await api<PipelineRun>(path)).status).toBe('completed')
  expect(requests.map(request => request.account.hostId)).toEqual(['chat-planner', 'chat-executor', 'chat-planner'])
  expect(requests[1]?.prompt).toContain('帮我交付跨机导出')
})

test('presets and pipelines persist per-role model overrides, clear them with null, and reject non-executor references', async () => {
  const { hub, api, pair } = await setup()
  const requests: TurnRequest[] = []
  for (const name of ['model-planner', 'model-executor']) {
    const node = new NodeAgentClient({ id: name, name, nodeKey: randomUUID(), pairToken: pair.pairToken, hubUrl: hub.url,
      enablePeerBeacon: false, adapters: new Map([['codex', mockAdapter(name, requests)]]) }).start()
    cleanup.push(() => node.stop())
  }
  await expect.poll(async () => (await api<AgentAccount[]>('/api/accounts')).length).toBe(2)
  const planner = hub.store.state.accounts.find(account => account.hostId === 'model-planner')!
  const executor = hub.store.state.accounts.find(account => account.hostId === 'model-executor')!
  const config = { plannerAccountId: planner.id, executorAccountIds: [executor.id], reviewerAccountId: planner.id, tier: 'max' }
  const preset = await api<PipelinePreset>('/api/presets', { ...config, name: 'Role models',
    plannerModel: 'planner-preset', executorModels: { [executor.id]: 'executor-preset' }, reviewerModel: 'reviewer-preset' })
  expect(preset).toMatchObject({ plannerModel: 'planner-preset', executorModels: { [executor.id]: 'executor-preset' }, reviewerModel: 'reviewer-preset' })
  const patched = await api<PipelinePreset>(`/api/presets/${preset.id}`, { plannerModel: 'planner-next', executorModels: { [executor.id]: 'executor-next' }, reviewerModel: null }, 'PATCH')
  expect(patched).toMatchObject({ plannerModel: 'planner-next', executorModels: { [executor.id]: 'executor-next' } })
  expect(patched.reviewerModel).toBeUndefined()
  await expect(api(`/api/presets/${preset.id}`, { executorModels: { [planner.id]: 'nope' } }, 'PATCH')).rejects.toThrow(/400/u)

  const read = (id: string) => api<PipelineRun>(`/api/pipelines/${id}`)
  const inherited = await api<PipelineRun>('/api/pipelines', { presetId: preset.id, title: 'Inherited roles', goal: 'Inherit models', tier: 'light', reviewerAccountId: null })
  expect(inherited).toMatchObject({ plannerModel: 'planner-next', executorModels: { [executor.id]: 'executor-next' } })
  expect(inherited.reviewerModel).toBeUndefined()
  await expect.poll(async () => (await read(inherited.id)).status).toBe('completed')
  expect(requests).toEqual(expect.arrayContaining([
    expect.objectContaining({ account: expect.objectContaining({ id: planner.id, model: 'planner-next' }) }),
    expect.objectContaining({ account: expect.objectContaining({ id: executor.id, model: 'executor-next' }) }),
  ]))

  const explicit = await api<PipelineRun>('/api/pipelines', { presetId: preset.id, title: 'Explicit roles', goal: 'Override models', tier: 'light',
    reviewerAccountId: null, plannerModel: 'planner-run', executorModels: { [executor.id]: 'executor-run' } })
  expect(explicit).toMatchObject({ plannerModel: 'planner-run', executorModels: { [executor.id]: 'executor-run' } })
  await expect.poll(async () => (await read(explicit.id)).status).toBe('completed')
  expect(requests).toEqual(expect.arrayContaining([
    expect.objectContaining({ account: expect.objectContaining({ id: planner.id, model: 'planner-run' }) }),
    expect.objectContaining({ account: expect.objectContaining({ id: executor.id, model: 'executor-run' }) }),
  ]))

  const cleared = await api<PipelineRun>('/api/pipelines', { presetId: preset.id, title: 'Cleared roles', goal: 'Clear models', tier: 'light',
    reviewerAccountId: null, plannerModel: null, executorModels: null, reviewerModel: null })
  expect(cleared.plannerModel).toBeUndefined()
  expect(cleared.executorModels).toBeUndefined()
  expect(cleared.reviewerModel).toBeUndefined()
  await expect.poll(async () => (await read(cleared.id)).status).toBe('completed')

  const reviewed = await api<PipelineRun>('/api/pipelines', { presetId: preset.id, title: 'Reviewer override', goal: 'Persist reviewer model', tier: 'light', reviewerModel: 'reviewer-run' })
  expect(reviewed).toMatchObject({ reviewerAccountId: planner.id, plannerModel: 'planner-next', reviewerModel: 'reviewer-run' })
  await expect.poll(async () => (await read(reviewed.id)).status).toBe('completed')

  await expect(api('/api/pipelines', { ...config, title: 'Bad reference', goal: 'Reject',
    executorModels: { [planner.id]: 'nope' } })).rejects.toThrow(/400/u)
}, 20_000)

test('real Hub and two WebSocket nodes discuss across hosts and expose CLI dispatch continuation', async () => {
  const { hub, api, pair } = await setup()
  const events = await subscribe(hub.url)
  const requests: TurnRequest[] = []
  const aborts: string[] = []
  for (const name of ['node-a', 'node-b']) {
    const node = new NodeAgentClient({ id: name, name, nodeKey: `${name}-secret-node-key`, pairToken: pair.pairToken, hubUrl: hub.url, adapters: new Map([['codex', mockAdapter(name, requests, aborts)]]) }).start()
    cleanup.push(() => node.stop())
  }
  await expect.poll(async () => (await api<HostNode[]>('/api/hosts')).filter(host => host.status === 'online' && host.rttMs !== null).length).toBe(2)
  const alice = await api<AgentAccount>('/api/accounts', { host: 'node-a', name: 'Alice', provider: 'codex' })
  const bob = await api<AgentAccount>('/api/accounts', { host: 'node-b', name: 'Bob', provider: 'codex' })
  expect(alice).toMatchObject({ sandboxMode: 'read-only', useDefaultHome: true })
  const room = await api<Room>('/api/rooms', { name: 'LAN discussion', members: [alice.id, bob.id], maxTurns: 3 })
  await api(`/api/rooms/${room.id}/attachments`, { name: 'Agenda', content: 'Compare approaches' })
  await api(`/api/rooms/${room.id}/start`, { topic: 'Cross-host topic' })
  const readRoom = () => api<Room & { messages: RoomMessage[] }>(`/api/rooms/${room.id}`)
  await expect.poll(async () => (await readRoom()).status).toBe('idle')
  const result = await readRoom()
  const replies = result.messages.filter(message => message.senderType === 'agent')
  expect(replies.map(message => message.hostId)).toEqual(['node-a', 'node-b', 'node-a'])
  expect(replies.map(message => message.content)).toEqual(['node-a says hello', 'node-b says hello', 'node-a says hello'])
  expect(requests[2]?.threadId).toBe(result.threadMap[alice.id])
  expect(requests[2]?.prompt).toContain('node-b says hello')
  expect(requests[2]?.prompt).toContain('Compare approaches')
  expect(requests[2]?.prompt).not.toContain('Cross-host topic')
  const markdown = await fetch(`${hub.url}/api/rooms/${room.id}/export`).then(response => response.text())
  expect(markdown).toContain('## Attachment: Agenda')
  expect(markdown).toContain('node-b says hello')

  const cli = async <T>(...args: string[]) => {
    const { stdout, stderr } = await execute(process.execPath, ['packages/cli/dist/main.js', '--hub', hub.url, '--json', ...args], { timeout: 5_000, windowsHide: true })
    return { result: JSON.parse(stdout) as T, stderr }
  }
  const auth = await cli<{ status: string; accountId: string }>('account', 'login', 'Bob')
  expect(auth.result).toMatchObject({ status: 'logged_in', accountId: bob.id })
  expect(auth.stderr).toContain('https://example.test/device MESH-1234')
  const { result: dispatch } = await cli<WorkerDispatch>('worker-start', '--account', 'Bob', '--on', 'node-b', '--spec', 'Review this on the other machine')
  expect(dispatch).toMatchObject({ hostId: 'node-b', accountId: bob.id, sandboxMode: 'read-only' })
  const read = () => api<WorkerDispatch>(`/api/workers/${dispatch.id}`)
  await expect.poll(async () => (await read()).status).toBe('completed')
  const firstThread = (await read()).threadId
  await cli('send', '--to', dispatch.id, '--body', 'Add a test')
  await expect.poll(async () => (await read()).turns[1]?.status).toBe('completed')
  const continued = (await cli<WorkerDispatch>('worker-read', '--dispatch', dispatch.id)).result
  expect(continued.threadId).toBe(firstThread)
  expect(continued.turns.map(turn => turn.prompt)).toEqual(['Review this on the other machine', 'Add a test'])
  expect(requests.at(-1)).toMatchObject({ threadId: firstThread, prompt: 'Add a test' })
  expect(requests.at(-1)?.fallbackPrompt).toContain('Review this on the other machine')
  const { result: abortedDispatch } = await cli<WorkerDispatch>('worker-start', '--account', alice.id, '--spec', 'WAIT_FOR_ABORT')
  await expect.poll(() => requests.some(request => request.prompt.includes('WAIT_FOR_ABORT'))).toBe(true)
  await cli('worker-abort', '--dispatch', abortedDispatch.id)
  await expect.poll(async () => (await api<WorkerDispatch>(`/api/workers/${abortedDispatch.id}`)).status).toBe('aborted')
  expect(aborts).toContain(abortedDispatch.turns[0]?.id)
  expect(events.some(event => event.type === 'room.message_delta')).toBe(true)
  expect(events.some(event => event.type === 'room.message_complete')).toBe(true)
  expect(events.some(event => event.type === 'worker.delta')).toBe(true)
  expect(events.some(event => event.type === 'auth.login_event')).toBe(true)
}, 20_000)

test('host labels and tags persist through reconnects and reach the LAN radar', async () => {
  const { hub, api, pair, dataDir } = await setup()
  const start = (tags?: string[]) => new NodeAgentClient({
    id: 'tagged-node', name: 'tagged', nodeKey: 'tagged-node-secret', pairToken: pair.pairToken, hubUrl: hub.url, tags,
    adapters: new Map([['codex', mockAdapter('tagged', [])]]),
  }).start()
  let node = start(['首次标签'])
  cleanup.push(() => node.stop())
  await expect.poll(async () => (await api<HostNode[]>('/api/hosts')).find(host => host.id === 'tagged-node')?.status).toBe('online')
  const patched = await api<HostNode>('/api/hosts/tagged-node', { label: '主控机', tags: ['Win11虚拟机', ' Plus副号 ', 'Win11虚拟机', ''] }, 'PATCH')
  expect(patched).toMatchObject({ label: '主控机', tags: ['Win11虚拟机', 'Plus副号'] })
  const scan = await api<{ peers: LanPeerDevice[] }>('/api/network/scan', { skipArp: true })
  expect(scan.peers.find(peer => peer.hostId === 'tagged-node')).toMatchObject({ label: '主控机', tags: ['Win11虚拟机', 'Plus副号'] })

  await node.stop()
  await expect.poll(async () => (await api<HostNode[]>('/api/hosts')).find(host => host.id === 'tagged-node')?.status).toBe('offline')
  node = start(['重启标签'])
  cleanup.push(() => node.stop())
  await expect.poll(async () => (await api<HostNode[]>('/api/hosts')).find(host => host.id === 'tagged-node')?.status).toBe('online')
  expect((await api<HostNode[]>('/api/hosts')).find(host => host.id === 'tagged-node')).toMatchObject({ label: '主控机', tags: ['Win11虚拟机', 'Plus副号'] })
  const stored = JSON.parse(await readFile(join(dataDir, 'hub.json'), 'utf8')) as { hosts: HostNode[] }
  expect(stored.hosts.find(host => host.id === 'tagged-node')).toMatchObject({ label: '主控机', tags: ['Win11虚拟机', 'Plus副号'] })

  for (const body of [{ tags: Array.from({ length: 13 }, (_, index) => `t${index}`) }, { tags: ['x'.repeat(33)] }, { label: 'x'.repeat(81) }, { tags: 'nope' }]) {
    const response = await fetch(`${hub.url}/api/hosts/tagged-node`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    expect(response.status, JSON.stringify(body)).toBe(400)
  }
})

test('propagates a detected account label from a node to its account', async () => {
  const { hub, api, pair } = await setup()
  const adapter = {
    ...mockAdapter('labelled', []),
    checkAuth: async () => ({ status: 'logged_in' as const, accountLabel: '1341592353@qq.com · Plus' }),
  }
  const node = new NodeAgentClient({
    id: 'labelled-node', nodeKey: 'labelled-node-secret', pairToken: pair.pairToken, hubUrl: hub.url,
    adapters: new Map([['codex', adapter]]),
  }).start()
  cleanup.push(() => node.stop())
  await expect.poll(async () => (await api<HostNode[]>('/api/hosts')).find(host => host.id === 'labelled-node')?.status).toBe('online')
  const account = await api<AgentAccount>('/api/accounts', { host: 'labelled-node', name: 'labelled', provider: 'codex' })
  expect(account.accountLabel).toBeUndefined()
  await api('/api/hosts/labelled-node/rescan', {})
  await expect.poll(async () => (await api<AgentAccount[]>('/api/accounts')).find(item => item.id === account.id)?.accountLabel).toBe('1341592353@qq.com · Plus')
})

test('turn timeout triggers a real WebSocket abort and settles the room', async () => {
  const { hub, api, pair } = await setup()
  const turns: TurnRequest[] = []
  const aborts: string[] = []
  const node = new NodeAgentClient({ id: 'slow', nodeKey: 'slow-node-secret-key', pairToken: pair.pairToken, hubUrl: hub.url, adapters: new Map([['codex', mockAdapter('slow', turns, aborts)]]) }).start()
  cleanup.push(() => node.stop())
  await expect.poll(async () => (await api<HostNode[]>('/api/hosts')).length).toBe(1)
  const account = await api<AgentAccount>('/api/accounts', { name: 'slow', provider: 'codex' })
  const room = await api<Room>('/api/rooms', { name: 'Timed', members: [account.id], maxTurns: 1, turnTimeoutSec: 1 })
  await api(`/api/rooms/${room.id}/start`, { topic: 'WAIT_FOR_ABORT' })
  await expect.poll(async () => (await api<Room>(`/api/rooms/${room.id}`)).status, { timeout: 3_000 }).toBe('idle')
  const result = await api<Room & { messages: RoomMessage[] }>(`/api/rooms/${room.id}`)
  expect(aborts).toEqual([turns[0]?.id])
  expect(result.messages.find(message => message.senderType === 'agent')).toMatchObject({ status: 'error', error: 'Turn timed out' })
})

test('deletes paused and running rooms while aborting the live turn without reviving the room', async () => {
  const { hub, api, pair, dataDir } = await setup()
  const events = await subscribe(hub.url)
  const requests: TurnRequest[] = []
  const aborts: string[] = []
  for (const name of ['delete-a', 'delete-b']) {
    const node = new NodeAgentClient({ id: name, name, nodeKey: randomUUID(), pairToken: pair.pairToken, hubUrl: hub.url,
      enablePeerBeacon: false, adapters: new Map([['codex', mockAdapter(name, requests, aborts)]]) }).start()
    cleanup.push(() => node.stop())
  }
  await expect.poll(async () => (await api<HostNode[]>('/api/hosts')).filter(host => host.status === 'online' && host.rttMs !== null).length).toBe(2)
  const alice = await api<AgentAccount>('/api/accounts', { host: 'delete-a', name: 'Alice', provider: 'codex' })
  const bob = await api<AgentAccount>('/api/accounts', { host: 'delete-b', name: 'Bob', provider: 'codex' })
  const leftover = (roomId: string, from: number) => ({
    updated: events.slice(from).some(event => event.type === 'room.updated' && event.room.id === roomId),
    messages: events.slice(from).some(event => (event.type === 'room.message' || event.type === 'room.message_complete') && event.message.roomId === roomId),
  })

  const paused = await api<Room>('/api/rooms', { name: 'Legacy paused room', members: [alice.id], maxTurns: 3, turnTimeoutSec: 60 })
  await api(`/api/rooms/${paused.id}/start`, { topic: 'WAIT_FOR_ABORT' })
  await expect.poll(() => requests.length).toBe(1)
  await api(`/api/rooms/${paused.id}/pause`, {})
  await expect.poll(async () => (await api<Room>(`/api/rooms/${paused.id}`)).status).toBe('paused')
  expect(await api(`/api/rooms/${paused.id}`, undefined, 'DELETE')).toBeUndefined()
  await expect.poll(() => events.findIndex(event => event.type === 'room.removed' && event.roomId === paused.id)).toBeGreaterThan(-1)
  expect((await api<Room[]>('/api/rooms')).some(room => room.id === paused.id)).toBe(false)
  expect(hub.store.state.messages.some(message => message.roomId === paused.id)).toBe(false)

  const running = await api<Room>('/api/rooms', { name: 'Live room', members: [alice.id, bob.id], maxTurns: 5, turnTimeoutSec: 60 })
  const started = requests.length
  await api(`/api/rooms/${running.id}/start`, { topic: 'WAIT_FOR_ABORT' })
  await expect.poll(() => requests.length).toBe(started + 1)
  const liveTurn = requests.at(-1)!
  await expect.poll(async () => (await api<Room>(`/api/rooms/${running.id}`)).status).toBe('running')
  expect(await api(`/api/rooms/${running.id}`, undefined, 'DELETE')).toBeUndefined()
  await expect.poll(() => aborts).toContain(liveTurn.id)
  await expect.poll(() => events.findIndex(event => event.type === 'room.removed' && event.roomId === running.id)).toBeGreaterThan(-1)
  await expect(api(`/api/rooms/${running.id}`)).rejects.toThrow(/^404/u)
  expect((await api<Room[]>('/api/rooms')).some(room => room.id === running.id)).toBe(false)
  expect(hub.store.state.messages.some(message => message.roomId === running.id)).toBe(false)
  const persisted = JSON.parse(await readFile(join(dataDir, 'hub.json'), 'utf8')) as { rooms: Room[]; messages: RoomMessage[] }
  expect(persisted.rooms.some(room => room.id === running.id)).toBe(false)
  expect(persisted.messages.some(message => message.roomId === running.id)).toBe(false)

  await delay(300)
  const removedAt = events.findIndex(event => event.type === 'room.removed' && event.roomId === running.id)
  expect(removedAt).toBeGreaterThan(-1)
  expect(leftover(running.id, 0).updated).toBe(true)
  expect(leftover(running.id, removedAt + 1)).toEqual({ updated: false, messages: false })
  expect(events.some(event => event.type === 'room.message_complete' && event.message.roomId === running.id)).toBe(false)
  expect(requests.length).toBe(started + 1)
}, 20_000)

test('rejects shell metacharacters, options, and malformed addresses at the ping endpoint', async () => {
  const ping = vi.fn(async (target: string) => ({ target, reachable: true, rttMs: 1 }))
  const { api, hub } = await setup({ ping })
  const rejected = ['127.0.0.1 & whoami', '127.0.0.1;hostname', '$(whoami)', '-t', '192.168.0.256', 'foo\r\nbar', '::1%eth0', 'foo/bar', 'a..b', ['foo'], 127, null]
  for (const target of rejected) {
    const response = await fetch(`${hub.url}/api/network/ping`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ target }) })
    expect(response.status, JSON.stringify(target)).toBe(400)
  }
  expect(ping).not.toHaveBeenCalled()
  for (const target of ['127.0.0.1', 'lab-node-1.local', '::1', '::ffff:192.168.1.12', 'example.test.']) {
    expect(await api('/api/network/ping', { target })).toEqual({ target, reachable: true, rttMs: 1 })
  }
  expect(ping.mock.calls.flat()).toEqual(['127.0.0.1', 'lab-node-1.local', '::1', '::ffff:192.168.1.12', 'example.test.'])
})

test('UDP discovery and bootstrap advertise the listening Hub and correct token', async () => {
  const udp = createSocket('udp4')
  await new Promise<void>(resolve => udp.bind(0, resolve))
  const discoveryPort = udp.address().port
  await new Promise<void>(resolve => udp.close(() => resolve()))
  const { hub, api, pair } = await setup({ disableDiscovery: false, discoveryPort })
  expect(new URL(await discoverHub({ port: discoveryPort, pairToken: pair.pairToken })).port).toBe(String(hub.port))
  expect(pair.joinCommand).toContain('/bootstrap/join.ps1')
  expect(pair.joinCommand).toContain(pair.pairToken)
  const rotated = await api<{ pairToken: string }>('/api/pair/rotate', {})
  expect(rotated.pairToken).not.toBe(pair.pairToken)
  await expect(discoverHub({ port: discoveryPort, pairToken: pair.pairToken, timeoutMs: 150 })).rejects.toThrow('No Hub answered')
  expect(new URL(await discoverHub({ port: discoveryPort, pairToken: rotated.pairToken })).port).toBe(String(hub.port))
  const node = new NodeAgentClient({ id: 'discovered', nodeKey: 'discovered-node-key', pairToken: rotated.pairToken, discoveryPort,
    adapters: new Map([['codex', mockAdapter('discovered', [])]]) }).start()
  cleanup.push(() => node.stop())
  await expect.poll(async () => (await api<HostNode[]>('/api/hosts')).find(host => host.id === 'discovered')?.status).toBe('online')
  const script = await fetch(`${hub.url}/bootstrap/join.ps1`).then(response => response.text())
  expect(script).toContain(`$env:AGENT_MESH_PAIR_TOKEN = '${rotated.pairToken}'`)
  expect(script).not.toContain('--pair-token')
  expect(script).toContain('packages/node-agent/dist/cli.js')
  expect(script).not.toContain(pair.pairToken)
  const embedded = JSON.parse(/\$meshFiles = '(.*)' \| ConvertFrom-Json/u.exec(script)?.[1] ?? '{}')
  expect(Object.keys(embedded)).toEqual(expect.arrayContaining([
    'package.json', 'packages/shared/dist/index.js', 'packages/node-agent/dist/cli.js',
    'packages/node-agent/dist/adapters/codebuddy.js', 'packages/node-agent/dist/adapters/copilot.js',
    'packages/node-agent/dist/adapters/cursor.js', 'packages/node-agent/dist/adapters/installer.js',
  ]))
})

test('protects management endpoints from browser origins and rebinding Host headers', async () => {
  const { hub } = await setup()
  const response = await fetch(`${hub.url}/api/network/info`, { headers: { Origin: 'http://other.test' } })
  expect(response.status).toBe(401)
  const rebound = await new Promise<number | undefined>((resolve, reject) => {
    const request = httpRequest(`${hub.url}/api/network/info`, { headers: { Host: 'other.test' } }, response => {
      response.resume()
      response.on('end', () => resolve(response.statusCode))
    })
    request.on('error', reject)
    request.end()
  })
  expect(rebound).toBe(401)
})

test('LocalSend-style LAN radar, live host rescan, and one-click CLI installer endpoint', async () => {
  const { hub, api, pair } = await setup()
  let loggedIn = false
  const dynamicCodex = {
    provider: 'codex' as const,
    detect: async () => ({ provider: 'codex' as const, installed: true, version: 'codex-cli 0.172.0' }),
    checkAuth: async () => ({ status: loggedIn ? 'logged_in' as const : 'not_logged_in' as const }),
    startLogin: async () => ({ status: 'logged_in' as const }),
    runTurn: async () => ({ status: 'completed' as const, content: 'ok' }),
    abort: () => {},
  }
  const node = new NodeAgentClient({
    id: 'lan-vm-1', nodeKey: 'lan-vm-key-123456', pairToken: pair.pairToken, hubUrl: hub.url,
    rescanIntervalMs: 0, enablePeerBeacon: false, adapters: new Map([['codex', dynamicCodex]]),
  }).start()
  cleanup.push(() => node.stop())
  await expect.poll(async () => (await api<HostNode[]>('/api/hosts')).find(h => h.id === 'lan-vm-1')?.detectedProviders[0]?.authStatus).toBe('not_logged_in')

  const scan1 = await api<{ scannedAt: string; peers: { hostId?: string; paired: boolean; detectedProviders?: { provider: string; authStatus?: string }[] }[] }>('/api/network/scan', { skipArp: true })
  const peer1 = scan1.peers.find(p => p.hostId === 'lan-vm-1')
  expect(peer1?.paired).toBe(true)
  expect(peer1?.detectedProviders?.[0]).toMatchObject({ provider: 'codex', authStatus: 'not_logged_in' })

  loggedIn = true
  await api('/api/hosts/lan-vm-1/rescan', {})
  await expect.poll(async () => (await api<HostNode[]>('/api/hosts')).find(h => h.id === 'lan-vm-1')?.detectedProviders[0]?.authStatus).toBe('logged_in')

  const installPs1 = await fetch(`${hub.url}/bootstrap/install-cli.ps1`).then(r => r.text())
  expect(installPs1).toContain('@openai/codex')
  expect(installPs1).toContain('opencode-ai')
  expect(installPs1).toContain('@tencent-ai/codebuddy-code')
  expect(installPs1.toLowerCase()).not.toContain(['cl', 'au', 'de'].join(''))
})

test('virtual host endpoints drive a WSL2 provider over WebSocket and serve bootstrap scripts', async () => {
  const { hub, api, pair } = await setup()
  const events = await subscribe(hub.url)
  const vms: VmInstance[] = []
  const calls: Array<{ op: string; name?: string; hubUrl?: string; pairToken?: string; scriptSha256?: string; packs?: string[] }> = []
  let guestToken = ''
  const env = (): VmEnvStatus => ({
    engine: 'wsl2', supported: true, wslInstalled: true, defaultVersion: 2, templateDistros: ['Ubuntu'],
    baseImageCached: true, freeDiskGb: 128, vms: vms.map(vm => ({ ...vm })),
  })
  const provider: VmProvider = {
    engine: 'wsl2',
    inspect: async () => env(),
    setup: async emit => { emit('WSL2 环境检测完成'); return { ok: true, env: env() } },
    create: async (options, context, emit) => {
      calls.push({ op: 'create', name: options.name, hubUrl: context.hubUrl, pairToken: context.pairToken, scriptSha256: context.scriptSha256, packs: options.packs })
      guestToken = context.pairToken
      emit(`正在导入受管虚拟主机（令牌 ${context.pairToken}）…`)
      const vm: VmInstance = { name: options.name, label: options.name.replace(/^amesh-/u, ''), engine: 'wsl2', state: 'stopped', version: 2, diskMb: 640, packs: options.packs }
      vms.push(vm)
      return { ok: true, detail: '已创建', env: env(), vm }
    },
    start: async (name, context, emit) => {
      calls.push({ op: 'start', name, hubUrl: context.hubUrl, pairToken: context.pairToken })
      emit(`正在接入 Hub（令牌 ${context.pairToken}）…`)
      const target = vms.find(vm => vm.name === name)
      if (target) target.state = 'running'
      return { ok: true, detail: '已启动', env: env(), vm: target }
    },
    stop: async (name, emit) => {
      calls.push({ op: 'stop', name })
      emit('正在释放内存…')
      const target = vms.find(vm => vm.name === name)
      if (target) target.state = 'stopped'
      // The token sits past the old truncation boundary; the Hub must redact before slicing.
      return { ok: true, detail: `${'x'.repeat(1990)}${guestToken}tail`, env: env(), vm: target }
    },
    remove: async (name, emit) => {
      calls.push({ op: 'remove', name })
      emit('正在删除受管目录…')
      const index = vms.findIndex(vm => vm.name === name)
      if (index >= 0) vms.splice(index, 1)
      return { ok: true, detail: '已删除', env: env() }
    },
  }
  const node = new NodeAgentClient({
    id: 'vm-host', name: 'win11-vm-host', nodeKey: randomUUID(), pairToken: pair.pairToken, hubUrl: hub.url,
    enablePeerBeacon: false, rescanIntervalMs: 0, adapters: new Map([['codex', mockAdapter('vm-host', [])]]), vmProvider: provider,
  }).start()
  cleanup.push(() => node.stop())
  await expect.poll(async () => (await api<HostNode[]>('/api/hosts')).find(host => host.id === 'vm-host')?.status).toBe('online')

  const envPath = '/api/hosts/vm-host/vms'
  expect(await api<VmEnvStatus>(envPath)).toMatchObject({ supported: true, wslInstalled: true, templateDistros: ['Ubuntu'], baseImageCached: true, freeDiskGb: 128, vms: [] })
  await expect(api(envPath, { name: '../evil' })).rejects.toThrow(/^400/u)
  await expect(api(envPath, { name: 'linux-1', packs: ['nope'] })).rejects.toThrow(/^400/u)
  await expect(api(envPath, { name: 'linux-1', proxyUrl: 'file:///etc/passwd' })).rejects.toThrow(/^400/u)

  for (const distro of ['Ubuntu 22.04 LTS', '../Ubuntu', 'Ubuntu;whoami', 'U'.repeat(41)]) {
    const response = await fetch(`${hub.url}${envPath}/setup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ distro }),
    })
    expect(response.status, distro).toBe(400)
  }
  const setupRequest = await api<{ requestId: string }>(`${envPath}/setup`, { distro: 'Ubuntu-24.04' })
  expect(setupRequest.requestId).toBeTruthy()
  const created = await api<{ requestId: string; name: string }>(envPath, { name: 'linux-1', templateDistro: 'Ubuntu', packs: ['codex'] })
  expect(created.name).toBe('amesh-linux-1')
  await expect.poll(async () => (await api<VmEnvStatus>(envPath)).vms.length).toBe(1)
  await expect.poll(() => calls.some(call => call.op === 'create')).toBe(true)
  const createCall = calls.find(call => call.op === 'create')!
  expect(createCall).toMatchObject({ name: 'amesh-linux-1', packs: ['codex'] })
  expect(createCall.hubUrl).toMatch(/^http:\/\//u)
  // The guest gets a one-time VM-scoped token and the exact bootstrap digest.
  expect(createCall.pairToken).toMatch(/^[a-f0-9]{64}$/u)
  expect(createCall.pairToken).not.toBe(pair.pairToken)
  expect(createCall.scriptSha256).toMatch(/^[a-f0-9]{64}$/u)

  // The auto-bootstrapped guest proves itself with that one-time token.
  const guest = new NodeAgentClient({
    id: 'amesh-linux-1', name: 'amesh-linux-1', nodeKey: randomUUID(), pairToken: createCall.pairToken!, hubUrl: hub.url,
    enablePeerBeacon: false, adapters: new Map([['codex', { ...mockAdapter('guest', []), detect: async () => ({ provider: 'codex' as const, installed: false }) }]]),
  }).start()
  cleanup.push(() => guest.stop())
  await expect.poll(async () => (await api<HostNode[]>('/api/hosts')).find(host => host.id === 'amesh-linux-1')?.status).toBe('online')

  await api('/api/hosts/vm-host/vms/amesh-linux-1/start', { packs: ['codex'] })
  await expect.poll(async () => (await api<VmEnvStatus>(envPath)).vms[0]?.state).toBe('running')
  await expect.poll(async () => (await api<VmEnvStatus>(envPath)).vms[0]?.pairedHostId).toBe('amesh-linux-1')
  expect(calls.find(call => call.op === 'start')?.name).toBe('amesh-linux-1')

  await guest.stop()
  await expect.poll(async () => (await api<HostNode[]>('/api/hosts')).find(host => host.id === 'amesh-linux-1')?.status).toBe('offline')
  const stopRequest = await api<{ requestId: string }>(`/api/hosts/vm-host/vms/amesh-linux-1/stop`, {})
  await expect.poll(async () => (await api<VmEnvStatus>(envPath)).vms[0]?.state).toBe('stopped')

  // The settled result is retrievable by request id, with the token redacted before truncation.
  await expect.poll(async () => (await fetch(`${hub.url}/api/vm-ops/${stopRequest.requestId}`)).status).toBe(200)
  const finished = await fetch(`${hub.url}/api/vm-ops/${stopRequest.requestId}`).then(response => response.json()) as { hostId: string; result: { ok: boolean; detail?: string } }
  expect(finished.hostId).toBe('vm-host')
  expect(finished.result.ok).toBe(true)
  expect(finished.result.detail).toContain('***')
  expect(finished.result.detail).not.toContain(guestToken)
  expect(finished.result.detail).not.toContain(guestToken.slice(0, 12))
  expect((await fetch(`${hub.url}/api/vm-ops/${randomUUID()}`)).status).toBe(404)

  const deletion = await fetch(`${hub.url}/api/hosts/vm-host/vms/amesh-linux-1?cleanup=1`, { method: 'DELETE' })
  expect(deletion.status).toBe(202)
  const accepted = await deletion.json() as { requestId: string; name: string }
  expect(accepted.requestId).toBeTruthy()
  expect(accepted.name).toBe('amesh-linux-1')
  await expect.poll(async () => (await api<VmEnvStatus>(envPath)).vms.length).toBe(0)
  await expect.poll(async () => (await api<HostNode[]>('/api/hosts')).some(host => host.id === 'amesh-linux-1')).toBe(false)
  expect(hub.store.state.vmBindings?.['vm-host:amesh-linux-1']).toBeUndefined()

  const joinLinux = await fetch(`${hub.url}/bootstrap/join-linux.sh`)
  expect(joinLinux.status).toBe(200)
  const script = await joinLinux.text()
  expect(script).toContain('packages/node-agent/dist/cli.js')
  expect(script).toContain('AGENT_MESH_PAIR_TOKEN')
  expect(script).toContain('--omit=dev')
  expect(script).toContain('@openai/codex')
  expect(script).toContain('ipvsadm haproxy nginx curl iproute2')
  expect(script).not.toContain(pair.pairToken)
  // Node is reused before download, the bootstrap is serialized, and old PIDs are verified twice.
  expect(script).toContain('PATH="$NODE_HOME/bin:$PATH"')
  expect(script).toContain('flock -w 600 9')
  expect(script).toContain('"/proc/$1/cmdline"')
  expect(script).toContain('ln -sfn "$NODE_HOME/bin/$tool" "$target"')
  expect(script).toContain('/etc/profile.d/agent-mesh-node.sh')
  expect(script).toContain('mktemp /etc/profile.d/.agent-mesh-node.sh.XXXXXX')
  expect(script).toContain('chmod 644 "$PROFILE_TMP"')
  expect(script).toContain('mv -fT "$PROFILE_TMP" /etc/profile.d/agent-mesh-node.sh')
  expect(script).not.toContain('mv -f "$PROFILE_TMP" /etc/profile.d/agent-mesh-node.sh')
  expect(script).toContain('[ ! -L /etc/profile.d ]')
  expect(script).toContain('[ ! -L /usr/local/bin ]')
  expect(script).not.toContain('> /etc/profile.d/agent-mesh-node.sh')
  expect(script).toContain('is_amesh_pid "$OLD_PID"')
  expect((script.match(/is_amesh_pid "\$OLD_PID"/gu) ?? []).length).toBe(2)
  expect(script).toContain('nohup "$NODE_BIN"')
  expect(script).toContain('9>&- &')
  expect(script).not.toContain('nohup env ')
  expect(script).toContain('AGENT_MESH_HUB')
  expect(script).toContain('sha256sum "$WORK_DIR/node.tar.gz"')
  const bundledJson = /\nprintf '%s' '([^\n]*)' > "\$WORK_DIR\/bundle\.json"\n/u.exec(script)?.[1]
  expect(bundledJson).toBeTruthy()
  const bundled = JSON.parse(bundledJson!) as Record<string, string>
  expect(Object.keys(bundled)).toEqual(expect.arrayContaining(['package.json', 'packages/shared/dist/index.js', 'packages/node-agent/dist/cli.js']))

  const wslScript = await fetch(`${hub.url}/bootstrap/install-wsl.ps1`)
  expect(wslScript.status).toBe(200)
  const wsl = await wslScript.text()
  expect(wsl).toContain('wsl.exe --install')
  expect(wsl).toContain('--no-launch')
  expect(wsl).toContain('$allowed -notcontains $Distro')
  expect(wsl).toContain('-PassThru')
  expect(wsl).toContain('$after = Find-Distro $Distro')
  expect(wsl).toContain('$after.Version -ne 2')
  expect(wsl).toContain('exit 5')
  expect(wsl.toLowerCase()).not.toContain(['cl', 'au', 'de'].join(''))

  for (const path of ['/bootstrap/join-linux.sh', '/bootstrap/install-wsl.ps1']) {
    const denied = await fetch(`${hub.url}${path}`, { headers: { Origin: 'http://other.test' } })
    expect(denied.status, path).toBe(401)
  }

  const info = await api<{ joinLinuxCommand: string; installWslCommand: string }>('/api/network/info')
  expect(info.joinLinuxCommand).toContain('/bootstrap/join-linux.sh')
  expect(info.joinLinuxCommand).toContain('AGENT_MESH_PAIR_TOKEN')
  expect(info.joinLinuxCommand).toContain('AGENT_MESH_HUB')
  expect(info.joinLinuxCommand).toContain('-K -')
  expect(info.joinLinuxCommand).toContain("--proto '=http,https'")
  expect(info.joinLinuxCommand).toContain('--max-redirs 0')
  expect(info.joinLinuxCommand).toContain('sha256sum -c -')
  expect(info.joinLinuxCommand).toContain('-o "$TMP_SCRIPT"')
  expect(info.joinLinuxCommand).not.toContain('Authorization: Bearer \'')
  expect(info.joinLinuxCommand).not.toContain(pair.pairToken)
  const joinDigest = /printf '%s  %s\\n' '([a-f0-9]{64})'/u.exec(info.joinLinuxCommand)?.[1]
  expect(joinDigest).toBeTruthy()
  expect(createHash('sha256').update(script, 'utf8').digest('hex')).toBe(joinDigest)
  expect(info.installWslCommand).toContain('/bootstrap/install-wsl.ps1')
  expect(info.installWslCommand).toContain('Get-FileHash')
  expect(info.installWslCommand).not.toContain(pair.pairToken)
  const wslDigest = /if \(\$meshWslHash -ne '([a-f0-9]{64})'\)/u.exec(info.installWslCommand)?.[1]
  expect(wslDigest).toBeTruthy()
  expect(createHash('sha256').update(wsl, 'utf8').digest('hex')).toBe(wslDigest)

  const vmFrames = events.filter(event => event.type === 'vm.event' || event.type === 'vm.complete')
  expect(vmFrames.some(event => event.type === 'vm.event' && event.hostId === 'vm-host')).toBe(true)
  expect(vmFrames.some(event => event.type === 'vm.complete' && event.hostId === 'vm-host' && event.result.ok)).toBe(true)
  expect(JSON.stringify(vmFrames)).not.toContain(pair.pairToken)
  expect(guestToken).toMatch(/^[a-f0-9]{64}$/u)
  expect(JSON.stringify(vmFrames)).not.toContain(guestToken)
  expect(JSON.stringify(vmFrames)).not.toContain(guestToken.slice(0, 12))
  expect(vmFrames.some(event => event.type === 'vm.event' && event.message.includes('***'))).toBe(true)
}, 20_000)

test('health-check, isolation and clean-browser endpoints validate input and never echo proxy credentials', async () => {
  const { hub, api, pair } = await setup()
  const events = await subscribe(hub.url)
  const proxy = 'http://alice:supersecret@127.0.0.1:7890/'
  const isolationProfile: VmIsolationProfile = {
    proxyUrl: proxy, timezone: 'America/Los_Angeles', locale: 'en_US.UTF-8', strictProxy: true,
    expectedExitIp: '203.0.113.10', expectedCountry: 'US',
  }
  const healthReport: VmEnvHealthReport = {
    vmName: 'amesh-lab', checkedAt: '2026-01-01T00:00:00.000Z', overall: 'ready', proxyUsed: proxy,
    exitIp: '203.0.113.10', exitCountry: 'US', exitCity: 'Los Angeles', exitTimezone: 'America/Los_Angeles',
    exitOrg: 'Example Networks', latencyAvgMs: 100, latencyJitterMs: 20, lossPercent: 0,
    guestTimezone: 'America/Los_Angeles', guestLocale: 'en_US.UTF-8', guestIpv6Count: 0,
    checks: [
      { id: 'proxy_stability', label: '代理稳定性', status: 'pass', detail: `经 ${proxy} 测得 100ms。` },
      { id: 'exit_ip', label: '出口 IP', status: 'pass', detail: '当前出口 IPv4：203.0.113.10。' },
      { id: 'non_cn', label: '出口地区', status: 'pass', detail: '出口国家：US。' },
      { id: 'timezone', label: '时区对齐', status: 'pass', detail: '来宾时区与目标一致。' },
      { id: 'locale', label: '语言区域', status: 'pass', detail: '来宾语言区域：en_US.UTF-8。' },
      { id: 'ipv6', label: 'IPv6 泄露', status: 'pass', detail: '未发现全局 IPv6 地址。' },
      { id: 'dns_leak', label: 'DNS 防泄露', status: 'pass', detail: '公网 53 直连已被阻断。' },
    ],
  }
  const isolationCalls: VmIsolationProfile[] = []
  const browserUrls: string[] = []
  let healthCalls = 0
  const baseEnv = (): VmEnvStatus => ({
    engine: 'wsl2', supported: true, wslInstalled: true, defaultVersion: 2, templateDistros: ['Ubuntu'],
    baseImageCached: true, freeDiskGb: 64,
    hyperv: { supported: true, osCaption: 'Windows 11 Pro', vmmsRunning: true, hypervisorPresent: true, detail: '运行中 · 已就绪' },
    vms: [{
      name: 'amesh-lab', label: 'lab', engine: 'wsl2', state: 'running', version: 2,
      isolation: { ...isolationProfile },
      lastHealth: { ...healthReport, checks: healthReport.checks.map(check => ({ ...check })) },
      browserProfileReady: true,
    }],
  })
  const vm = () => baseEnv().vms[0]
  const provider: VmProvider = {
    engine: 'wsl2',
    inspect: async () => baseEnv(),
    setup: async () => ({ ok: true, env: baseEnv() }),
    create: async () => ({ ok: true, env: baseEnv() }),
    start: async () => ({ ok: true, env: baseEnv() }),
    stop: async () => ({ ok: true, env: baseEnv() }),
    remove: async () => ({ ok: true, env: baseEnv() }),
    healthCheck: async (_name, emit) => {
      healthCalls += 1
      emit(`正在通过 ${proxy} 体检…`)
      return { ok: true, detail: '环境体检完成。', env: baseEnv(), vm: vm(), health: healthReport }
    },
    applyIsolation: async (_name, profile, emit) => {
      isolationCalls.push(profile)
      emit(`正在通过 ${proxy} 应用隔离…`)
      return { ok: true, detail: '环境净化配置已应用。', env: baseEnv(), vm: vm(), health: healthReport }
    },
    launchBrowser: async (_name, url, emit) => {
      browserUrls.push(url)
      emit(`正在使用 ${proxy} 启动浏览器…`)
      return {
        ok: true, detail: '洁净浏览器已启动。', env: baseEnv(), vm: vm(),
        browser: {
          ok: true, detail: '洁净浏览器已启动。', browser: 'C:/Program Files/Google/Chrome/Application/chrome.exe',
          profileDir: 'C:/Users/tester/AgentMesh/vms/amesh-lab/browser-profile', timezone: 'America/Los_Angeles',
          locale: 'en_US.UTF-8', proxyRedacted: proxy, url: url || 'https://browserleaks.com/ip',
        },
      }
    },
  }
  const node = new NodeAgentClient({
    id: 'vm-isolation-host', name: 'vm-isolation-host', nodeKey: randomUUID(), pairToken: pair.pairToken, hubUrl: hub.url,
    enablePeerBeacon: false, rescanIntervalMs: 0, adapters: new Map([['codex', mockAdapter('vm-isolation-host', [])]]), vmProvider: provider,
  }).start()
  cleanup.push(() => node.stop())
  await expect.poll(async () => (await api<HostNode[]>('/api/hosts')).find(host => host.id === 'vm-isolation-host')?.status).toBe('online')

  const envPath = '/api/hosts/vm-isolation-host/vms'
  const vmPath = `${envPath}/amesh-lab`
  const env = await api<VmEnvStatus>(envPath)
  expect(env.hyperv).toMatchObject({ supported: true, vmmsRunning: true, hypervisorPresent: true })
  const listed = env.vms[0]
  expect(listed?.isolation).toMatchObject({ timezone: 'America/Los_Angeles', locale: 'en_US.UTF-8', strictProxy: true, expectedCountry: 'US' })
  expect(listed?.isolation?.proxyUrl).not.toContain('supersecret')
  expect(listed?.lastHealth?.overall).toBe('ready')
  expect(listed?.lastHealth?.proxyUsed).not.toContain('supersecret')
  expect(listed?.browserProfileReady).toBe(true)
  expect(JSON.stringify(env)).not.toContain('supersecret')

  const health = await api<VmEnvHealthReport>(`${vmPath}/health-check`, {})
  expect(healthCalls).toBe(1)
  expect(health.overall).toBe('ready')
  expect(health.checks).toHaveLength(7)
  expect(health.proxyUsed).not.toContain('supersecret')
  expect(JSON.stringify(health)).not.toContain('supersecret')
  await expect(api(`${envPath}/bad_name/health-check`, {})).rejects.toThrow(/^400/u)

  for (const invalid of [
    { expectedCountry: 'CN' },
    { timezone: '../etc/passwd' },
    { proxyUrl: 'file:///etc/passwd' },
    { locale: 'en-US' },
    { strictProxy: 'yes' },
  ]) {
    await expect(api(`${vmPath}/isolation`, invalid)).rejects.toThrow(/^400/u)
  }
  await expect(api(`${vmPath}/isolation`, { proxyUrl: 'http://alice:supersecret@127.0.0.1:7890', timezone: 'Asia/Tokyo' }))
    .resolves.toMatchObject({ name: 'amesh-lab' })
  await expect.poll(() => isolationCalls.length).toBe(1)
  expect(isolationCalls[0]).toMatchObject({ proxyUrl: 'http://alice:supersecret@127.0.0.1:7890/', timezone: 'Asia/Tokyo' })
  expect(isolationCalls[0]?.locale).toBeUndefined()

  const accepted = await api<{ requestId: string }>(`${vmPath}/isolation`, {
    proxyUrl: 'http://alice:supersecret@127.0.0.1:7890', timezone: 'America/Los_Angeles', locale: 'en_US',
    strictProxy: true, expectedExitIp: '203.0.113.10', expectedCountry: 'US',
  })
  expect(accepted.requestId).toBeTruthy()
  await expect.poll(async () => (await fetch(`${hub.url}/api/vm-ops/${accepted.requestId}`)).status).toBe(200)
  const finished = await fetch(`${hub.url}/api/vm-ops/${accepted.requestId}`).then(response => response.json()) as { result: { ok: boolean } }
  expect(finished.result.ok).toBe(true)
  expect(JSON.stringify(finished)).not.toContain('supersecret')

  for (const url of [
    'javascript:alert(1)', 'file:///C:/secret.txt', 'http://example.com/', 'https://user:pass@example.com/',
  ]) {
    await expect(api(`${vmPath}/browser`, { url })).rejects.toThrow(/^400/u)
  }
  const browser = await api<VmBrowserLaunchResult>(`${vmPath}/browser`, { url: 'https://browserleaks.com/ip' })
  expect(browserUrls.at(-1)).toBe('https://browserleaks.com/ip')
  expect(browser).toMatchObject({ ok: true, timezone: 'America/Los_Angeles', locale: 'en_US.UTF-8', url: 'https://browserleaks.com/ip' })
  expect(browser.proxyRedacted).not.toContain('supersecret')
  expect(JSON.stringify(browser)).not.toContain('supersecret')
  const defaulted = await api<VmBrowserLaunchResult>(`${vmPath}/browser`, {})
  expect(browserUrls.at(-1)).toBe('')
  expect(defaulted.url).toBe('https://browserleaks.com/ip')
  expect(JSON.stringify(events)).not.toContain('supersecret')
}, 20_000)

test('join-linux bootstrap replaces a directory symlink atomically and keeps all guards', async () => {
  const { hub } = await setup()
  const script = await fetch(`${hub.url}/bootstrap/join-linux.sh`).then(response => response.text())

  expect(script).toContain('[ ! -L /usr/local/bin ]')
  expect(script).toContain('[ ! -L /etc/profile.d ]')
  expect(script).toContain('ln -sfn "$NODE_HOME/bin/$tool" "$target"')
  expect(script).toContain('mktemp /etc/profile.d/.agent-mesh-node.sh.XXXXXX')
  expect(script).toContain('mv -fT "$PROFILE_TMP" /etc/profile.d/agent-mesh-node.sh')
  expect(script).not.toContain('mv -f "$PROFILE_TMP" /etc/profile.d/agent-mesh-node.sh')

  if (process.platform === 'win32') return
  const base = await mkdtemp(join(tmpdir(), 'agent-mesh-profile-link-'))
  cleanup.push(() => rm(base, { recursive: true, force: true }))
  const realDir = join(base, 'real-profile-d')
  const nodeBin = join(base, 'node-bin')
  await mkdir(realDir, { recursive: true })
  await mkdir(nodeBin, { recursive: true })
  const nodeSource = join(nodeBin, 'node')
  await writeFile(nodeSource, '#!/bin/sh\n')
  const binLink = join(base, 'agent-mesh-node')
  const profileLink = join(base, 'agent-mesh-node.sh')
  await symlink(realDir, binLink)
  await symlink(realDir, profileLink)
  const profileTmp = join(base, '.agent-mesh-node.sh.tmp')
  await writeFile(profileTmp, 'export PATH="/usr/local/agent-mesh-node/bin:/usr/local/bin:$PATH"\n')

  await execute('sh', ['-c', 'ln -sfn "$1" "$2"', 'sh', nodeSource, binLink])
  await execute('sh', ['-c', 'mv -fT "$1" "$2" || rm -f "$1"', 'sh', profileTmp, profileLink])

  expect(await readdir(realDir)).toEqual([])
  expect((await lstat(binLink)).isSymbolicLink()).toBe(true)
  expect(await readlink(binLink)).toBe(nodeSource)
  expect((await lstat(profileLink)).isSymbolicLink()).toBe(false)
  expect(await readFile(profileLink, 'utf8')).toContain('/usr/local/agent-mesh-node/bin')
  await expect(stat(profileTmp)).rejects.toThrow()
})

test('vm-op lookup returns 202 while pending, 200 when finished and 404 for an unknown id', async () => {
  const { hub, api, pair } = await setup()
  const hostId = 'vm-op-status-host'
  const vms: VmInstance[] = [{ name: 'amesh-pending', label: 'pending', engine: 'wsl2', state: 'running', version: 2 }]
  const env = (): VmEnvStatus => ({ engine: 'wsl2', supported: true, wslInstalled: true, templateDistros: ['Ubuntu'], baseImageCached: true, vms: vms.map(vm => ({ ...vm })) })
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const provider: VmProvider = {
    engine: 'wsl2',
    inspect: async () => env(),
    setup: async () => ({ ok: true }),
    create: async () => ({ ok: true }),
    start: async () => ({ ok: true }),
    stop: async name => {
      await gate
      const target = vms.find(vm => vm.name === name)
      if (target) target.state = 'stopped'
      return { ok: true, detail: '已停止', env: env(), vm: target }
    },
    remove: async () => ({ ok: true }),
  }
  const node = new NodeAgentClient({
    id: hostId, name: hostId, nodeKey: randomUUID(), pairToken: pair.pairToken, hubUrl: hub.url,
    enablePeerBeacon: false, rescanIntervalMs: 0, adapters: new Map([['codex', mockAdapter(hostId, [])]]), vmProvider: provider,
  }).start()
  cleanup.push(() => node.stop())
  await expect.poll(async () => (await api<HostNode[]>('/api/hosts')).find(host => host.id === hostId)?.status).toBe('online')

  const accepted = await api<{ hostId: string; requestId: string }>(`/api/hosts/${hostId}/vms/amesh-pending/stop`, {})
  try {
    const pending = await fetch(`${hub.url}/api/vm-ops/${accepted.requestId}`)
    expect(pending.status).toBe(202)
    expect(await pending.json()).toEqual({ hostId, pending: true })
  } finally {
    release()
  }
  await expect.poll(async () => (await fetch(`${hub.url}/api/vm-ops/${accepted.requestId}`)).status).toBe(200)
  const finished = await fetch(`${hub.url}/api/vm-ops/${accepted.requestId}`).then(response => response.json()) as { hostId: string; result: { ok: boolean; detail?: string } }
  expect(finished).toMatchObject({ hostId, result: { ok: true, detail: '已停止' } })
  expect((await fetch(`${hub.url}/api/vm-ops/${randomUUID()}`)).status).toBe(404)
}, 20_000)

test('one-time join tokens keep same-named VMs bound to their exact parent host', async () => {
  const { hub, api, pair } = await setup()
  const tokens: Record<string, string | undefined> = {}
  const makeProvider = (hostId: string): VmProvider => {
    const vms: VmInstance[] = []
    const env = (): VmEnvStatus => ({
      engine: 'wsl2', supported: true, wslInstalled: true, defaultVersion: 2, templateDistros: ['Ubuntu'],
      baseImageCached: true, freeDiskGb: 64, vms: vms.map(vm => ({ ...vm })),
    })
    return {
      engine: 'wsl2',
      inspect: async () => env(),
      setup: async () => ({ ok: true, env: env() }),
      create: async (options, context) => {
        tokens[hostId] = context.pairToken
        const vm: VmInstance = { name: options.name, label: options.name.slice(6), engine: 'wsl2', state: 'stopped', version: 2, packs: options.packs }
        vms.push(vm)
        return { ok: true, detail: '已创建', env: env(), vm }
      },
      start: async name => {
        const target = vms.find(vm => vm.name === name)
        if (target) target.state = 'running'
        return { ok: true, env: env(), vm: target }
      },
      stop: async name => {
        const target = vms.find(vm => vm.name === name)
        if (target) target.state = 'stopped'
        return { ok: true, env: env(), vm: target }
      },
      remove: async name => {
        const index = vms.findIndex(vm => vm.name === name)
        if (index >= 0) vms.splice(index, 1)
        return { ok: true, env: env() }
      },
    }
  }
  for (const id of ['host-a', 'host-b']) {
    const node = new NodeAgentClient({
      id, name: id, nodeKey: randomUUID(), pairToken: pair.pairToken, hubUrl: hub.url, enablePeerBeacon: false, rescanIntervalMs: 0,
      adapters: new Map([['codex', mockAdapter(id, [])]]), vmProvider: makeProvider(id),
    }).start()
    cleanup.push(() => node.stop())
  }
  await expect.poll(async () => (await api<HostNode[]>('/api/hosts')).filter(host => host.status === 'online').length).toBe(2)
  await api('/api/hosts/host-a/vms', { name: 'shared' })
  await api('/api/hosts/host-b/vms', { name: 'shared' })
  await expect.poll(() => !!tokens['host-a'] && !!tokens['host-b']).toBe(true)
  expect(tokens['host-a']).toMatch(/^[a-f0-9]{64}$/u)
  expect(tokens['host-b']).toMatch(/^[a-f0-9]{64}$/u)
  expect(tokens['host-a']).not.toBe(tokens['host-b'])

  const guest = (id: string, token: string) => new NodeAgentClient({
    id, name: 'amesh-shared', nodeKey: randomUUID(), pairToken: token, hubUrl: hub.url, enablePeerBeacon: false, rescanIntervalMs: 0,
    adapters: new Map([['codex', { ...mockAdapter(id, []), detect: async () => ({ provider: 'codex' as const, installed: false }) }]]),
  }).start()
  const guestA = guest('guest-a', tokens['host-a']!)
  const guestB = guest('guest-b', tokens['host-b']!)
  cleanup.push(() => guestA.stop(), () => guestB.stop())
  const card = async (hostId: string) => (await api<VmEnvStatus>(`/api/hosts/${hostId}/vms`)).vms[0]
  await expect.poll(async () => (await card('host-a'))?.pairedHostId).toBe('guest-a')
  await expect.poll(async () => (await card('host-b'))?.pairedHostId).toBe('guest-b')
  expect(hub.store.state.vmBindings).toMatchObject({ 'host-a:amesh-shared': 'guest-a', 'host-b:amesh-shared': 'guest-b' })

  // A consumed token can never be replayed for another host id.
  const replay = new WebSocket(websocketUrl(hub.url, '/ws/node'))
  cleanup.push(async () => { replay.terminate() })
  await new Promise<void>((resolve, reject) => { replay.once('open', resolve); replay.once('error', reject) })
  const closed = new Promise<number>(resolve => replay.once('close', code => resolve(code)))
  replay.send(JSON.stringify({
    type: 'node.register', version: PROTOCOL_VERSION, nodeKey: randomUUID(), pairToken: tokens['host-a'],
    host: { id: 'guest-evil', name: 'amesh-shared', hostname: 'evil', ips: ['127.0.0.1'], platform: 'linux', detectedProviders: [] },
  }))
  expect(await closed).toBe(1008)

  // Deleting on host A cleans only A's guest and binding; B keeps its own.
  const deletion = await fetch(`${hub.url}/api/hosts/host-a/vms/amesh-shared?cleanup=1`, { method: 'DELETE' })
  expect(deletion.status).toBe(202)
  expect((await deletion.json() as { requestId?: string }).requestId).toBeTruthy()
  await expect.poll(async () => (await api<HostNode[]>('/api/hosts')).some(host => host.id === 'guest-a')).toBe(false)
  expect((await api<HostNode[]>('/api/hosts')).some(host => host.id === 'guest-b')).toBe(true)
  await expect.poll(async () => (await api<VmEnvStatus>('/api/hosts/host-a/vms')).vms.length).toBe(0)
  expect((await api<VmEnvStatus>('/api/hosts/host-b/vms')).vms[0]?.pairedHostId).toBe('guest-b')
  expect(hub.store.state.vmBindings?.['host-b:amesh-shared']).toBe('guest-b')
  expect(hub.store.state.vmBindings?.['host-a:amesh-shared']).toBeUndefined()
}, 20_000)

test('VM endpoints fail fast with an upgrade hint for nodes that declare no wsl2 capability', async () => {
  const { hub, api, pair } = await setup()
  const socket = new WebSocket(websocketUrl(hub.url, '/ws/node'))
  cleanup.push(async () => { socket.terminate() })
  await new Promise<void>((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject) })
  socket.on('message', raw => {
    const frame = JSON.parse(raw.toString()) as HubToNode
    if (frame.type === 'node.ping') socket.send(JSON.stringify({ type: 'node.pong', nonce: frame.nonce }))
  })
  socket.send(JSON.stringify({
    type: 'node.register', version: PROTOCOL_VERSION, nodeKey: randomUUID(), pairToken: pair.pairToken,
    host: { id: 'legacy-node', name: 'legacy', hostname: 'legacy', ips: ['127.0.0.1'], platform: 'win32', detectedProviders: [] },
  }))
  await expect.poll(async () => (await api<HostNode[]>('/api/hosts')).find(host => host.id === 'legacy-node')?.status).toBe('online')
  expect((await api<HostNode[]>('/api/hosts')).find(host => host.id === 'legacy-node')?.vmEngines).toEqual([])

  const inspect = await fetch(`${hub.url}/api/hosts/legacy-node/vms`)
  expect(inspect.status).toBe(400)
  expect(((await inspect.json()) as { error: string }).error).toContain('升级')
  const create = await fetch(`${hub.url}/api/hosts/legacy-node/vms`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'linux-1' }),
  })
  expect(create.status).toBe(400)
  expect(((await create.json()) as { error: string }).error).toContain('升级')
})

test('hub address selection honours the real interface netmask instead of a /24 guess', () => {
  const interfaces = {
    Ethernet: [{ address: '172.16.10.5', netmask: '255.255.0.0', family: 'IPv4', mac: '00:00:00:00:00:01', internal: false, cidr: '172.16.10.5/16' }],
    Wifi: [{ address: '10.9.9.9', netmask: '255.255.255.0', family: 'IPv4', mac: '00:00:00:00:00:02', internal: false, cidr: '10.9.9.9/24' }],
  }
  expect(hubAddressForTarget(['172.16.200.4'], 3890, interfaces as never)).toBe('http://172.16.10.5:3890')
  expect(hubAddressForTarget(['10.9.9.200'], 3890, interfaces as never)).toBe('http://10.9.9.9:3890')
  expect(hubAddressForTarget(['192.168.1.7', 'not-an-ip'], 3890, interfaces as never)).toBeUndefined()
})

test('a known guest consumes a fresh VM token and rebuilds its binding', async () => {
  const { hub, api, pair } = await setup()
  const vms: VmInstance[] = []
  let token: string | undefined
  const provider: VmProvider = {
    engine: 'wsl2',
    inspect: async () => ({ engine: 'wsl2', supported: true, wslInstalled: true, templateDistros: ['Ubuntu'], baseImageCached: true, vms: vms.map(vm => ({ ...vm })) }),
    setup: async () => ({ ok: true }),
    create: async options => {
      const vm: VmInstance = { name: options.name, label: options.name.slice(6), engine: 'wsl2', state: 'stopped', version: 2 }
      vms.push(vm)
      return { ok: true, vm }
    },
    start: async () => ({ ok: true }),
    stop: async () => ({ ok: true }),
    remove: async () => ({ ok: true }),
  }
  // Capture the one-time token handed to the VM provider.
  const defaultCreate = provider.create
  provider.create = async (options, context, emit) => {
    token = context.pairToken
    return defaultCreate(options, context, emit)
  }
  const host = new NodeAgentClient({
    id: 'host-known', nodeKey: randomUUID(), pairToken: pair.pairToken, hubUrl: hub.url,
    enablePeerBeacon: false, rescanIntervalMs: 0, adapters: new Map([['codex', mockAdapter('host-known', [])]]), vmProvider: provider,
  }).start()
  cleanup.push(() => host.stop())
  const guestKey = 'known-guest-node-key-123456'
  const guest = new NodeAgentClient({
    id: 'guest-known', nodeKey: guestKey, pairToken: pair.pairToken, hubUrl: hub.url,
    enablePeerBeacon: false, rescanIntervalMs: 0,
    adapters: new Map([['codex', { ...mockAdapter('guest-known', []), detect: async () => ({ provider: 'codex' as const, installed: false }) }]]),
  }).start()
  cleanup.push(() => guest.stop())
  await expect.poll(async () => (await api<HostNode[]>('/api/hosts')).filter(item => item.status === 'online').length).toBe(2)

  await api('/api/hosts/host-known/vms', { name: 'rebind' })
  await expect.poll(() => !!token).toBe(true)

  // The guest is already known by nodeKey; the fresh VM token must still be consumed and bound.
  const socket = new WebSocket(websocketUrl(hub.url, '/ws/node'))
  cleanup.push(async () => { socket.terminate() })
  await new Promise<void>((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject) })
  socket.send(JSON.stringify({
    type: 'node.register', version: PROTOCOL_VERSION, nodeKey: guestKey, pairToken: token,
    host: { id: 'guest-known', name: 'amesh-rebind', hostname: 'guest', ips: ['127.0.0.1'], platform: 'linux', detectedProviders: [] },
  }))
  await expect.poll(() => hub.store.state.vmBindings?.['host-known:amesh-rebind']).toBe('guest-known')
}, 20_000)

test('cleanup removes an idle guest account with its guest and keeps a busy guest binding', async () => {
  const { hub, api, pair } = await setup()
  const events = await subscribe(hub.url)
  const tokens: string[] = []
  const vms: VmInstance[] = []
  const provider: VmProvider = {
    engine: 'wsl2',
    inspect: async () => ({ engine: 'wsl2', supported: true, wslInstalled: true, templateDistros: ['Ubuntu'], baseImageCached: true, vms: vms.map(vm => ({ ...vm })) }),
    setup: async () => ({ ok: true }),
    create: async (options, context) => {
      tokens.push(context.pairToken)
      const vm: VmInstance = { name: options.name, label: options.name.slice(6), engine: 'wsl2', state: 'stopped', version: 2 }
      vms.push(vm)
      return { ok: true, env: undefined, vm }
    },
    start: async () => ({ ok: true }),
    stop: async () => ({ ok: true }),
    remove: async name => {
      const index = vms.findIndex(vm => vm.name === name)
      if (index >= 0) vms.splice(index, 1)
      return { ok: true, detail: '已删除' }
    },
  }
  const host = new NodeAgentClient({
    id: 'cleanup-host', nodeKey: randomUUID(), pairToken: pair.pairToken, hubUrl: hub.url,
    enablePeerBeacon: false, rescanIntervalMs: 0, adapters: new Map([['codex', mockAdapter('cleanup-host', [])]]), vmProvider: provider,
  }).start()
  cleanup.push(() => host.stop())
  await expect.poll(async () => (await api<HostNode[]>('/api/hosts')).find(item => item.id === 'cleanup-host')?.status).toBe('online')

  const guestFor = (id: string, token: string) => new NodeAgentClient({
    id, name: id, nodeKey: randomUUID(), pairToken: token, hubUrl: hub.url,
    enablePeerBeacon: false, rescanIntervalMs: 0, adapters: new Map([['codex', mockAdapter(id, [])]]),
  }).start()

  await api('/api/hosts/cleanup-host/vms', { name: 'idle' })
  await expect.poll(() => tokens.length).toBe(1)
  const idleGuest = guestFor('guest-idle', tokens[0]!)
  cleanup.push(() => idleGuest.stop())
  await expect.poll(async () => (await api<HostNode[]>('/api/hosts')).some(item => item.id === 'guest-idle' && item.status === 'online')).toBe(true)
  await expect.poll(() => hub.store.state.accounts.some(account => account.hostId === 'guest-idle')).toBe(true)
  const idleAccount = hub.store.state.accounts.find(account => account.hostId === 'guest-idle')!

  const idleDelete = await fetch(`${hub.url}/api/hosts/cleanup-host/vms/amesh-idle?cleanup=1`, { method: 'DELETE' })
  expect(idleDelete.status).toBe(202)
  await expect.poll(async () => (await api<HostNode[]>('/api/hosts')).some(item => item.id === 'guest-idle')).toBe(false)
  expect(hub.store.state.accounts.some(account => account.id === idleAccount.id)).toBe(false)
  expect(hub.store.state.vmBindings?.['cleanup-host:amesh-idle']).toBeUndefined()

  await api('/api/hosts/cleanup-host/vms', { name: 'busy' })
  await expect.poll(() => tokens.length).toBe(2)
  const busyGuest = guestFor('guest-busy', tokens[1]!)
  cleanup.push(() => busyGuest.stop())
  await expect.poll(async () => (await api<HostNode[]>('/api/hosts')).some(item => item.id === 'guest-busy' && item.status === 'online')).toBe(true)
  await expect.poll(() => hub.store.state.accounts.some(account => account.hostId === 'guest-busy')).toBe(true)
  const busyAccount = hub.store.state.accounts.find(account => account.hostId === 'guest-busy')!
  hub.store.state.workers.push({
    id: 'busy-worker', accountId: busyAccount.id, hostId: 'guest-busy', provider: 'codex', sandboxMode: 'read-only',
    spec: 'busy', status: 'running', turns: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  })

  const busyDelete = await fetch(`${hub.url}/api/hosts/cleanup-host/vms/amesh-busy?cleanup=1`, { method: 'DELETE' })
  expect(busyDelete.status).toBe(202)
  const busyAccepted = await busyDelete.json() as { requestId: string }
  await expect.poll(async () => (await api<VmEnvStatus>('/api/hosts/cleanup-host/vms')).vms.length).toBe(0)
  // The guest-retention reason is part of the settled result, so a reconnecting UI still sees it.
  await expect.poll(async () => (await fetch(`${hub.url}/api/vm-ops/${busyAccepted.requestId}`)).status).toBe(200)
  const recovered = await fetch(`${hub.url}/api/vm-ops/${busyAccepted.requestId}`).then(response => response.json()) as { hostId: string; result: { ok: boolean; detail?: string } }
  expect(recovered.hostId).toBe('cleanup-host')
  expect(recovered.result.detail).toContain('已保留来宾节点与账号')
  expect(recovered.result.detail).toContain('账号管理')
  expect(recovered.result.detail).toContain('局域网与主机')
  await expect.poll(() => events.some(event => event.type === 'vm.complete' && event.requestId === busyAccepted.requestId
    && !!event.result.detail?.includes('已保留来宾节点与账号'))).toBe(true)
  expect((await api<HostNode[]>('/api/hosts')).some(item => item.id === 'guest-busy')).toBe(true)
  expect(hub.store.state.accounts.some(account => account.id === busyAccount.id)).toBe(true)
  expect(hub.store.state.vmBindings?.['cleanup-host:amesh-busy']).toBe('guest-busy')
}, 25_000)

test('a failed guest-state save still reports the busy-retention and cleanup reasons', async () => {
  const { hub, api, pair } = await setup()
  const events = await subscribe(hub.url)
  const tokens: string[] = []
  const vms: VmInstance[] = []
  const provider: VmProvider = {
    engine: 'wsl2',
    inspect: async () => ({ engine: 'wsl2', supported: true, wslInstalled: true, templateDistros: ['Ubuntu'], baseImageCached: true, vms: vms.map(vm => ({ ...vm })) }),
    setup: async () => ({ ok: true }),
    create: async (options, context) => {
      tokens.push(context.pairToken)
      const vm: VmInstance = { name: options.name, label: options.name.slice(6), engine: 'wsl2', state: 'stopped', version: 2 }
      vms.push(vm)
      return { ok: true, env: undefined, vm }
    },
    start: async () => ({ ok: true }),
    stop: async () => ({ ok: true }),
    remove: async name => {
      const index = vms.findIndex(vm => vm.name === name)
      if (index >= 0) vms.splice(index, 1)
      return { ok: true, detail: '已删除' }
    },
  }
  const host = new NodeAgentClient({
    id: 'save-host', nodeKey: randomUUID(), pairToken: pair.pairToken, hubUrl: hub.url,
    enablePeerBeacon: false, rescanIntervalMs: 0, adapters: new Map([['codex', mockAdapter('save-host', [])]]), vmProvider: provider,
  }).start()
  cleanup.push(() => host.stop())
  await expect.poll(async () => (await api<HostNode[]>('/api/hosts')).find(item => item.id === 'save-host')?.status).toBe('online')

  const guestFor = (id: string, token: string) => new NodeAgentClient({
    id, name: id, nodeKey: randomUUID(), pairToken: token, hubUrl: hub.url,
    enablePeerBeacon: false, rescanIntervalMs: 0, adapters: new Map([['codex', mockAdapter(id, [])]]),
  }).start()

  // Busy branch: nothing is mutated, so a failing write must not erase the reason.
  await api('/api/hosts/save-host/vms', { name: 'busy2' })
  await expect.poll(() => tokens.length).toBe(1)
  const busyGuest = guestFor('guest-save-busy', tokens[0]!)
  cleanup.push(() => busyGuest.stop())
  await expect.poll(() => hub.store.state.accounts.some(account => account.hostId === 'guest-save-busy')).toBe(true)
  const busyAccount = hub.store.state.accounts.find(account => account.hostId === 'guest-save-busy')!
  hub.store.state.workers.push({
    id: 'save-busy-worker', accountId: busyAccount.id, hostId: 'guest-save-busy', provider: 'codex', sandboxMode: 'read-only',
    spec: 'busy', status: 'running', turns: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  })
  const failingSave = vi.spyOn(hub.store, 'save').mockRejectedValue(new Error('EIO: 磁盘写入失败'))
  const busyDelete = await fetch(`${hub.url}/api/hosts/save-host/vms/amesh-busy2?cleanup=1`, { method: 'DELETE' })
  expect(busyDelete.status).toBe(202)
  const busyAccepted = await busyDelete.json() as { requestId: string }
  await expect.poll(async () => (await fetch(`${hub.url}/api/vm-ops/${busyAccepted.requestId}`)).status).toBe(200)
  const busyRecovered = await fetch(`${hub.url}/api/vm-ops/${busyAccepted.requestId}`).then(response => response.json()) as { result: { detail?: string } }
  expect(busyRecovered.result.detail).toContain('已保留来宾节点与账号')
  await expect.poll(() => events.some(event => event.type === 'vm.complete' && event.requestId === busyAccepted.requestId
    && !!event.result.detail?.includes('已保留来宾节点与账号'))).toBe(true)
  expect(hub.store.state.accounts.some(account => account.id === busyAccount.id)).toBe(true)
  failingSave.mockRestore()

  // Cleanup branch: the write failure itself becomes an explicit result detail.
  await api('/api/hosts/save-host/vms', { name: 'idle2' })
  await expect.poll(() => tokens.length).toBe(2)
  const idleGuest = guestFor('guest-save-idle', tokens[1]!)
  cleanup.push(() => idleGuest.stop())
  await expect.poll(() => hub.store.state.accounts.some(account => account.hostId === 'guest-save-idle')).toBe(true)
  const failingCleanupSave = vi.spyOn(hub.store, 'save').mockRejectedValue(new Error('EIO: 磁盘写入失败'))
  const idleDelete = await fetch(`${hub.url}/api/hosts/save-host/vms/amesh-idle2?cleanup=1`, { method: 'DELETE' })
  expect(idleDelete.status).toBe(202)
  const idleAccepted = await idleDelete.json() as { requestId: string }
  await expect.poll(async () => (await fetch(`${hub.url}/api/vm-ops/${idleAccepted.requestId}`)).status).toBe(200)
  const idleRecovered = await fetch(`${hub.url}/api/vm-ops/${idleAccepted.requestId}`).then(response => response.json()) as { result: { detail?: string } }
  expect(idleRecovered.result.detail).toContain('来宾清理写盘失败，已保留原状态')
  expect(idleRecovered.result.detail).toContain('EIO')
  await expect.poll(() => events.some(event => event.type === 'vm.complete' && event.requestId === idleAccepted.requestId
    && !!event.result.detail?.includes('来宾清理写盘失败，已保留原状态'))).toBe(true)
  failingCleanupSave.mockRestore()
}, 30_000)

test('a long node delete detail never truncates the guest-retention reason', async () => {
  const { hub, api, pair } = await setup()
  const events = await subscribe(hub.url)
  const tokens: string[] = []
  const vms: VmInstance[] = []
  const provider: VmProvider = {
    engine: 'wsl2',
    inspect: async () => ({ engine: 'wsl2', supported: true, wslInstalled: true, templateDistros: ['Ubuntu'], baseImageCached: true, vms: vms.map(vm => ({ ...vm })) }),
    setup: async () => ({ ok: true }),
    create: async (options, context) => {
      tokens.push(context.pairToken)
      const vm: VmInstance = { name: options.name, label: options.name.slice(6), engine: 'wsl2', state: 'stopped', version: 2 }
      vms.push(vm)
      return { ok: true, vm }
    },
    start: async () => ({ ok: true }),
    stop: async () => ({ ok: true }),
    remove: async name => {
      const index = vms.findIndex(vm => vm.name === name)
      if (index >= 0) vms.splice(index, 1)
      // A near-limit node detail must not push the retention reason past the Hub cap.
      return { ok: true, detail: 'D'.repeat(2100) }
    },
  }
  const host = new NodeAgentClient({
    id: 'long-host', nodeKey: randomUUID(), pairToken: pair.pairToken, hubUrl: hub.url,
    enablePeerBeacon: false, rescanIntervalMs: 0, adapters: new Map([['codex', mockAdapter('long-host', [])]]), vmProvider: provider,
  }).start()
  cleanup.push(() => host.stop())
  await expect.poll(async () => (await api<HostNode[]>('/api/hosts')).find(item => item.id === 'long-host')?.status).toBe('online')

  await api('/api/hosts/long-host/vms', { name: 'long' })
  await expect.poll(() => tokens.length).toBe(1)
  const guest = new NodeAgentClient({
    id: 'amesh-long', name: 'amesh-long', nodeKey: randomUUID(), pairToken: tokens[0]!, hubUrl: hub.url,
    enablePeerBeacon: false, rescanIntervalMs: 0, adapters: new Map([['codex', mockAdapter('amesh-long', [])]]),
  }).start()
  cleanup.push(() => guest.stop())
  await expect.poll(() => hub.store.state.accounts.some(account => account.hostId === 'amesh-long')).toBe(true)
  const account = hub.store.state.accounts.find(item => item.hostId === 'amesh-long')!
  hub.store.state.workers.push({
    id: 'long-worker', accountId: account.id, hostId: 'amesh-long', provider: 'codex', sandboxMode: 'read-only',
    spec: 'busy', status: 'running', turns: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  })

  const deletion = await fetch(`${hub.url}/api/hosts/long-host/vms/amesh-long?cleanup=1`, { method: 'DELETE' })
  expect(deletion.status).toBe(202)
  const accepted = await deletion.json() as { requestId: string }
  await expect.poll(async () => (await fetch(`${hub.url}/api/vm-ops/${accepted.requestId}`)).status).toBe(200)
  const recovered = await fetch(`${hub.url}/api/vm-ops/${accepted.requestId}`).then(response => response.json()) as { result: { detail?: string } }
  expect(recovered.result.detail).toContain('已保留来宾节点与账号')
  expect(recovered.result.detail).toContain('局域网与主机')
  expect(recovered.result.detail!.length).toBeLessThanOrEqual(2000)
  // The same complete reason survives on the live frame for an already-connected UI.
  await expect.poll(() => events.some(event => event.type === 'vm.complete' && event.requestId === accepted.requestId
    && !!event.result.detail?.includes('已保留来宾节点与账号') && !!event.result.detail?.includes('局域网与主机'))).toBe(true)
}, 25_000)

test('a failed guest cleanup save rolls every in-memory change back to the disk snapshot', async () => {
  const { hub, api, pair, dataDir } = await setup()
  const events = await subscribe(hub.url)
  const tokens: string[] = []
  const vms: VmInstance[] = []
  const provider: VmProvider = {
    engine: 'wsl2',
    inspect: async () => ({ engine: 'wsl2', supported: true, wslInstalled: true, templateDistros: ['Ubuntu'], baseImageCached: true, vms: vms.map(vm => ({ ...vm })) }),
    setup: async () => ({ ok: true }),
    create: async (options, context) => {
      tokens.push(context.pairToken)
      const vm: VmInstance = { name: options.name, label: options.name.slice(6), engine: 'wsl2', state: 'stopped', version: 2 }
      vms.push(vm)
      return { ok: true, vm }
    },
    start: async () => ({ ok: true }),
    stop: async () => ({ ok: true }),
    remove: async name => {
      const index = vms.findIndex(vm => vm.name === name)
      if (index >= 0) vms.splice(index, 1)
      return { ok: true, detail: '已删除' }
    },
  }
  const host = new NodeAgentClient({
    id: 'rollback-host', nodeKey: randomUUID(), pairToken: pair.pairToken, hubUrl: hub.url,
    enablePeerBeacon: false, rescanIntervalMs: 0, adapters: new Map([['codex', mockAdapter('rollback-host', [])]]), vmProvider: provider,
  }).start()
  cleanup.push(() => host.stop())
  await expect.poll(async () => (await api<HostNode[]>('/api/hosts')).find(item => item.id === 'rollback-host')?.status).toBe('online')

  await api('/api/hosts/rollback-host/vms', { name: 'rollback' })
  await expect.poll(() => tokens.length).toBe(1)
  const guest = new NodeAgentClient({
    id: 'guest-rollback', name: 'guest-rollback', nodeKey: randomUUID(), pairToken: tokens[0]!, hubUrl: hub.url,
    enablePeerBeacon: false, rescanIntervalMs: 0, adapters: new Map([['codex', mockAdapter('guest-rollback', [])]]),
  }).start()
  cleanup.push(() => guest.stop())
  await expect.poll(() => hub.store.state.accounts.some(account => account.hostId === 'guest-rollback')).toBe(true)
  const account = hub.store.state.accounts.find(item => item.hostId === 'guest-rollback')!
  // Wait until the background write has persisted the guest and its account.
  await expect.poll(async () => {
    try {
      const disk = JSON.parse(await readFile(join(dataDir, 'hub.json'), 'utf8')) as { accounts: { id: string }[] }
      return disk.accounts.some(item => item.id === account.id)
    } catch {
      return false
    }
  }).toBe(true)
  const disk = JSON.parse(await readFile(join(dataDir, 'hub.json'), 'utf8')) as {
    accounts: { id: string }[]; hosts: { id: string }[]; vmBindings?: Record<string, string>
  }

  const accountsBefore = hub.store.state.accounts
  const hostsBefore = hub.store.state.hosts
  const nodeKeysBefore = hub.store.state.nodeKeys
  const failingSave = vi.spyOn(hub.store, 'save').mockRejectedValue(new Error('EIO: 磁盘写入失败'))
  const deletion = await fetch(`${hub.url}/api/hosts/rollback-host/vms/amesh-rollback?cleanup=1`, { method: 'DELETE' })
  expect(deletion.status).toBe(202)
  const accepted = await deletion.json() as { requestId: string }
  await expect.poll(async () => (await fetch(`${hub.url}/api/vm-ops/${accepted.requestId}`)).status).toBe(200)
  const recovered = await fetch(`${hub.url}/api/vm-ops/${accepted.requestId}`).then(response => response.json()) as { result: { detail?: string } }
  expect(recovered.result.detail).toContain('虚拟机磁盘已删除，但来宾清理写盘失败，已保留原状态')
  expect(recovered.result.detail).toContain('EIO')
  await expect.poll(() => events.some(event => event.type === 'vm.complete' && event.requestId === accepted.requestId
    && !!event.result.detail?.includes('来宾清理写盘失败，已保留原状态'))).toBe(true)

  // Every mutated field is rolled back, so memory still matches the last disk snapshot.
  expect(hub.store.state.accounts).toBe(accountsBefore)
  expect(hub.store.state.hosts).toBe(hostsBefore)
  expect(hub.store.state.nodeKeys).toBe(nodeKeysBefore)
  expect(hub.store.state.accounts.some(item => item.id === account.id)).toBe(true)
  expect(hub.store.state.hosts.some(item => item.id === 'guest-rollback')).toBe(true)
  expect(hub.store.state.vmBindings?.['rollback-host:amesh-rollback']).toBe('guest-rollback')
  expect(hub.store.state.accounts.map(item => item.id).sort()).toEqual(disk.accounts.map(item => item.id).sort())
  expect(hub.store.state.hosts.map(item => item.id).sort()).toEqual(disk.hosts.map(item => item.id).sort())
  expect(hub.store.state.vmBindings).toEqual(disk.vmBindings)
  expect(events.some(event => event.type === 'account.removed' && event.accountId === account.id)).toBe(false)
  failingSave.mockRestore()
}, 30_000)

test('concurrent guest removals are serialized so a failed write never forks memory from disk', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-mesh-removal-chain-'))
  cleanup.push(() => rm(dir, { recursive: true, force: true }))
  const store = await JsonStore.open(dir)
  const frames: HubToUi[] = []
  const broker = new NodeBroker(store, frame => frames.push(frame), 'local-key', () => 3890)
  const guest = (id: string): HostNode => ({ id, name: id, hostname: id, isLocal: false, ips: [], primaryIp: '', platform: 'linux', status: 'online', rttMs: null, lastSeenAt: new Date().toISOString(), detectedProviders: [] })
  store.state.hosts.push(guest('guest-chain-a'), guest('guest-chain-b'))
  store.state.vmBindings = { 'chain-host:amesh-a': 'guest-chain-a', 'chain-host:amesh-b': 'guest-chain-b' }
  await store.save()
  const diskBefore = JSON.parse(await readFile(join(dir, 'hub.json'), 'utf8')) as { vmBindings: Record<string, string> }
  expect(diskBefore.vmBindings).toEqual(store.state.vmBindings)

  const realSave = store.save.bind(store)
  let saveCalls = 0
  const failing = vi.spyOn(store, 'save').mockImplementation(() => {
    saveCalls++
    // The first (serialized) removal fails; the second must see the rollback.
    return saveCalls === 1 ? Promise.reject(new Error('EIO: first write failed')) : realSave()
  })
  const results = await Promise.all([
    broker.completeVmRemoval('chain-host', 'amesh-a', false),
    broker.completeVmRemoval('chain-host', 'amesh-b', false),
  ])
  expect(results[0]!.cleaned).toBe(false)
  expect(results[0]!.detail).toContain('来宾状态保存失败')
  // The second removal uses the cleanup=0 branch: on success it still reports
  // cleaned:false (guest kept), but crucially carries no write-failure detail.
  expect(results[1]!.detail).toBeUndefined()
  expect(saveCalls).toBe(2)

  const diskAfter = JSON.parse(await readFile(join(dir, 'hub.json'), 'utf8')) as { vmBindings: Record<string, string> }
  // A survived its failed write, B was removed by the later successful write;
  // memory and disk agree exactly, with no stale-array fork in either direction.
  expect(store.state.vmBindings).toEqual({ 'chain-host:amesh-a': 'guest-chain-a' })
  expect(diskAfter.vmBindings).toEqual(store.state.vmBindings)
  expect(store.state.vmBindings).toEqual(diskAfter.vmBindings)
  expect(store.state.hosts.map(host => host.id)).toEqual(['guest-chain-a', 'guest-chain-b'])
  failing.mockRestore()
})

test('a cleanup=0 write failure rolls vmBindings fully back in memory and on disk', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-mesh-removal-zero-'))
  cleanup.push(() => rm(dir, { recursive: true, force: true }))
  const store = await JsonStore.open(dir)
  const broker = new NodeBroker(store, frame => { void frame }, 'local-key', () => 3890)
  const bindings = { 'zero-host:amesh-zero': 'guest-zero', 'zero-host:amesh-other': 'guest-other' }
  store.state.vmBindings = { ...bindings }
  await store.save()
  const before = JSON.parse(await readFile(join(dir, 'hub.json'), 'utf8')) as { vmBindings: Record<string, string> }
  expect(before.vmBindings).toEqual(bindings)

  const failing = vi.spyOn(store, 'save').mockRejectedValueOnce(new Error('EIO: zero cleanup failed'))
  const result = await broker.completeVmRemoval('zero-host', 'amesh-zero', false)
  expect(result.cleaned).toBe(false)
  expect(result.detail).toContain('来宾状态保存失败')
  expect(result.detail).toContain('EIO')
  expect(store.state.vmBindings).toEqual(bindings)

  const after = JSON.parse(await readFile(join(dir, 'hub.json'), 'utf8')) as { vmBindings: Record<string, string> }
  expect(after.vmBindings).toEqual(bindings)
  expect(store.state.vmBindings).toEqual(after.vmBindings)
  failing.mockRestore()
})

test('a dropped connection aborts the running VM call and skips queued work', async () => {
  const { hub, api, pair } = await setup()
  let stopStarted = false
  let removed = false
  const vm: VmInstance = { name: 'amesh-linux-1', label: 'linux-1', engine: 'wsl2', state: 'running', version: 2 }
  const provider: VmProvider = {
    engine: 'wsl2',
    inspect: async () => ({ engine: 'wsl2', supported: true, wslInstalled: true, templateDistros: ['Ubuntu'], baseImageCached: true, vms: [{ ...vm }] }),
    setup: async () => ({ ok: true }),
    create: async () => ({ ok: true }),
    start: async () => ({ ok: true }),
    stop: async (_name, emit, signal) => {
      stopStarted = true
      emit('stop started')
      await new Promise<void>((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
      return { ok: true, detail: 'stopped' }
    },
    remove: async () => { removed = true; return { ok: true, detail: 'removed' } },
  }
  const node = new NodeAgentClient({
    id: 'drop-host', nodeKey: randomUUID(), pairToken: pair.pairToken, hubUrl: hub.url,
    enablePeerBeacon: false, rescanIntervalMs: 0, adapters: new Map([['codex', mockAdapter('drop-host', [])]]), vmProvider: provider,
  }).start()
  cleanup.push(() => node.stop())
  await expect.poll(async () => (await api<HostNode[]>('/api/hosts')).find(item => item.id === 'drop-host')?.status).toBe('online')

  const stopRequest = await api<{ requestId: string }>('/api/hosts/drop-host/vms/amesh-linux-1/stop', {})
  expect(stopRequest.requestId).toBeTruthy()
  await expect.poll(() => stopStarted).toBe(true)
  const queued = await fetch(`${hub.url}/api/hosts/drop-host/vms/amesh-linux-1?cleanup=1`, { method: 'DELETE' })
  expect(queued.status).toBe(202)
  await delay(50)
  await node.stop()
  await delay(150)
  expect(removed).toBe(false)
}, 20_000)
