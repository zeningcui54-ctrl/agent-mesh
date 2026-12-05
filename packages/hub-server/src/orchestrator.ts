import { randomUUID } from 'node:crypto'
import type { AgentAccount, HubToUi, Room, RoomMessage, TurnEvent } from '@agent-mesh/shared'
import type { NodeBroker } from './broker.js'
import { HttpError } from './errors.js'
import { buildRoomPrompt } from './prompt-builder.js'
import { JsonStore, now } from './store.js'

const CONSENSUS = /(?:^|\r?\n)[ \t]*\[CONSENSUS\][ \t]*(?=\r?\n|$)/u
const STARTED = 'Discussion started'

interface Session {
  loop?: Promise<void>
  activeId?: string
  deleted?: boolean
}

function mention(text: string, accounts: AgentAccount[], previousId?: string) {
  const candidates = accounts.flatMap(account => [account.name, account.id].map(name => ({ account, name })))
    .sort((a, b) => b.name.length - a.name.length)
  for (const token of text.matchAll(/(?:^|[^\p{L}\p{N}_@])@(?=\S)/gu)) {
    const remaining = text.slice(token.index + token[0].length).toLowerCase()
    const candidate = candidates.find(({ account, name }) => account.id !== previousId && remaining.startsWith(name.toLowerCase()) && !/^[\p{L}\p{N}_.-]/u.test(remaining.slice(name.length)))
    if (candidate) return candidate.account
  }
}

function chooseSpeaker(room: Room, history: RoomMessage[], members: AgentAccount[]) {
  const lastAgent = history.findLast(message => message.senderType === 'agent')
  const latestHuman = history.findLast(message => message.senderType === 'human')
  const moderator = members.find(member => member.id === room.moderatorAccountId)
  const roundRobin = (pool: AgentAccount[], previous?: string) => pool[(pool.findIndex(member => member.id === previous) + 1) % pool.length]
  const humanMention = latestHuman && (!lastAgent || latestHuman.seq > lastAgent.seq) ? mention(latestHuman.content, members) : undefined
  if (room.mode === 'moderator' && moderator) {
    if (lastAgent?.accountId !== moderator.id || members.length === 1) return moderator
    const others = members.filter(member => member !== moderator)
    const lastGuest = history.findLast(message => message.senderType === 'agent' && message.accountId !== moderator.id)
    return (humanMention?.id === moderator.id ? undefined : humanMention)
      ?? mention(lastAgent.status === 'completed' ? lastAgent.content : '', others)
      ?? roundRobin(others, lastGuest?.accountId)
  }
  if (room.mode === 'mention_first') {
    return humanMention ?? (lastAgent?.status === 'completed' ? mention(lastAgent.content, members, lastAgent.accountId) : undefined)
      ?? roundRobin(members, lastAgent?.accountId)
  }
  return roundRobin(members, lastAgent?.accountId)
}

function reachedConsensus(room: Room, history: RoomMessage[]) {
  const votes = new Set<string>()
  for (let index = history.length - 1; index >= 0; index--) {
    const message = history[index]!
    if (message.senderType === 'human') break
    if (message.senderType !== 'agent') continue
    if (message.status !== 'completed' || !message.accountId || !CONSENSUS.test(message.content)) break
    if (message.accountId === room.moderatorAccountId) return true
    votes.add(message.accountId)
    if (votes.size > room.memberAccountIds.length / 2) return true
  }
  return false
}

export class DiscussionOrchestrator {
  private readonly sessions = new Map<string, Session>()

  constructor(private readonly store: JsonStore, private readonly broker: Pick<NodeBroker, 'runTurn' | 'abort'>, private readonly push: (frame: HubToUi) => void) {}

  messages(roomId: string) { return this.store.state.messages.filter(message => message.roomId === roomId) }

  notify(room: Room) { this.push({ type: 'room.updated', room }) }

  notifyRemoved(roomId: string) { this.push({ type: 'room.removed', roomId }) }

  start(room: Room, topic: string, senderName = 'Human') {
    if (room.status !== 'idle' || this.sessions.get(room.id)?.loop) throw new HttpError(409, 'Room is already running, paused, or stopping')
    room.currentTurn = 0
    this.message(room, 'system', STARTED, '')
    this.message(room, 'human', senderName, topic)
    room.status = 'running'
    this.updated(room)
    this.kick(room)
  }

  interject(room: Room, content: string, interrupt: boolean, senderName = 'Human') {
    const message = this.message(room, 'human', senderName, content)
    const active = this.sessions.get(room.id)?.activeId
    if (interrupt && active) this.broker.abort(active)
    this.updated(room)
    return message
  }

  pause(room: Room) {
    if (room.status !== 'running') throw new HttpError(409, 'Only a running room can be paused')
    room.status = 'paused'
    const active = this.sessions.get(room.id)?.activeId
    if (active) this.broker.abort(active)
    this.updated(room)
  }

  resume(room: Room) {
    if (room.status !== 'paused') throw new HttpError(409, 'Only a paused room can be resumed')
    room.status = 'running'
    this.updated(room)
    this.kick(room)
  }

  abort(room: Room) {
    if (room.status === 'idle') return
    room.status = 'idle'
    const active = this.sessions.get(room.id)?.activeId
    if (active) this.broker.abort(active)
    this.message(room, 'system', 'Hub', 'Discussion aborted by operator.')
    this.updated(room)
  }

  busy(roomId: string) { return Boolean(this.sessions.get(roomId)?.loop) }

  async stopForDelete(room: Room) {
    room.status = 'idle'
    delete room.currentSpeakerAccountId
    const session = this.sessions.get(room.id)
    if (!session) return
    session.deleted = true
    if (session.activeId) this.broker.abort(session.activeId)
    await session.loop
  }

  async shutdown() {
    for (const room of this.store.state.rooms) if (room.status === 'running') this.pause(room)
    await Promise.all([...this.sessions.values()].map(session => session.loop))
  }

  private message(room: Room, senderType: 'human' | 'agent' | 'system', senderName: string, content: string, details: Partial<RoomMessage> = {}) {
    const messages = this.messages(room.id)
    const message: RoomMessage = {
      id: randomUUID(), roomId: room.id, seq: (messages.at(-1)?.seq ?? 0) + 1,
      senderType, senderName, content, events: [], status: 'completed', createdAt: now(), ...details,
    }
    this.store.state.messages.push(message)
    this.push({ type: 'room.message', message })
    return message
  }

  private updated(room: Room) {
    room.updatedAt = now()
    this.store.backgroundSave()
    this.notify(room)
  }

  private kick(room: Room) {
    if (this.sessions.has(room.id)) return
    const session: Session = {}
    this.sessions.set(room.id, session)
    session.loop = this.run(room, session).catch(error => {
      if (session.deleted) return
      room.status = 'idle'
      delete room.currentSpeakerAccountId
      this.message(room, 'system', 'Hub', `Discussion stopped: ${error instanceof Error ? error.message : String(error)}`)
      this.updated(room)
    }).finally(() => this.sessions.delete(room.id))
  }

  private async run(room: Room, session: Session) {
    const offlineMembers = new Set<string>()
    while (room.status === 'running') {
      const messages = this.messages(room.id)
      const start = messages.findLastIndex(message => message.senderType === 'system' && message.senderName === STARTED)
      const history = messages.slice(start + 1)
      if (reachedConsensus(room, history)) { this.finish(room, '[CONSENSUS] Discussion ended by consensus.'); break }
      if (room.currentTurn >= room.maxTurns) { this.finish(room, 'Discussion reached the maximum number of turns.'); break }
      const members = room.memberAccountIds.flatMap(id => {
        const account = this.store.state.accounts.find(item => item.id === id)
        const overrides = room.memberOverrides[id]
        return account ? [{
          ...account,
          ...overrides,
          reasoningEffort: overrides?.reasoningEffort ?? account.reasoningEffort ?? ('high' as const),
        }] : []
      })
      const speaker = chooseSpeaker(room, history, members)
      if (!speaker) { this.finish(room, 'No room members are available.'); break }
      const outcome = await this.turn(room, session, speaker, members, messages)
      if (outcome.offline) offlineMembers.add(speaker.id)
      else offlineMembers.clear()
      if (members.every(member => offlineMembers.has(member.id))) {
        room.status = 'paused'
        this.message(room, 'system', 'Hub', '所有参与成员所在节点当前均离线，讨论已暂停。节点恢复在线后可继续讨论。')
        this.updated(room)
        break
      }
    }
  }

  private finish(room: Room, content: string) {
    room.status = 'idle'
    this.message(room, 'system', 'Hub', content)
    this.updated(room)
  }

  private async turn(room: Room, session: Session, account: AgentAccount, members: AgentAccount[], messages: RoomMessage[]): Promise<{ offline: boolean }> {
    const host = this.store.state.hosts.find(item => item.id === account.hostId)
    const threadId = room.threadMap[account.id]
    const prompts = buildRoomPrompt(room, account, members, messages, !!threadId)
    const message = this.message(room, 'agent', account.name, '', {
      status: 'streaming', accountId: account.id, accountLabel: account.accountLabel, hostId: account.hostId, hostName: host?.hostname,
      hostIp: host?.primaryIp, provider: account.provider, model: account.model,
    })
    room.currentTurn++
    room.currentSpeakerAccountId = account.id
    session.activeId = message.id
    this.updated(room)
    const started = Date.now()
    const emit = (event: TurnEvent) => {
      if (session.deleted) return
      message.events.push(event)
      if (event.type === 'text') message.content += event.delta
      if (event.type === 'reset') message.content = ''
      this.push({ type: 'room.message_delta', roomId: room.id, messageId: message.id, event })
    }
    const result = await this.broker.runTurn({ id: message.id, account, threadId, ...prompts }, room.turnTimeoutSec * 1000, emit)
    delete session.activeId
    delete room.currentSpeakerAccountId
    message.durationMs = Date.now() - started
    message.status = result.status
    message.error = result.error
    if (result.status === 'completed') {
      message.content = result.content
      if (result.threadId) room.threadMap[account.id] = result.threadId
      else delete room.threadMap[account.id]
      room.lastSeenSeqMap[account.id] = message.seq
    } else if (result.content) {
      message.content = result.content
    }
    // A failed resumed session cannot be trusted. The next turn retries from
    // the full transcript instead of failing forever on a stale thread ID.
    if (result.status === 'error') {
      delete room.threadMap[account.id]
      delete room.lastSeenSeqMap[account.id]
    }
    if (session.deleted) return { offline: false }
    this.push({ type: 'room.message_complete', message })
    if (result.status === 'error' && result.error === 'Node is offline') {
      room.currentTurn = Math.max(0, room.currentTurn - 1)
      this.updated(room)
      return { offline: true }
    }
    this.updated(room)
    return { offline: false }
  }
}
