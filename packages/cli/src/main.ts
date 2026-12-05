#!/usr/bin/env node
import { parseArgs } from 'node:util'
import { WebSocket } from 'ws'
import { websocketUrl, type AuthResult, type HostNode, type HubToUi, type Room, type WorkerDispatch } from '@agent-mesh/shared'

const usage = `amesh [--hub <url>] [--json] <command>

  status
  pair info
  host list | host ping <ip> | host scan | host rescan <host> | host install <host> <provider>
  account list | account check <id-or-name> | account login <id-or-name>
  account add <provider> --name <name> [--host <host>] [--model <model>]
      [--use-default] [--profile-dir <dir>] [--cwd <dir>] [--sandbox <mode>]
      [--api-base <url>] [--api-key-env <name>] [--custom-command <cmd>] [--custom-arg <arg> ...]
  worker-start --account <id-or-name> --spec <text> [--on <host>] [--model <model>]
      [--cwd <dir>] [--sandbox <mode>]
  worker-list | worker-read --dispatch <id> | worker-abort --dispatch <id>
  send --to <id> --body <text>
  room create --name <name> --members <a,b,...> [--mode <mode>] [--moderator <account>] [--max-turns <n>]
  room list | room start <id> --topic <text> | room interject <id> --body <text> [--interrupt]
  room pause <id> | room resume <id> | room abort <id> | room export <id>
  pipeline list | pipeline approve <id> | pipeline abort <id>
  pipeline start --title <title> --goal <goal> --planner <a> --executors <a,b>
      [--reviewer <c>] [--tier light|standard|max] [--approve-plan] [--cwd <dir>] [--sandbox <mode>]
      [--planner-model <model>] [--reviewer-model <model>]
`

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    hub: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
    account: { type: 'string' }, name: { type: 'string' }, host: { type: 'string' }, on: { type: 'string' },
    model: { type: 'string' }, 'use-default': { type: 'boolean' }, 'profile-dir': { type: 'string' },
    sandbox: { type: 'string' }, cwd: { type: 'string' }, spec: { type: 'string' }, dispatch: { type: 'string' },
    to: { type: 'string' }, body: { type: 'string' }, mode: { type: 'string' }, moderator: { type: 'string' },
    members: { type: 'string' }, 'max-turns': { type: 'string' }, topic: { type: 'string' }, interrupt: { type: 'boolean' },
    'api-base': { type: 'string' }, 'api-key-env': { type: 'string' }, 'custom-command': { type: 'string' },
    'custom-arg': { type: 'string', multiple: true },
    title: { type: 'string' }, goal: { type: 'string' }, planner: { type: 'string' }, executors: { type: 'string' },
    reviewer: { type: 'string' }, tier: { type: 'string' }, 'approve-plan': { type: 'boolean' },
    'planner-model': { type: 'string' }, 'reviewer-model': { type: 'string' },
  } })
  const [command, action, target] = positionals
  if (values.help || !command || command === 'help') { process.stdout.write(usage); return }
  const endpoint = new URL(values.hub ?? process.env.AGENT_MESH_HUB ?? 'http://127.0.0.1:3890')
  if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password) throw new Error('Hub URL must be an HTTP URL without embedded credentials')
  const token = process.env.AGENT_MESH_ADMIN_TOKEN
  const headers: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {}
  const request = async <T = unknown>(path: string, body?: object, markdown = false): Promise<T> => {
    const response = await fetch(new URL(path, endpoint), {
      method: body === undefined ? 'GET' : 'POST',
      headers: body === undefined ? headers : { ...headers, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(15_000), redirect: 'error',
    })
    const result = markdown && response.ok ? await response.text() : await response.json().catch(() => null)
    if (!response.ok) throw new Error(result?.error ?? `Hub returned HTTP ${response.status}`)
    return result as T
  }
  const required = (value: string | undefined, name: string) => {
    if (!value?.trim()) throw new Error(`Missing ${name}`)
    return value
  }
  const id = (value: string | undefined, name: string) => encodeURIComponent(required(value, name))
  const placement = { model: values.model, cwd: values.cwd, sandboxMode: values.sandbox }

  const auth = async (operation: 'login' | 'check-auth', account: string) => {
    const socket = new WebSocket(websocketUrl(endpoint.href, '/ws/ui'), { headers, handshakeTimeout: 5_000 })
    try {
      let pending: { accountId: string; requestId: string } | undefined
      const queued: HubToUi[] = []
      const events: unknown[] = []
      let finish: (result: AuthResult) => void
      let fail: (error: Error) => void
      const result = new Promise<AuthResult>((resolve, reject) => { finish = resolve; fail = reject })
      // Install the listener before dispatching so a fast node response can be correlated.
      void result.catch(() => {})
      const handle = (event: HubToUi) => {
        if (!pending || !('requestId' in event) || event.requestId !== pending.requestId) return
        if (event.type === 'auth.status') finish(event.result)
        if (event.type === 'auth.login_event') {
          if (event.event.type !== 'callback_relay') events.push(event.event)
          if (event.event.type === 'verification') {
            process.stderr.write([event.event.url, event.event.code].filter(Boolean).join(' ') + '\n')
          } else if (event.event.type === 'progress') process.stderr.write(`${event.event.message}\n`)
          else process.stderr.write('Open the account authorization dialog to continue browser authorization.\n')
        }
      }
      socket.on('message', raw => {
        const event = JSON.parse(raw.toString()) as HubToUi
        if (pending) handle(event)
        else if ('requestId' in event) queued.push(event)
      })
      socket.on('error', error => fail(error))
      socket.once('close', () => fail(new Error('Hub event stream closed')))
      await new Promise<void>((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); socket.once('close', reject) })
      pending = await request(`/api/accounts/${encodeURIComponent(account)}/${operation}`, {})
      for (const event of queued) handle(event)
      const timer = setTimeout(() => fail(new Error('Authentication response timed out')), operation === 'login' ? 15 * 60_000 + 5_000 : 20_000)
      try { return { ...pending, ...await result, events } } finally { clearTimeout(timer) }
    } finally { socket.terminate() }
  }

  let result: unknown
  switch (command) {
    case 'status': {
      const [health, hosts, rooms, workers] = await Promise.all([
        request('/api/health'), request<HostNode[]>('/api/hosts'), request<Room[]>('/api/rooms'), request<WorkerDispatch[]>('/api/workers'),
      ])
      result = { health, hostsOnline: hosts.filter(host => host.status === 'online').length, hosts: hosts.length, roomsRunning: rooms.filter(room => room.status === 'running').length, workersRunning: workers.filter(worker => worker.status === 'running').length }
      break
    }
    case 'pair':
      if (action !== 'info') throw new Error('Expected pair info')
      result = await request('/api/network/info')
      break
    case 'host':
      if (action === 'list') result = await request('/api/hosts')
      else if (action === 'ping') result = await request('/api/network/ping', { target: required(target, 'target') })
      else if (action === 'scan') result = await request('/api/network/scan', {})
      else if (action === 'rescan') result = await request(`/api/hosts/${id(target, 'host')}/rescan`, {})
      else if (action === 'install') result = await request(`/api/hosts/${id(target, 'host')}/install-provider`, { provider: required(positionals[3], 'provider') })
      else throw new Error('Expected host list, ping, scan, rescan, or install')
      break
    case 'account':
      if (action === 'list') result = await request('/api/accounts')
      else if (action === 'add') result = await request('/api/accounts', {
        provider: required(target, 'provider'), name: required(values.name, '--name'), host: values.host,
        ...placement, useDefaultHome: values['use-default'], profileDir: values['profile-dir'],
        apiConfig: values['api-base'] ? { baseUrl: values['api-base'], apiKeyEnv: values['api-key-env'] } : undefined,
        customCliConfig: values['custom-command'] ? { command: values['custom-command'], args: values['custom-arg'] } : undefined,
      })
      else if (action === 'login' || action === 'check') result = await auth(action === 'login' ? 'login' : 'check-auth', required(target, 'account'))
      else throw new Error('Expected account list, add, login, or check')
      break
    case 'worker-start':
      result = await request('/api/workers/start', { account: required(values.account, '--account'), host: values.on, spec: required(values.spec, '--spec'), ...placement })
      break
    case 'worker-list':
      result = await request('/api/workers')
      break
    case 'worker-read':
      result = await request(`/api/workers/${id(values.dispatch, '--dispatch')}`)
      break
    case 'worker-abort':
      result = await request(`/api/workers/${id(values.dispatch, '--dispatch')}/abort`, {})
      break
    case 'send':
      result = await request(`/api/workers/${id(values.to, '--to')}/send`, { body: required(values.body, '--body') })
      break
    case 'room':
      if (action === 'list') result = await request('/api/rooms')
      else if (action === 'create') {
        const maxTurns = values['max-turns'] === undefined ? undefined : Number(values['max-turns'])
        if (maxTurns !== undefined && (!Number.isInteger(maxTurns) || maxTurns < 1)) throw new Error('--max-turns must be a positive integer')
        result = await request('/api/rooms', { name: required(values.name, '--name'), members: required(values.members, '--members').split(',').map(member => member.trim()), mode: values.mode, moderator: values.moderator, maxTurns })
      } else {
        const prefix = `/api/rooms/${id(target, 'room ID')}`
        if (action === 'start') result = await request(`${prefix}/start`, { topic: required(values.topic, '--topic') })
        else if (action === 'interject') result = await request(`${prefix}/interject`, { content: required(values.body, '--body'), interrupt: values.interrupt ?? false })
        else if (action === 'pause' || action === 'resume' || action === 'abort') result = await request(`${prefix}/${action}`, {})
        else if (action === 'export') {
          const markdown = await request<string>(`${prefix}/export`, undefined, true)
          if (!values.json) { process.stdout.write(markdown); return }
          result = { markdown }
        } else throw new Error('Unknown room command')
      }
      break
    case 'pipeline':
      if (action === 'list') result = await request('/api/pipelines')
      else if (action === 'start') result = await request('/api/pipelines', {
        title: required(values.title, '--title'), goal: required(values.goal, '--goal'),
        plannerAccountId: required(values.planner, '--planner'),
        executorAccountIds: required(values.executors, '--executors').split(',').map(value => required(value.trim(), 'executor')),
        reviewerAccountId: values.reviewer, tier: values.tier, requirePlanApproval: values['approve-plan'],
        cwd: values.cwd, executorSandboxMode: values.sandbox,
        plannerModel: values['planner-model'], reviewerModel: values['reviewer-model'],
      })
      else if (action === 'approve' || action === 'abort') result = await request(`/api/pipelines/${id(target, 'pipeline ID')}/${action}`, {})
      else throw new Error('Expected pipeline list, start, approve, or abort')
      break
    default:
      throw new Error(`Unknown amesh command: ${command}`)
  }
  if (!values.json && Array.isArray(result)) {
    if (result.length === 0) process.stdout.write('No records\n')
    else if (command === 'pipeline') console.table(result.map(({ id, title, tier, status, reworkCount }) => ({ id, title, tier, status, reworkCount })))
    else console.table(result.map(({ id, name, provider, hostId, status, authStatus }) => ({ id, name, provider, hostId, status: status ?? authStatus })))
  } else if (!values.json && result && typeof result === 'object' && 'joinCommand' in result) {
    const info = result as { hubUrl: string; pairToken: string; joinCommand: string }
    process.stdout.write(`${info.hubUrl}\nPair token ${info.pairToken}\n${info.joinCommand}\n`)
  } else process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
}

void main().catch(error => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
})
