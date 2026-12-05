import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { AgentAccount, HubToUi, Room, TurnEvent, TurnRequest, TurnResult } from '@agent-mesh/shared'
import { DiscussionOrchestrator } from '@agent-mesh/hub-server'
import { JsonStore } from '../packages/hub-server/src/store.js'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close() })

async function setup(mode: Room['mode'], answer: (request: TurnRequest, index: number) => string | TurnResult | Promise<string | TurnResult>, overrides: Partial<Room> = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'agent-mesh-room-test-'))
  const store = await JsonStore.open(directory)
  const requests: TurnRequest[] = []
  const aborts: string[] = []
  const events: HubToUi[] = []
  const active = new Map<string, (result: TurnResult) => void>()
  const date = new Date().toISOString()
  const accounts: AgentAccount[] = ['alpha', 'beta', 'gamma'].map(name => ({
    id: name, hostId: `host-${name}`, name, provider: 'codex', sandboxMode: 'read-only', useDefaultHome: true, authStatus: 'unknown', createdAt: date,
  }))
  store.state.accounts.push(...accounts)
  store.state.hosts.push({ id: 'host-alpha', name: 'alpha host', hostname: 'alpha.local', ips: ['10.1.0.4'], primaryIp: '10.1.0.4', platform: 'win32', status: 'online', isLocal: false, rttMs: 1, lastSeenAt: date, detectedProviders: [] })
  const room: Room = {
    id: 'room', name: 'Planning', mode, memberAccountIds: accounts.map(account => account.id), memberOverrides: {}, maxTurns: 5, turnTimeoutSec: 5,
    status: 'idle', currentTurn: 0, attachments: [{ id: 'attach', name: 'notes', content: 'Attachment contents', createdAt: date }],
    threadMap: {}, lastSeenSeqMap: {}, createdAt: date, updatedAt: date, ...overrides,
  }
  store.state.rooms.push(room)
  const broker = {
    runTurn: (request: TurnRequest, timeoutMs: number, emit: (event: TurnEvent) => void) => {
      const index = requests.push(request) - 1
      expect(timeoutMs).toBe(room.turnTimeoutSec * 1000)
      return new Promise<TurnResult>((resolve, reject) => {
        active.set(request.id, resolve)
        void Promise.resolve(answer(request, index)).then(value => {
          if (!active.delete(request.id)) return
          if (typeof value !== 'string') { resolve(value); return }
          emit({ type: 'text', delta: value })
          resolve({ status: 'completed', content: value, threadId: request.threadId ?? `thread-${request.account.id}` })
        }, reject)
      })
    },
    abort: (id: string) => {
      aborts.push(id)
      active.get(id)?.({ content: '', status: 'aborted' })
      active.delete(id)
    },
  }
  const orchestrator = new DiscussionOrchestrator(store, broker, frame => events.push(structuredClone(frame)))
  cleanup.push(async () => { await orchestrator.shutdown(); await store.save(); await rm(directory, { recursive: true, force: true }) })
  return { orchestrator, room, requests, aborts, events, store }
}

test('round robin cycles, enforces maxTurns and uses an incremental prompt with a full fallback', async () => {
  const { orchestrator, room, requests } = await setup('round_robin', request => `Response from ${request.account.name}`, {
    maxTurns: 4, memberOverrides: { alpha: { rolePrompt: 'Lead editor', cwd: '/work', sandboxMode: 'workspace-write' } },
  })
  orchestrator.start(room, 'Initial subject')
  await expect.poll(() => room.status).toBe('idle')
  expect(requests.map(request => request.account.id)).toEqual(['alpha', 'beta', 'gamma', 'alpha'])
  expect(requests[0]?.account).toMatchObject({ cwd: '/work', sandboxMode: 'workspace-write', reasoningEffort: 'high' })
  expect(requests[0]?.prompt).toContain('Role: Lead editor')
  expect(requests[0]?.prompt).toContain('Workspace: /work')
  expect(requests[0]?.prompt).toContain('workspace-write')
  expect(requests[0]?.prompt).toContain('Attachment contents')
  expect(requests[1]?.prompt).toContain('[alpha | codex | alpha.local/10.1.0.4]')
  expect(requests[3]?.threadId).toBe('thread-alpha')
  expect(requests[3]?.prompt).toContain('Messages since your last turn')
  expect(requests[3]?.prompt).not.toContain('Initial subject')
  expect(requests[3]?.fallbackPrompt).toContain('Initial subject')
  expect(orchestrator.messages(room.id).at(-1)?.content).toContain('maximum number')
})

test('mention_first honors human and agent mentions and then resumes round robin', async () => {
  const { orchestrator, room, requests } = await setup('mention_first', (_request, index) => index === 0 ? 'Ask @alpha about the data.' : 'My review', { maxTurns: 3 })
  orchestrator.start(room, 'First ask @gamma')
  await expect.poll(() => room.status).toBe('idle')
  expect(requests.map(request => request.account.id)).toEqual(['gamma', 'alpha', 'beta'])
})

test('moderator opens, chooses a guest, and can close with consensus', async () => {
  const { orchestrator, room, requests } = await setup('moderator', (_request, index) => ['@gamma please review', 'Reviewed', 'Approved\n[CONSENSUS]'][index]!, { moderatorAccountId: 'beta' })
  orchestrator.start(room, 'Moderated topic')
  await expect.poll(() => room.status).toBe('idle')
  expect(requests.map(request => request.account.id)).toEqual(['beta', 'gamma', 'beta'])
  expect(orchestrator.messages(room.id).at(-1)?.content).toContain('ended by consensus')
})

test('drops a failed thread so the next turn starts from the full transcript', async () => {
  const answers: (string | TurnResult)[] = ['alpha one', 'beta one', { status: 'error', content: '', error: 'session lost' }, 'beta two', 'alpha two']
  const { orchestrator, room, requests } = await setup('round_robin', (_request, index) => answers[index]!, {
    memberAccountIds: ['alpha', 'beta'], maxTurns: 5,
  })
  orchestrator.start(room, 'Recovery topic')
  await expect.poll(() => room.status).toBe('idle')
  expect(requests.map(request => request.account.id)).toEqual(['alpha', 'beta', 'alpha', 'beta', 'alpha'])
  expect(requests[2]?.threadId).toBe('thread-alpha')
  expect(requests[4]?.threadId).toBeUndefined()
  expect(requests[4]?.prompt).toContain('Full discussion transcript')
})

test('majority consensus requires consecutive distinct members', async () => {
  const answers = ['[CONSENSUS]', 'Need more detail', '[CONSENSUS]', '[CONSENSUS]', 'unused']
  const { orchestrator, room, requests } = await setup('round_robin', (_request, index) => answers[index]!)
  orchestrator.start(room, 'Consensus topic')
  await expect.poll(() => room.status).toBe('idle')
  expect(requests).toHaveLength(4)
  expect(orchestrator.messages(room.id).at(-1)?.content).toContain('ended by consensus')
})

test('a trailing [CONSENSUS] inside prose does not end the discussion early', async () => {
  const answers = ['我倾向方案A [CONSENSUS]', '请继续讨论，不要发送 [CONSENSUS]', '同意方案A', '[CONSENSUS]', '[CONSENSUS]']
  const { orchestrator, room, requests } = await setup('round_robin', (_request, index) => answers[index] ?? '继续讨论')
  orchestrator.start(room, 'Consensus prose topic')
  await expect.poll(() => room.status).toBe('idle')
  expect(requests[2]?.account.id).toBe('gamma')
  expect(orchestrator.messages(room.id).at(-1)?.content).toContain('ended by consensus')
})

test('pauses without burning turns when all members are offline and resumes once online', async () => {
  let online = false
  const { orchestrator, room } = await setup('round_robin', request => online
    ? `${request.account.name} ok\n[CONSENSUS]`
    : { status: 'error', content: '', error: 'Node is offline' }, { maxTurns: 12 })
  orchestrator.start(room, 'Offline resilience topic')
  await expect.poll(() => room.status).toBe('paused')
  expect(room.currentTurn).toBe(0)
  expect(orchestrator.messages(room.id).at(-1)?.content).toContain('离线')
  online = true
  orchestrator.resume(room)
  await expect.poll(() => room.status).toBe('idle')
  expect(room.currentTurn).toBe(2)
  expect(orchestrator.messages(room.id).at(-1)?.content).toContain('ended by consensus')
})

test('snapshots accountLabel on room messages when an account slot later changes identity', async () => {
  const { orchestrator, room, store } = await setup('round_robin', request => `Reply by ${request.account.name}`, { maxTurns: 1 })
  store.state.accounts[0]!.accountLabel = 'alpha-old@example.com'
  orchestrator.start(room, 'Identity snapshot topic')
  await expect.poll(() => room.status).toBe('idle')
  store.state.accounts[0]!.accountLabel = 'alpha-new@example.com'
  const agentMsg = orchestrator.messages(room.id).find(m => m.senderType === 'agent')
  expect(agentMsg?.accountLabel).toBe('alpha-old@example.com')
})

test('interjection can interrupt the current speaker, then pause, resume and abort', async () => {
  const { orchestrator, room, requests, aborts, events } = await setup('mention_first', () => new Promise<string>(() => {}))
  orchestrator.start(room, 'Start')
  orchestrator.interject(room, 'Pause your thought, @gamma first', true, 'Operator')
  await expect.poll(() => requests.length).toBe(2)
  expect(requests[1]?.account.id).toBe('gamma')
  expect(requests[1]?.prompt).toContain('Pause your thought')
  orchestrator.pause(room)
  await expect.poll(() => orchestrator.busy(room.id)).toBe(false)
  expect(room.status).toBe('paused')
  orchestrator.interject(room, 'New input without interruption', false)
  expect(aborts).toHaveLength(2)
  orchestrator.resume(room)
  await expect.poll(() => requests.length).toBe(3)
  expect(requests[2]?.prompt).toContain('New input without interruption')
  orchestrator.abort(room)
  await expect.poll(() => orchestrator.busy(room.id)).toBe(false)
  expect(room.status).toBe('idle')
  expect(aborts).toHaveLength(3)
  expect(events.filter(event => event.type === 'room.message_complete').map(event => event.message.status)).toEqual(['aborted', 'aborted', 'aborted'])
})
