import { useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import {
  AlertTriangle,
  Brain,
  Code2,
  Coffee,
  FolderOpen,
  MessageCircle,
  PauseCircle,
  Play,
  PowerOff,
  Send,
  Sparkles,
  X,
} from 'lucide-react'
import type {
  AgentAccount,
  HostNode,
  PipelineRun,
  PipelineStep,
  ReasoningEffort,
  Room,
  RoomMessage,
  SandboxMode,
  TurnEvent,
  WorkerDispatch,
  WorkerTurn,
} from '@agent-mesh/shared'
import { authorized, pipelineRunning } from '@agent-mesh/shared'
import {
  accountIdentity,
  accountModel,
  accountProduct,
  authStatuses,
  hostLabel,
  hostOriginBadge,
  localHostsFirst,
  providers,
  reasoningEfforts,
  sandboxModes,
  workerStatuses,
} from './model'
import { Badge, EffortSelect, ModelSelect, ProviderMark, TurnContent, useAction, type Notify } from './ui'
import { CdsButton, StatusDot } from './design/widgets'
import { WorkspacePickerDialog } from './workspace-picker'
import type { Mesh } from './use-mesh'

type Mood = 'coding' | 'thinking' | 'talking' | 'idle' | 'error' | 'offline'
type FactoryFilter = 'all' | 'working' | 'local' | 'remote'
type FactoryView = 'scene' | 'cards'
type DrawerIntent = 'view' | 'dispatch'

interface Summary {
  kind: 'tool' | 'log' | 'text' | 'error'
  text: string
}

interface Station {
  account: AgentAccount
  host?: HostNode
  busy: boolean
  mood: Mood
  title: string
  action: string
  detail?: string
  since?: string
  worker?: WorkerDispatch
  workerTurn?: WorkerTurn
  pipeline?: PipelineRun
  pipelineStep?: PipelineStep
  room?: Room
  roomMessage?: RoomMessage
  recent?: { text: string; at: string; outcome: 'done' | 'failed' | 'aborted' }
  offlineReason?: string
}

interface DeriveContext {
  hosts: HostNode[]
  workers: WorkerDispatch[]
  pipelines: PipelineRun[]
  rooms: Room[]
  messages: RoomMessage[]
  workersByAccount?: ReadonlyMap<string, WorkerDispatch[]>
  pipelinesByAccount?: ReadonlyMap<string, PipelineRun[]>
  roomsByAccount?: ReadonlyMap<string, Room[]>
  messagesByAccount?: ReadonlyMap<string, RoomMessage[]>
  messagesByRoom?: ReadonlyMap<string, RoomMessage[]>
}

interface TickerItem {
  id: string
  accountId: string
  at: string
  since: string
  live: boolean
  kind: 'worker' | 'pipeline' | 'room'
  workerId?: string
  pipelineId?: string
  roomId?: string
  text: string
}

type TickerSeed =
  | { id: string; accountId: string; sortAt: string; since: string; live: boolean; kind: 'worker'; worker: WorkerDispatch }
  | { id: string; accountId: string; sortAt: string; since: string; live: boolean; kind: 'pipeline'; step: PipelineStep; pipeline: PipelineRun }
  | { id: string; accountId: string; sortAt: string; since: string; live: boolean; kind: 'room'; message: RoomMessage }

type ApiCall = <T>(path: string, init?: { method?: string; body?: unknown }) => Promise<T>

const timeOf = (value?: string) => {
  if (!value) return 0
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : 0
}

function pushTopK(top: TickerSeed[], seed: TickerSeed, limit: number) {
  const at = timeOf(seed.sortAt)
  let index = top.findIndex(item => timeOf(item.sortAt) < at)
  if (index < 0) index = top.length
  if (index >= limit) return
  top.splice(index, 0, seed)
  if (top.length > limit) top.pop()
}

const cwdValueKey = 'agentmesh.factory.cwdByHost'
const cwdHistoryByHostKey = 'agentmesh.factory.cwdHistoryByHost'

function readCwdMap(): Record<string, string> {
  try {
    const raw = localStorage.getItem(cwdValueKey)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const result: Record<string, string> = {}
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'string') result[key] = value
    }
    return result
  } catch {
    return {}
  }
}

function writeCwdMap(map: Record<string, string>) {
  try { localStorage.setItem(cwdValueKey, JSON.stringify(map)) } catch { /* Storage can be unavailable. */ }
}

function storedCwdForHost(hostId: string): string {
  return readCwdMap()[hostId] ?? ''
}

function readCwdHistoryMap(): Record<string, string[]> {
  try {
    const raw = localStorage.getItem(cwdHistoryByHostKey)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const result: Record<string, string[]> = {}
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!Array.isArray(value)) continue
      result[key] = value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    }
    return result
  } catch {
    return {}
  }
}

function readCwdHistoryForHost(hostId: string): string[] {
  return readCwdHistoryMap()[hostId] ?? []
}

function rememberCwdForHost(hostId: string, dir: string): string[] {
  const value = dir.trim()
  if (!value) return readCwdHistoryForHost(hostId)
  const current = readCwdMap()
  current[hostId] = value
  writeCwdMap(current)
  const history = readCwdHistoryMap()
  const nextHistory = [value, ...(history[hostId] ?? []).filter(item => item !== value)].slice(0, 8)
  history[hostId] = nextHistory
  try { localStorage.setItem(cwdHistoryByHostKey, JSON.stringify(history)) } catch { /* Storage can be unavailable. */ }
  return nextHistory
}

const formatDuration = (ms: number) => {
  const total = Math.max(0, Math.floor(ms / 1000))
  const minutes = Math.floor(total / 60).toString().padStart(2, '0')
  const seconds = (total % 60).toString().padStart(2, '0')
  return `${minutes}:${seconds}`
}

const clip = (text: string, limit = 36) => text.length > limit ? `${text.slice(0, limit)}…` : text

const moodLabel = (mood: Mood) => {
  switch (mood) {
    case 'coding': return '编码中'
    case 'thinking': return '思考中'
    case 'talking': return '发言中'
    case 'idle': return '待命'
    case 'error': return '异常'
    case 'offline': return '离线'
  }
}

const moodTone = (mood: Mood) => {
  switch (mood) {
    case 'coding': return 'green'
    case 'thinking': return 'amber'
    case 'talking': return 'blue'
    case 'error': return 'red'
    case 'idle': return 'neutral'
    case 'offline': return 'neutral'
  }
}

const stageLabel = (stage?: string) => {
  switch (stage) {
    case 'plan': return '军师规划'
    case 'plan_review': return '军师预审'
    case 'execute': return '力工编码'
    case 'review': return '独立验收'
    case 'summary': return '军师总结'
    default: return '编排执行'
  }
}

export const hostOnline = (host?: HostNode) => {
  if (!host) return false
  const meta = host as unknown as { online?: boolean; status?: string }
  if (meta.online === false) return false
  if (meta.status === 'offline' || meta.status === 'disconnected') return false
  return true
}

function summarize(events: TurnEvent[], content: string): Summary | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (!event) continue
    if (event.type === 'tool') return { kind: 'tool', text: [event.name, event.detail].filter(Boolean).join(' · ') }
    if (event.type === 'log') return { kind: 'log', text: event.message }
    if (event.type === 'error') return { kind: 'error', text: event.message }
    if (event.type === 'text') {
      let merged = ''
      for (let cursor = index; cursor >= 0; cursor -= 1) {
        const item = events[cursor]
        if (!item || item.type !== 'text') break
        merged = item.delta + merged
      }
      const source = merged.trim() || content.trim()
      const line = source.split(/\r?\n/).map(item => item.trim()).filter(Boolean).at(-1) ?? source
      return line ? { kind: 'text', text: line } : undefined
    }
  }
  const text = content.trim()
  return text ? { kind: 'text', text } : undefined
}

function stepAt(step: PipelineStep, pipeline: PipelineRun): string {
  const meta = step as unknown as { startedAt?: string; finishedAt?: string; createdAt?: string; updatedAt?: string }
  return meta.finishedAt ?? meta.startedAt ?? meta.createdAt ?? meta.updatedAt ?? pipeline.createdAt ?? pipeline.updatedAt
}

function stepFinishedAt(step: PipelineStep, pipeline: PipelineRun): string {
  const meta = step as unknown as { startedAt?: string; finishedAt?: string; createdAt?: string; updatedAt?: string }
  return meta.finishedAt ?? meta.updatedAt ?? meta.startedAt ?? meta.createdAt ?? pipeline.createdAt ?? ''
}

function activeWorkerTurn(worker: WorkerDispatch): WorkerTurn | undefined {
  const last = worker.turns.at(-1)
  if (worker.status !== 'running' && worker.status !== 'queued') return last
  for (let index = worker.turns.length - 1; index >= 0; index -= 1) {
    const turn = worker.turns[index]
    if (turn?.status === 'streaming') return turn
  }
  return last
}

function sectionTitle(host?: HostNode): string {
  if (!host) return '未知车间'
  const origin = host.isLocal ? '本机车间' : '远程车间'
  const ip = host.primaryIp || host.ips?.[0]
  const name = host.label || host.name || ip || (host.isLocal ? 'localhost' : '远程')
  return `${origin} · ${name}`
}

function recentFor(accountId: string, ctx: DeriveContext): Station['recent'] {
  let best: { at: string; outcome: 'done' | 'failed' | 'aborted'; fallback: string; summarize: () => Summary | undefined } | undefined
  const consider = (at: string, outcome: 'done' | 'failed' | 'aborted', fallback: string, summarize: () => Summary | undefined) => {
    if (!best || timeOf(at) > timeOf(best.at)) best = { at, outcome, fallback, summarize }
  }

  const workers = ctx.workersByAccount
    ? ctx.workersByAccount.get(accountId) ?? []
    : ctx.workers.filter(worker => worker.accountId === accountId)
  for (const worker of workers) {
    if (worker.accountId !== accountId) continue
    if (worker.status !== 'completed' && worker.status !== 'failed' && worker.status !== 'aborted') continue
    const outcome = worker.status === 'completed' ? 'done' : worker.status === 'failed' ? 'failed' : 'aborted'
    consider(
      workerFinishedAt(worker) ?? worker.updatedAt ?? worker.createdAt,
      outcome,
      worker.status === 'completed' ? '任务完成' : worker.status === 'failed' ? '任务失败' : '任务中止',
      () => {
        const turn = activeWorkerTurn(worker)
        return turn ? summarize(turn.events, turn.content) : undefined
      },
    )
  }

  const pipelines = ctx.pipelinesByAccount
    ? ctx.pipelinesByAccount.get(accountId) ?? []
    : ctx.pipelines
  for (const pipeline of pipelines) {
    for (const step of pipeline.steps) {
      if (step.accountId !== accountId) continue
      if (step.status !== 'completed' && step.status !== 'error' && step.status !== 'aborted') continue
      const outcome = step.status === 'completed' ? 'done' : step.status === 'error' ? 'failed' : 'aborted'
      consider(
        stepFinishedAt(step, pipeline),
        outcome,
        step.status === 'completed' ? '步骤完成' : step.status === 'error' ? '步骤失败' : '步骤中止',
        () => summarize(step.events, step.content),
      )
    }
  }

  const messages = ctx.messagesByAccount
    ? ctx.messagesByAccount.get(accountId) ?? []
    : ctx.messages.filter(message => message.accountId === accountId)
  for (const message of messages) {
    if (message.accountId !== accountId) continue
    if (message.status !== 'completed' && message.status !== 'error' && message.status !== 'aborted') continue
    const outcome = message.status === 'completed' ? 'done' : message.status === 'error' ? 'failed' : 'aborted'
    const updatedAt = (message as unknown as { updatedAt?: string }).updatedAt
    consider(
      updatedAt ?? message.createdAt,
      outcome,
      message.status === 'completed' ? '发言完成' : message.status === 'error' ? '发言失败' : '发言中止',
      () => summarize(message.events, message.content),
    )
  }

  if (!best) return undefined
  const summary = best.summarize()
  return { text: summary?.text || best.fallback, at: best.at, outcome: best.outcome }
}

type ActiveState = {
  accounts?: readonly AgentAccount[]
  workers?: readonly WorkerDispatch[]
  pipelines?: readonly PipelineRun[]
  rooms?: readonly Room[]
  messages?: Record<string, RoomMessage[]>
}

export function countActiveFactoryAccounts(state: ActiveState): number {
  const ids = new Set<string>()
  const known = state.accounts ? new Set(state.accounts.map(account => account.id)) : undefined
  const add = (id?: string) => {
    if (id && (!known || known.has(id))) ids.add(id)
  }
  for (const worker of state.workers ?? []) {
    if (worker.status === 'running' || worker.status === 'queued') add(worker.accountId)
  }
  const messages = state.messages ? Object.values(state.messages).flat() : []
  for (const pipeline of state.pipelines ?? []) {
    if (!pipelineRunning(pipeline.status)) continue
    add(pipeline.currentAccountId)
    for (const step of pipeline.steps) {
      if (step.status === 'streaming') add(step.accountId)
    }
  }
  const runningRoomIds = new Set<string>()
  for (const room of state.rooms ?? []) {
    if (room.status !== 'running') continue
    runningRoomIds.add(room.id)
    add(room.currentSpeakerAccountId)
  }
  for (const message of messages) {
    if (message.status === 'streaming' && runningRoomIds.has(message.roomId)) add(message.accountId)
  }
  return ids.size
}

function stationTaskCwd(station: Station, account: AgentAccount): string | undefined {
  const worker = station.worker as unknown as { cwd?: string } | undefined
  if (worker?.cwd) return worker.cwd
  if (station.pipeline) {
    const pipeline = station.pipeline as unknown as { hostCwds?: Record<string, string>; cwd?: string }
    return pipeline.hostCwds?.[account.hostId] || pipeline.cwd
  }
  if (station.room) {
    const room = station.room as unknown as { memberOverrides?: Record<string, { cwd?: string }> }
    return room.memberOverrides?.[account.id]?.cwd
  }
  return undefined
}

function deriveStation(account: AgentAccount, ctx: DeriveContext): Station {
  const host = ctx.hosts.find(item => item.id === account.hostId)

  const online = hostOnline(host)
  const offlineReason = !online ? '主机离线' : !authorized(account.authStatus) ? '待授权' : undefined
  const candidates = ctx.workersByAccount
    ? ctx.workersByAccount.get(account.id) ?? []
    : ctx.workers.filter(item => item.accountId === account.id)
  let worker: WorkerDispatch | undefined
  for (const item of candidates) {
    if (item.accountId !== account.id || item.status !== 'running') continue
    if (!worker || timeOf(item.updatedAt) > timeOf(worker.updatedAt)) worker = item
  }

  if (worker) {
    const turn = activeWorkerTurn(worker)
    const summary = turn ? summarize(turn.events, turn.content) : undefined
    const kind = summary?.kind
    const mood: Mood = turn?.status === 'error' || kind === 'error'
      ? 'error'
      : kind === 'tool'
        ? 'coding'
        : kind === 'log'
          ? 'thinking'
          : kind === 'text'
            ? 'coding'
            : 'thinking'
    const action = summary
      ? kind === 'tool'
        ? `执行 ${clip(summary.text, 30)}`
        : kind === 'log'
          ? `思考 · ${clip(summary.text, 30)}`
          : kind === 'text'
            ? `编码 · ${clip(summary.text, 34)}`
            : `异常 · ${clip(summary.text, 30)}`
      : worker.status === 'queued'
        ? '正在思考方案…'
        : '正在思考方案…'

    return {
      account,
      host,
      busy: true,
      mood,
      title: worker.status === 'queued' ? '派单排队中' : '单点派单执行中',
      action: clip(action, 36),
      detail: summary?.text,
      since: worker.createdAt,
      worker,
      workerTurn: turn,
      offlineReason,
    }
  }

  const pipelines = ctx.pipelinesByAccount
    ? ctx.pipelinesByAccount.get(account.id) ?? []
    : ctx.pipelines
  const pipeline = pipelines.find(item => pipelineRunning(item.status) && (
    item.currentAccountId === account.id ||
    item.steps.some(step => step.accountId === account.id && step.status === 'streaming')
  ))

  if (pipeline) {
    const step = [...pipeline.steps].reverse().find(item => item.accountId === account.id && item.status === 'streaming')
      ?? [...pipeline.steps].reverse().find(item => item.accountId === account.id && item.stage === pipeline.currentStage && item.status !== 'completed' && item.status !== 'error' && item.status !== 'aborted')
    const stage = step?.stage ?? pipeline.currentStage
    const summary = step ? summarize(step.events, step.content) : undefined
    const label = stageLabel(stage)
    const mood: Mood = summary?.kind === 'error' ? 'error' : stage === 'execute' ? 'coding' : 'thinking'
    const action = summary ? `${label} · ${clip(summary.text, 30)}` : '等待首条输出…'

    return {
      account,
      host,
      busy: true,
      mood,
      title: `自由编排 · ${label}`,
      action: clip(action, 36),
      detail: summary?.text,
      since: step ? ((step as unknown as { startedAt?: string; createdAt?: string }).startedAt ?? (step as unknown as { createdAt?: string }).createdAt ?? stepAt(step, pipeline)) : pipeline.updatedAt,
      pipeline,
      pipelineStep: step,
      offlineReason,
    }
  }

  const rooms = ctx.roomsByAccount
    ? ctx.roomsByAccount.get(account.id) ?? []
    : ctx.rooms
  const room = rooms.find(item => item.status === 'running' && (
    item.currentSpeakerAccountId === account.id ||
    (ctx.messagesByRoom ? ctx.messagesByRoom.get(item.id) ?? [] : ctx.messages.filter(message => message.roomId === item.id))
      .some(message => message.accountId === account.id && message.status === 'streaming')
  ))

  if (room) {
    const roomMessages = ctx.messagesByRoom
      ? ctx.messagesByRoom.get(room.id) ?? []
      : ctx.messages.filter(item => item.roomId === room.id)
    const streaming = [...roomMessages].reverse().find(item => item.accountId === account.id && item.status === 'streaming')
    const roomMessage = streaming
    const summary = roomMessage ? summarize(roomMessage.events, roomMessage.content) : undefined
    const action = summary ? `发言 · ${clip(summary.text, 30)}` : '等待首条输出…'

    return {
      account,
      host,
      busy: true,
      mood: 'talking',
      title: `讨论室 · ${room.name}`,
      action: clip(action, 36),
      detail: summary?.text,
      since: roomMessage?.createdAt ?? room.updatedAt,
      room,
      roomMessage,
      offlineReason,
    }
  }

  let queued: WorkerDispatch | undefined
  for (const item of candidates) {
    if (item.accountId !== account.id || item.status !== 'queued') continue
    if (!queued || timeOf(item.updatedAt) > timeOf(queued.updatedAt)) queued = item
  }
  if (queued) {
    const turn = activeWorkerTurn(queued)
    const summary = turn ? summarize(turn.events, turn.content) : undefined
    const kind = summary?.kind
    const mood: Mood = turn?.status === 'error' || kind === 'error'
      ? 'error'
      : kind === 'tool'
        ? 'coding'
        : kind === 'log'
          ? 'thinking'
          : kind === 'text'
            ? 'coding'
            : 'thinking'
    const action = summary
      ? kind === 'tool'
        ? `执行 ${clip(summary.text, 30)}`
        : kind === 'log'
          ? `思考 · ${clip(summary.text, 30)}`
          : kind === 'text'
            ? `编码 · ${clip(summary.text, 34)}`
            : `异常 · ${clip(summary.text, 30)}`
      : '正在思考方案…'

    return {
      account,
      host,
      busy: true,
      mood,
      title: '派单排队中',
      action: clip(action, 36),
      detail: summary?.text,
      since: queued.createdAt,
      worker: queued,
      workerTurn: turn,
      offlineReason,
    }
  }

  const recent = recentFor(account.id, ctx)
  if (offlineReason) {
    return {
      account,
      host,
      busy: false,
      mood: 'offline',
      title: offlineReason,
      action: offlineReason,
      detail: recent?.text,
      recent,
      offlineReason,
    }
  }
  const action = !recent
    ? '暂无运行中的任务'
    : recent.outcome === 'failed'
      ? `上次失败 · ${clip(recent.text, 28)}`
      : recent.outcome === 'aborted'
        ? `上次中止 · ${clip(recent.text, 28)}`
        : `上次完成 · ${clip(recent.text, 28)}`

  return {
    account,
    host,
    busy: false,
    mood: 'idle',
    title: '待命',
    action: clip(action, 36),
    detail: recent?.text,
    recent,
  }
}

function MoodIcon({ mood }: { mood: Mood }) {
  switch (mood) {
    case 'coding': return <Code2 size={12} />
    case 'thinking': return <Brain size={12} />
    case 'talking': return <MessageCircle size={12} />
    case 'error': return <AlertTriangle size={12} />
    case 'offline': return <PowerOff size={12} />
    default: return <Coffee size={12} />
  }
}

function PixelDeskScene({ mood, color }: { mood: Mood; color: string }) {
  const screen = mood === 'coding'
    ? '#0f2a2a'
    : mood === 'thinking'
      ? '#2a2114'
      : mood === 'talking'
        ? '#142433'
        : mood === 'error'
          ? '#2a1414'
          : mood === 'offline'
            ? '#0b0d10'
            : '#1a2028'

  const lamp = mood === 'coding'
    ? '#58d6a8'
    : mood === 'thinking'
      ? '#e0a35f'
      : mood === 'talking'
        ? '#69b7e8'
        : mood === 'error'
          ? '#e05c5c'
          : mood === 'offline'
            ? '#313a44'
            : '#8fa2b2'

  return (
    <svg
      viewBox="0 0 120 88"
      shapeRendering="crispEdges"
      className="factory-pixel"
      style={{ '--uniform': color } as CSSProperties}
      role="img"
      aria-label={`像素工位 · ${moodLabel(mood)}`}
    >
      <rect x="0" y="0" width="120" height="88" fill="#12161c" />
      <g stroke="#1d242d" strokeWidth="1">
        <path d="M0 20H120M0 40H120M0 60H120M0 80H120M20 0V88M40 0V88M60 0V88M80 0V88M100 0V88" />
      </g>
      <rect x="6" y="8" width="108" height="72" fill="#1b222a" stroke="#2c3540" />
      <rect x="6" y="8" width="108" height="4" fill="#26303a" />

      <rect x="16" y="44" width="88" height="20" fill="#4b3a2a" />
      <rect x="16" y="44" width="88" height="4" fill="#6d543c" />
      <rect x="20" y="62" width="80" height="3" fill="#2f241a" />

      <rect x="38" y="50" width="38" height="8" fill="#222a33" />
      <g fill="#4a5561">
        <rect x="40" y="52" width="3" height="2" />
        <rect x="45" y="52" width="3" height="2" />
        <rect x="50" y="52" width="3" height="2" />
        <rect x="55" y="52" width="3" height="2" />
        <rect x="60" y="52" width="3" height="2" />
        <rect x="65" y="52" width="3" height="2" />
        <rect x="70" y="52" width="3" height="2" />
        <rect x="40" y="56" width="3" height="2" />
        <rect x="45" y="56" width="3" height="2" />
        <rect x="50" y="56" width="3" height="2" />
        <rect x="55" y="56" width="3" height="2" />
        <rect x="60" y="56" width="3" height="2" />
        <rect x="65" y="56" width="3" height="2" />
        <rect x="70" y="56" width="3" height="2" />
      </g>

      <rect x="74" y="40" width="6" height="6" fill="#2a313a" />
      <rect x="58" y="18" width="38" height="26" fill="#0c1015" stroke="#39424d" />
      <rect x="60" y="20" width="34" height="22" fill={screen} />

      {mood === 'coding' && (
        <g className="factory-screen-code">
          {[0, 1, 2, 3].map(index => (
            <rect
              key={index}
              x={64}
              y={24 + index * 4}
              width={index === 3 ? 12 : 20 - index * 3}
              height="2"
              fill={index % 2 ? '#63d6b0' : '#e8a45c'}
              className="factory-code-line"
              style={{ animationDelay: `${index * 0.18}s` }}
            />
          ))}
          <rect x="64" y="40" width="26" height="1" fill="#2f4f4a" />
        </g>
      )}

      {mood === 'thinking' && (
        <g className="factory-screen-think">
          <circle cx="77" cy="31" r="5" fill="none" stroke="#e8a45c" strokeWidth="1.5" className="factory-ripple" />
          <circle cx="77" cy="31" r="2" fill="#e8a45c" />
        </g>
      )}

      {mood === 'talking' && (
        <g className="factory-screen-talk">
          {[0, 1, 2, 3, 4, 5].map(index => (
            <rect
              key={index}
              x={65 + index * 5}
              y={34 - (index % 3) * 3}
              width="2"
              height={6 + (index % 3) * 4}
              fill="#69b7e8"
              className="factory-wave"
              style={{ animationDelay: `${index * 0.1}s` }}
            />
          ))}
        </g>
      )}

      {mood === 'idle' && (
        <g opacity="0.6">
          <rect x="64" y="26" width="24" height="2" fill="#4a6572" />
          <rect x="64" y="31" width="16" height="2" fill="#3a505a" />
          <rect x="64" y="36" width="20" height="2" fill="#3a505a" />
        </g>
      )}

      {mood === 'error' && (
        <g>
          <rect x="64" y="24" width="26" height="16" fill="#3a1717" />
          <path d="M74 26L84 40H64L74 26Z" fill="#e05c5c" />
          <rect x="73" y="30" width="2" height="6" fill="#2a0c0c" />
          <rect x="73" y="37" width="2" height="2" fill="#2a0c0c" />
        </g>
      )}

      {mood === 'offline' && (
        <g>
          <rect x="60" y="20" width="34" height="22" fill="#0a0c10" />
          <path d="M62 22L92 40M92 22L62 40" stroke="#232a33" strokeWidth="1" />
        </g>
      )}

      <rect x="98" y="26" width="12" height="14" fill="#0c1015" stroke="#39424d" />
      <rect x="100" y="28" width="8" height="10" fill={mood === 'offline' ? '#101319' : '#1f2a33'} />

      <rect x="10" y="42" width="8" height="3" fill="#2a313a" />
      <rect x="13" y="34" width="2" height="8" fill="#2a313a" />
      <rect x="9" y="30" width="10" height="5" fill={lamp} />
      <circle cx="14" cy="33" r="5" fill={lamp} opacity="0.12" />

      <rect x="102" y="48" width="6" height="6" fill="#d8d2c8" />
      <rect x="108" y="50" width="2" height="3" fill="#d8d2c8" />
      <rect x="103" y="49" width="4" height="1" fill="#6b4e34" />

      {mood === 'idle' && (
        <g className="factory-steam" fill="#8fa2b2" opacity="0.7">
          <rect x="104" y="45" width="1" height="2" />
          <rect x="105" y="43" width="1" height="2" />
          <rect x="104" y="41" width="1" height="2" />
        </g>
      )}

      <g className="factory-avatar" data-mood={mood}>
        <rect x="48" y="68" width="24" height="14" rx="3" fill="var(--uniform)" />
        <rect x="52" y="70" width="16" height="4" fill="#ffffff" opacity="0.15" />
        <g className="factory-head">
          <circle cx="60" cy="64" r="6.5" fill="#e8c9a0" />
          <rect x="54" y="57" width="12" height="4" fill="#2d2320" />
          <rect x="55" y="63" width="2" height="2" fill="#2d2320" />
          <rect x="63" y="63" width="2" height="2" fill="#2d2320" />
        </g>
        <rect x="42" y="56" width="9" height="3" fill="#e8c9a0" className="factory-arm factory-arm-left" />
        <rect x="69" y="56" width="9" height="3" fill="#e8c9a0" className="factory-arm factory-arm-right" />
      </g>

      {mood === 'offline' && (
        <g className="factory-zzz" fill="#8b9bb0" fontFamily="monospace" fontSize="6">
          <text x="78" y="58">Z</text>
          <text x="84" y="52" fontSize="5">Z</text>
          <text x="89" y="47" fontSize="4">Z</text>
        </g>
      )}
    </svg>
  )
}

function workerFinishedAt(worker: WorkerDispatch): string | undefined {
  const meta = worker as unknown as { completedAt?: string; endedAt?: string; finishedAt?: string }
  return meta.completedAt ?? meta.endedAt ?? meta.finishedAt ?? worker.updatedAt
}

function LiveElapsed({ since }: { since?: string }) {
  const parsed = since ? Date.parse(since) : Number.NaN
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!Number.isFinite(parsed)) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [parsed])
  if (!Number.isFinite(parsed)) return null
  return <span className="factory-clock">{formatDuration(now - parsed)}</span>
}

function StaticElapsed({ since, until }: { since?: string; until?: string }) {
  const start = timeOf(since)
  const end = timeOf(until)
  if (!start || !end || end < start) return null
  return <span className="factory-clock">{formatDuration(end - start)}</span>
}

function StationBay({ station, selected, view, onSelect, onDispatch }: {
  station: Station
  selected: boolean
  view: FactoryView
  onSelect: (trigger?: HTMLElement | null) => void
  onDispatch: (trigger?: HTMLElement | null) => void
}) {
  const { account, host, mood } = station
  const effort = account.reasoningEffort ? reasoningEfforts[account.reasoningEffort] : ''
  const live = station.busy
  const primary = live ? '看实况' : '派活'
  const dispatchBlocked = !live && !!station.offlineReason

  return (
    <article
      className="factory-bay"
      data-selected={selected ? 'true' : undefined}
      data-mood={mood}
      onClick={event => {
        const detail = event.currentTarget.querySelector<HTMLButtonElement>('.factory-plate-actions button')
        onSelect(detail ?? event.currentTarget)
      }}
    >
      {view === 'scene' ? (
        <>
          <div className="factory-scene">
            <PixelDeskScene mood={mood} color={providers[account.provider].color} />
            <div className="factory-bubble" data-mood={mood}>
              <MoodIcon mood={mood} />
              <span>{station.action}</span>
              {live && <LiveElapsed since={station.since} />}
            </div>
          </div>
          <div className="factory-plate">
            <div className="factory-plate-top">
              <ProviderMark provider={account.provider} small />
              <strong title={accountIdentity(account, host)}>{accountIdentity(account, host)}</strong>
              <Badge tone={moodTone(mood)}>{moodLabel(mood)}</Badge>
            </div>
            <div className="factory-plate-meta">
              {hostOriginBadge(host)} · {accountProduct(account.provider)} · {accountModel(account.model)}
              {effort ? ` · ${effort}` : ''}
              {station.offlineReason ? ` · ${station.offlineReason}` : ''}
            </div>
            {account.cwd && <div className="factory-cwd" title={account.cwd}>{account.cwd}</div>}
            <div className="factory-plate-actions">
              <CdsButton size="xs" tone="secondary" onClick={event => { event.stopPropagation(); onSelect(event.currentTarget) }}>详情</CdsButton>
              <CdsButton
                size="xs"
                tone={live ? 'secondary' : 'primary'}
                disabled={dispatchBlocked}
                onClick={event => {
                  event.stopPropagation()
                  if (live) onSelect(event.currentTarget)
                  else onDispatch(event.currentTarget)
                }}
              >
                {primary}
              </CdsButton>
            </div>
          </div>
        </>
      ) : (
        <div className="factory-card">
          <div className="factory-card-head">
            <ProviderMark provider={account.provider} small />
            <strong>{accountIdentity(account, host)}</strong>
            <Badge tone={moodTone(mood)}>{moodLabel(mood)}</Badge>
          </div>
          <div className="factory-card-action-row">
            <p className="factory-card-action">{station.action}</p>
            {live && <LiveElapsed since={station.since} />}
          </div>
          <div className="factory-card-meta">
            {hostOriginBadge(host)} · {accountProduct(account.provider)} · {accountModel(account.model)}
            {effort ? ` · ${effort}` : ''}
            {station.offlineReason ? ` · ${station.offlineReason}` : ''}
          </div>
          {account.cwd && <div className="factory-cwd" title={account.cwd}>{account.cwd}</div>}
          <div className="factory-plate-actions">
            <CdsButton size="xs" tone="secondary" onClick={event => { event.stopPropagation(); onSelect(event.currentTarget) }}>详情</CdsButton>
            <CdsButton
              size="xs"
              tone={live ? 'secondary' : 'primary'}
              disabled={dispatchBlocked}
              onClick={event => {
                event.stopPropagation()
                if (live) onSelect(event.currentTarget)
                else onDispatch(event.currentTarget)
              }}
            >
              {primary}
            </CdsButton>
          </div>
        </div>
      )}
    </article>
  )
}

function StationDrawer({ mesh, notify, station, account, host, hosts, workers, close, openRoom, openPipelines, intent, initialWorkerId }: {
  mesh: Mesh
  notify: Notify
  station: Station
  account: AgentAccount
  host?: HostNode
  hosts: HostNode[]
  workers: WorkerDispatch[]
  close: () => void
  openRoom: (roomId: string) => void
  openPipelines: (pipelineId?: string) => void
  intent: DrawerIntent
  initialWorkerId?: string | null
}) {
  const dispatchAction = useAction(notify)
  const abortAction = useAction(notify)
  const sendAction = useAction(notify)
  const [model, setModel] = useState(account.model ?? '')
  const [effort, setEffort] = useState<ReasoningEffort | ''>(account.reasoningEffort ?? '')
  const [sandbox, setSandbox] = useState<SandboxMode>(account.sandboxMode ?? 'workspace-write')
  const [cwd, setCwd] = useState(account.cwd || storedCwdForHost(account.hostId))
  const [hostId, setHostId] = useState(account.hostId)
  const [spec, setSpec] = useState('')
  const [pickerOpen, setPickerOpen] = useState(false)
  const [followDrafts, setFollowDrafts] = useState<Record<string, string>>({})
  const [pinnedWorkerId, setPinnedWorkerId] = useState<string | null>(initialWorkerId ?? null)
  const [followedWorkerId, setFollowedWorkerId] = useState<string | null>(() => station.worker?.id ?? null)
  const [recentCwds, setRecentCwds] = useState<string[]>(() => readCwdHistoryForHost(account.hostId))
  const specRef = useRef<HTMLTextAreaElement>(null)
  const drawerRef = useRef<HTMLElement>(null)

  const api = mesh.api as unknown as ApiCall

  useEffect(() => {
    setPinnedWorkerId(initialWorkerId ?? null)
  }, [initialWorkerId])

  useEffect(() => {
    if (pinnedWorkerId !== null) return
    const next = station.worker?.id
    if (next) setFollowedWorkerId(next)
  }, [pinnedWorkerId, station.worker?.id])

  useEffect(() => {
    setRecentCwds(readCwdHistoryForHost(hostId))
  }, [hostId])

  useEffect(() => {
    if (intent === 'dispatch') specRef.current?.focus()
    else drawerRef.current?.focus()
  }, [intent, account.id])

  useEffect(() => {
    if (pickerOpen) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        close()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [pickerOpen, close])

  const keepFocus = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.key !== 'Tab' || pickerOpen) return
    const container = drawerRef.current
    if (!container) return
    const focusable = Array.from(container.querySelectorAll<HTMLElement>('button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'))
      .filter(element => element.offsetParent !== null || element === document.activeElement)
    if (focusable.length === 0) {
      event.preventDefault()
      container.focus()
      return
    }
    const first = focusable[0]
    const last = focusable[focusable.length - 1]
    if (!first || !last) return
    const active = document.activeElement
    if (!container.contains(active)) {
      event.preventDefault()
      const target = event.shiftKey ? last : first
      target.focus()
      return
    }
    if (event.shiftKey && (active === first || active === container)) {
      event.preventDefault()
      last.focus()
    } else if (!event.shiftKey && active === last) {
      event.preventDefault()
      first.focus()
    }
  }

  const recent = useMemo(() => workers
    .filter(worker => worker.accountId === account.id)
    .sort((a, b) => timeOf(b.updatedAt) - timeOf(a.updatedAt))
    .slice(0, 5), [workers, account.id])

  const livePipeline = station.pipeline
  const liveStep = station.pipelineStep
  const liveRoom = station.room
  const liveRoomMessage = station.roomMessage
  const followedWorker = followedWorkerId ? workers.find(worker => worker.id === followedWorkerId) : undefined
  const retainedWorker = !station.busy && followedWorker && (!station.recent || timeOf(workerFinishedAt(followedWorker)) >= timeOf(station.recent.at))
    ? followedWorker
    : undefined
  const currentWorker = pinnedWorkerId !== null
    ? workers.find(worker => worker.id === pinnedWorkerId)
    : (station.worker ?? (station.busy ? undefined : retainedWorker))
  const currentTurn = currentWorker ? activeWorkerTurn(currentWorker) : undefined
  const currentWorkerLive = !!currentWorker && (currentWorker.status === 'running' || currentWorker.status === 'queued')
  const retainedFinished = !pinnedWorkerId && !station.busy && !!currentWorker && !currentWorkerLive
  const followUp = currentWorker ? followDrafts[currentWorker.id] ?? '' : ''
  const currentWorkerCwd = currentWorker ? (currentWorker as unknown as { cwd?: string }).cwd : undefined
  const currentCwd = currentWorker ? currentWorkerCwd : stationTaskCwd(station, account)

  useEffect(() => {
    if (pickerOpen) return
    const container = drawerRef.current
    if (!container) return
    const pullFocus = () => {
      const active = document.activeElement
      if (active instanceof Node && container.contains(active)) return
      container.focus()
    }
    pullFocus()
    document.addEventListener('focusin', pullFocus)
    return () => document.removeEventListener('focusin', pullFocus)
  }, [pickerOpen])

  useEffect(() => {
    if (pickerOpen) return
    const container = drawerRef.current
    if (!container) return
    const active = document.activeElement
    if (active instanceof Node && container.contains(active)) return
    container.focus()
  }, [
    pickerOpen,
    currentWorker,
    currentTurn,
    livePipeline,
    liveStep,
    liveRoom,
    liveRoomMessage,
    recent,
  ])

  const dispatch = () => dispatchAction.run(async () => {
    const reason = station.offlineReason
    if (reason) throw new Error(`${reason}，无法派单。`)
    const draft = spec
    const specText = draft.trim()
    if (!specText) throw new Error('请填写任务说明。')
    const started = await api<WorkerDispatch>('/api/workers/start', {
      method: 'POST',
      body: {
        accountId: account.id,
        hostId,
        model: model.trim() || undefined,
        reasoningEffort: effort || undefined,
        sandboxMode: sandbox,
        cwd: cwd.trim() || undefined,
        spec: specText,
      },
    })
    mesh.putWorker(started)
    const nextHistory = rememberCwdForHost(hostId, cwd)
    setRecentCwds(nextHistory)
    setSpec(current => current === draft ? '' : current)
    const shouldPin = started.status === 'queued' || (station.busy && station.worker?.id !== started.id)
    setPinnedWorkerId(shouldPin ? started.id : null)
    setFollowedWorkerId(started.id)
    notify('已派单，工位已点亮。', 'success')
  })

  const abort = () => abortAction.run(async () => {
    if (!currentWorker) return
    const updated = await api<WorkerDispatch | void>(`/api/workers/${currentWorker.id}/abort`, { method: 'POST' })
    if (updated) mesh.putWorker(updated)
    notify('已请求中止任务。', 'success')
  })

  const send = () => sendAction.run(async () => {
    const target = currentWorker
    if (!target) throw new Error('没有可跟进的派单。')
    if (target.status !== 'running' && target.status !== 'queued') throw new Error('该工单已结束，无法跟进。')
    const workerId = target.id
    const draft = followDrafts[workerId] ?? ''
    const prompt = draft.trim()
    if (!prompt) throw new Error('请填写跟进指令。')
    const updated = await api<WorkerDispatch | void>(`/api/workers/${workerId}/send`, {
      method: 'POST',
      body: { prompt },
    })
    if (updated) mesh.putWorker(updated)
    setFollowDrafts(prev => {
      if ((prev[workerId] ?? '') !== draft) return prev
      const next = { ...prev }
      delete next[workerId]
      return next
    })
    notify('已发送跟进指令。', 'success')
  })

  const stepError = liveStep ? (liveStep as { error?: string }).error : undefined

  return (
    <>
      <div className="drawer-scrim" onClick={close} />
      <aside ref={drawerRef} className="member-drawer factory-drawer" role="dialog" aria-modal="true" tabIndex={-1} onKeyDown={keepFocus} aria-label={`${accountIdentity(account, host)} 的工位详情`}>
        <header className="factory-drawer-head">
          <ProviderMark provider={account.provider} />
          <div>
            <h2>{accountIdentity(account, host)}</h2>
            <div className="factory-drawer-meta">
              <span>{host ? hostLabel(host) : '未知主机'}</span>
              <span>{accountProduct(account.provider)} · {accountModel(account.model)}</span>
              {account.reasoningEffort && <span>{reasoningEfforts[account.reasoningEffort]}</span>}
              <Badge tone={moodTone(station.mood)}>{moodLabel(station.mood)}</Badge>
              <Badge tone={authStatuses[account.authStatus][1]}>{authStatuses[account.authStatus][0]}</Badge>
            </div>
          </div>
          <CdsButton size="icon" tone="ghost" onClick={close} aria-label="关闭">
            <X size={16} />
          </CdsButton>
        </header>

        <div className="drawer-body">
          <div className="factory-drawer-meta">
            <span>账号默认目录：{account.cwd || '未指定'}</span>
            <span>当前任务目录：{currentCwd || '未指定'}</span>
            <span>沙箱：{sandboxModes[account.sandboxMode]}</span>
          </div>

          {pinnedWorkerId !== null && !currentWorker ? (
            <section className="factory-live">
              <h3>派单实况</h3>
              <p className="factory-muted">选中的工单已不可用，请从最近工单中重新选择。</p>
              <CdsButton size="xs" tone="secondary" onClick={() => setPinnedWorkerId(null)}>返回实况</CdsButton>
            </section>
          ) : currentWorker ? (
            <section className="factory-live">
              <div className="factory-live-head">
                <h3>派单实况</h3>
                {currentWorkerLive ? (
                  <LiveElapsed since={currentWorker.createdAt} />
                ) : (
                  <StaticElapsed since={currentWorker.createdAt} until={workerFinishedAt(currentWorker)} />
                )}
                {pinnedWorkerId !== null && (
                  <CdsButton size="xs" tone="secondary" onClick={() => setPinnedWorkerId(null)}>返回实况</CdsButton>
                )}
                {retainedFinished && (
                  <CdsButton size="xs" tone="ghost" onClick={() => setFollowedWorkerId(null)}>收起到待命</CdsButton>
                )}
                <Badge tone={workerStatuses[currentWorker.status][1]}>{currentWorker.status === 'completed' && retainedFinished ? '刚结束' : workerStatuses[currentWorker.status][0]}</Badge>
              </div>
              <p className="factory-live-spec">{currentWorker.spec}</p>
              {currentTurn ? (
                <TurnContent
                  content={currentTurn.content}
                  status={currentTurn.status}
                  error={currentTurn.error}
                  events={currentTurn.events}
                  notify={notify}
                  defaultOpenLog
                  logTitle={`派单日志 · ${currentTurn.status === 'streaming' ? '实时' : '历史'}`}
                />
              ) : (
                <p className="factory-muted">等待首条输出…</p>
              )}
              <div className="factory-live-actions">
                {currentWorker.status === 'running' || currentWorker.status === 'queued' ? (
                  <CdsButton tone="danger" size="sm" onClick={abort} disabled={abortAction.busy} icon={<PauseCircle size={14} />}>
                    中止任务
                  </CdsButton>
                ) : null}
              </div>
              {currentWorker.status === 'running' || currentWorker.status === 'queued' ? (
                <div className="factory-follow">
                  <textarea
                    value={followUp}
                    onChange={event => {
                      const value = event.target.value
                      setFollowDrafts(prev => ({ ...prev, [currentWorker.id]: value }))
                    }}
                    placeholder="给这个派单发跟进指令…"
                    rows={2}
                    disabled={sendAction.busy}
                  />
                  <CdsButton
                    tone="primary"
                    size="sm"
                    onClick={send}
                    disabled={sendAction.busy || !followUp.trim()}
                    icon={<Send size={14} />}
                  >
                    发送
                  </CdsButton>
                </div>
              ) : null}
            </section>
          ) : livePipeline ? (
            <section className="factory-live">
              <div className="factory-live-head">
                <h3>自由编排 · {liveStep ? stageLabel(liveStep.stage) : '等待首条输出'}</h3>
                <LiveElapsed since={station.since} />
                <Badge tone="violet">编排中</Badge>
              </div>
              <p className="factory-live-spec">{livePipeline.title}</p>
              {liveStep ? (
                <TurnContent
                  content={liveStep.content}
                  status={liveStep.status}
                  error={stepError}
                  events={liveStep.events}
                  notify={notify}
                  defaultOpenLog
                />
              ) : (
                <p className="factory-muted">等待首条输出…</p>
              )}
              <CdsButton size="sm" tone="secondary" onClick={() => openPipelines(livePipeline.id)}>前往自由编排</CdsButton>
            </section>
          ) : liveRoom ? (
            <section className="factory-live">
              <div className="factory-live-head">
                <h3>讨论室 · {liveRoom.name}</h3>
                <LiveElapsed since={station.since} />
                <Badge tone="blue">发言中</Badge>
              </div>
              {liveRoomMessage ? (
                <TurnContent
                  content={liveRoomMessage.content}
                  status={liveRoomMessage.status}
                  error={liveRoomMessage.error}
                  events={liveRoomMessage.events}
                  notify={notify}
                  defaultOpenLog
                />
              ) : (
                <p className="factory-muted">等待首条输出…</p>
              )}
              <CdsButton size="sm" tone="secondary" onClick={() => openRoom(liveRoom.id)}>前往讨论室</CdsButton>
            </section>
          ) : (
            <section className="factory-live">
              <h3>当前状态</h3>
              <p className="factory-muted">
                {station.recent
                  ? station.recent.outcome === 'failed'
                    ? `最近一次任务失败：${station.recent.text}`
                    : station.recent.outcome === 'aborted'
                      ? `最近一次任务中止：${station.recent.text}`
                      : `最近完成：${station.recent.text}`
                  : '当前没有运行中的任务。'}
              </p>
            </section>
          )}

          <form
            className="factory-dispatch"
            onSubmit={event => {
              event.preventDefault()
              dispatch()
            }}
          >
            <h3>给这个工位派新活</h3>
            {station.offlineReason && <p className="factory-muted">{station.offlineReason}，无法派单。</p>}
            <div className="factory-form-row">
              <label>
                模型
                <ModelSelect
                  provider={account.provider}
                  models={account.availableModels}
                  value={model}
                  onChange={setModel}
                  defaultLabel="沿用账号默认"
                  compact
                />
              </label>
              <label>
                推理强度
                <EffortSelect
                  value={effort}
                  onChange={value => setEffort(value ?? '')}
                  compact
                  ariaLabel="推理强度"
                />
              </label>
            </div>
            <div className="factory-form-row">
              <label>
                沙箱模式
                <select value={sandbox} onChange={event => setSandbox(event.target.value as SandboxMode)}>
                  {Object.entries(sandboxModes).map(([value, label]) => (
                    <option key={value} value={value}>{label}</option>
                  ))}
                </select>
              </label>
              <div className="field">
                <label htmlFor={`factory-cwd-${account.id}`}>工作目录</label>
                <div className="factory-cwd-row">
                  <input id={`factory-cwd-${account.id}`} value={cwd} onChange={event => setCwd(event.target.value)} placeholder="工作目录" />
                  <CdsButton
                    size="xs"
                    tone="secondary"
                    icon={<FolderOpen size={12} />}
                    onClick={() => setPickerOpen(true)}
                  >
                    浏览
                  </CdsButton>
                </div>
              </div>
            </div>
            {recentCwds.length > 0 && (
              <div className="factory-chips">
                {recentCwds.map(item => (
                  <button type="button" key={item} className="factory-chip" onClick={() => setCwd(item)}>
                    {item}
                  </button>
                ))}
              </div>
            )}
            <label>
              任务说明
              <textarea
                ref={specRef}
                value={spec}
                onChange={event => setSpec(event.target.value)}
                rows={4}
                placeholder="描述这个工位要完成的任务…"
                disabled={dispatchAction.busy}
              />
            </label>
            <div className="factory-form-actions">
              <CdsButton
                tone="primary"
                type="submit"
                disabled={dispatchAction.busy || !spec.trim() || !!station.offlineReason}
                icon={<Play size={14} />}
              >
                开始派单
              </CdsButton>
              <CdsButton
                tone="ghost"
                size="sm"
                onClick={() => setPickerOpen(true)}
                icon={<FolderOpen size={14} />}
              >
                新建目录
              </CdsButton>
            </div>
          </form>

          <section className="factory-history">
            <h3>最近工单</h3>
            {recent.length === 0 ? (
              <p className="factory-muted">暂无工单记录。</p>
            ) : (
              <div className="factory-history-list">
                {recent.map(worker => (
                  <button
                    type="button"
                    key={worker.id}
                    className="factory-history-item"
                    data-active={pinnedWorkerId === worker.id || (!pinnedWorkerId && currentWorker?.id === worker.id) ? 'true' : undefined}
                    onClick={() => setPinnedWorkerId(worker.id)}
                  >
                    <span>{worker.spec.slice(0, 36)}</span>
                    <Badge tone={workerStatuses[worker.status][1]}>{workerStatuses[worker.status][0]}</Badge>
                  </button>
                ))}
              </div>
            )}
          </section>
        </div>
      </aside>

      {pickerOpen && (
        <WorkspacePickerDialog
          mesh={mesh}
          hosts={hosts}
          allowedHostIds={[account.hostId]}
          initialHostId={hostId}
          initialPath={cwd}
          close={() => setPickerOpen(false)}
          pick={(path, nextHostId) => {
            setCwd(path)
            setHostId(nextHostId)
            setPickerOpen(false)
          }}
          notify={notify}
        />
      )}
    </>
  )
}

export function Factory({ mesh, notify, openRoom, openPipelines, openWorkers, openAccounts }: {
  mesh: Mesh
  notify: Notify
  openRoom: (roomId: string) => void
  openPipelines: (pipelineId?: string) => void
  openWorkers: () => void
  openAccounts: (hostId?: string) => void
}) {
  const [filter, setFilter] = useState<FactoryFilter>('all')
  const [view, setView] = useState<FactoryView>('scene')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [drawerWorkerId, setDrawerWorkerId] = useState<string | null>(null)
  const [intent, setIntent] = useState<DrawerIntent>('view')
  const triggerRef = useRef<HTMLElement | null>(null)
  const fallbackFocusRef = useRef<HTMLButtonElement>(null)

  const accounts = mesh.state.accounts ?? []
  const hosts = mesh.state.hosts ?? []
  const workers = mesh.state.workers ?? []
  const pipelines = mesh.state.pipelines ?? []
  const rooms = mesh.state.rooms ?? []
  const messages = mesh.state.messages

  const orderedHosts = useMemo(() => localHostsFirst(hosts), [hosts])

  const flatMessages = useMemo(() => Object.values(messages ?? {}).flat(), [messages])

  const workersByAccount = useMemo(() => {
    const map = new Map<string, WorkerDispatch[]>()
    for (const worker of workers) {
      const list = map.get(worker.accountId)
      if (list) list.push(worker)
      else map.set(worker.accountId, [worker])
    }
    return map
  }, [workers])

  const messagesIndex = useMemo(() => {
    const messagesByAccount = new Map<string, RoomMessage[]>()
    const messagesByRoom = new Map<string, RoomMessage[]>()
    for (const message of flatMessages) {
      if (message.accountId) {
        const accountMessages = messagesByAccount.get(message.accountId)
        if (accountMessages) accountMessages.push(message)
        else messagesByAccount.set(message.accountId, [message])
      }
      const roomMessages = messagesByRoom.get(message.roomId)
      if (roomMessages) roomMessages.push(message)
      else messagesByRoom.set(message.roomId, [message])
    }
    return { messagesByAccount, messagesByRoom }
  }, [flatMessages])

  const pipelinesByAccount = useMemo(() => {
    const map = new Map<string, PipelineRun[]>()
    for (const pipeline of pipelines) {
      const ids = new Set<string>()
      if (pipeline.currentAccountId) ids.add(pipeline.currentAccountId)
      for (const step of pipeline.steps) if (step.accountId) ids.add(step.accountId)
      for (const id of ids) {
        const list = map.get(id)
        if (list) list.push(pipeline)
        else map.set(id, [pipeline])
      }
    }
    return map
  }, [pipelines])

  const roomsByAccount = useMemo(() => {
    const map = new Map<string, Room[]>()
    for (const room of rooms) {
      const ids = new Set<string>()
      if (room.currentSpeakerAccountId) ids.add(room.currentSpeakerAccountId)
      for (const message of messagesIndex.messagesByRoom.get(room.id) ?? []) {
        if (message.status === 'streaming' && message.accountId) ids.add(message.accountId)
      }
      for (const id of ids) {
        const list = map.get(id)
        if (list) list.push(room)
        else map.set(id, [room])
      }
    }
    return map
  }, [rooms, messagesIndex.messagesByRoom])

  const indexes = useMemo(() => ({
    workersByAccount,
    pipelinesByAccount,
    roomsByAccount,
    messagesByAccount: messagesIndex.messagesByAccount,
    messagesByRoom: messagesIndex.messagesByRoom,
  }), [workersByAccount, pipelinesByAccount, roomsByAccount, messagesIndex])

  const stations = useMemo(() => {
    const ctx: DeriveContext = { hosts, workers, pipelines, rooms, messages: flatMessages, ...indexes }
    return accounts.map(account => deriveStation(account, ctx))
  }, [accounts, hosts, indexes])

  const filteredStations = useMemo(() => stations.filter(station => {
    if (filter === 'working') return station.busy
    if (filter === 'local') return !!station.host?.isLocal
    if (filter === 'remote') return !!station.host && !station.host.isLocal
    return true
  }), [stations, filter])

  const groups = useMemo(() => {
    const map = new Map<string, { hostId: string; host?: HostNode; stations: Station[] }>()
    for (const station of filteredStations) {
      const key = station.account.hostId
      const group = map.get(key) ?? { hostId: key, host: station.host, stations: [] }
      group.stations.push(station)
      map.set(key, group)
    }
    return [...map.values()].sort((a, b) => Number(!!b.host?.isLocal) - Number(!!a.host?.isLocal))
  }, [filteredStations])

  const workingCount = stations.filter(station => station.busy).length
  const idleCount = stations.filter(station => !station.busy && !station.offlineReason).length
  const onlineHosts = hosts.filter(hostOnline).length

  const ticker = useMemo<TickerItem[]>(() => {
    const accountIds = new Set(accounts.map(account => account.id))
    const runningRoomIds = new Set(rooms.filter(room => room.status === 'running').map(room => room.id))
    const seeds: TickerSeed[] = []

    for (const worker of workers) {
      if (!accountIds.has(worker.accountId)) continue
      pushTopK(seeds, {
        id: `worker-${worker.id}`,
        accountId: worker.accountId,
        sortAt: worker.updatedAt || worker.createdAt,
        since: worker.createdAt,
        live: worker.status === 'running' || worker.status === 'queued',
        kind: 'worker',
        worker,
      }, 8)
    }

    for (const pipeline of pipelines) {
      for (const step of pipeline.steps) {
        if (!step.accountId || !accountIds.has(step.accountId)) continue
        const meta = step as unknown as { startedAt?: string; finishedAt?: string; createdAt?: string; updatedAt?: string }
        pushTopK(seeds, {
          id: `pipeline-${pipeline.id}-${step.id}`,
          accountId: step.accountId,
          sortAt: meta.updatedAt || meta.finishedAt || meta.startedAt || meta.createdAt || stepAt(step, pipeline),
          since: meta.startedAt || meta.createdAt || pipeline.updatedAt,
          live: pipelineRunning(pipeline.status) && step.status === 'streaming',
          kind: 'pipeline',
          step,
          pipeline,
        }, 8)
      }
    }

    for (const message of flatMessages) {
      if (!message.accountId || !accountIds.has(message.accountId)) continue
      const meta = message as unknown as { updatedAt?: string }
      pushTopK(seeds, {
        id: `room-${message.id}`,
        accountId: message.accountId,
        sortAt: meta.updatedAt || message.createdAt,
        since: message.createdAt,
        live: runningRoomIds.has(message.roomId) && message.status === 'streaming',
        kind: 'room',
        message,
      }, 8)
    }

    return seeds.map(seed => {
      if (seed.kind === 'worker') {
        const turn = activeWorkerTurn(seed.worker)
        const summary = turn ? summarize(turn.events, turn.content) : undefined
        return {
          id: seed.id,
          accountId: seed.accountId,
          at: seed.sortAt,
          since: seed.since,
          live: seed.live,
          kind: 'worker' as const,
          workerId: seed.worker.id,
          text: `${workerStatuses[seed.worker.status][0]} · ${summary?.text || seed.worker.spec.slice(0, 36) || '派单'}`,
        }
      }
      if (seed.kind === 'pipeline') {
        const summary = summarize(seed.step.events, seed.step.content)
        return {
          id: seed.id,
          accountId: seed.accountId,
          at: seed.sortAt,
          since: seed.since,
          live: seed.live,
          kind: 'pipeline' as const,
          pipelineId: seed.pipeline.id,
          text: `${stageLabel(seed.step.stage)} · ${summary?.text || '编排步骤'}`,
        }
      }
      const summary = summarize(seed.message.events, seed.message.content)
      return {
        id: seed.id,
        accountId: seed.accountId,
        at: seed.sortAt,
        since: seed.since,
        live: seed.live,
        kind: 'room' as const,
        roomId: seed.message.roomId,
        text: `讨论 · ${summary?.text || seed.message.content.slice(0, 36) || '发言'}`,
      }
    })
  }, [accounts, workers, pipelines, flatMessages, rooms])

  const selectedStation = selectedId ? stations.find(station => station.account.id === selectedId) : undefined

  const selectStation = (id: string, nextIntent: DrawerIntent = 'view', workerId: string | null = null, origin?: HTMLElement | null) => {
    triggerRef.current = origin ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null)
    setDrawerWorkerId(workerId)
    setSelectedId(id)
    setIntent(nextIntent)
  }

  const closeDrawer = () => {
    setSelectedId(null)
    setDrawerWorkerId(null)
    const trigger = triggerRef.current
    triggerRef.current = null
    window.requestAnimationFrame(() => {
      const fallback = fallbackFocusRef.current
      const target = trigger && trigger.isConnected && !(trigger instanceof HTMLButtonElement && trigger.disabled) ? trigger : fallback
      target?.focus()
      if (document.activeElement !== target) fallback?.focus()
    })
  }

  useEffect(() => {
    if (selectedId && !selectedStation) closeDrawer()
  }, [selectedId, selectedStation, closeDrawer])

  return (
    <div className="factory">
      <div className="factory-hud">
        <div className="factory-title">个人工厂</div>
        <div className="factory-pills">
          <span className="factory-pill"><b>{stations.length}</b> 全部工位</span>
          <span className="factory-pill" data-tone="green"><StatusDot kind="running" />工作中 <b>{workingCount}</b></span>
          <span className="factory-pill"><StatusDot kind="idle" />待命 <b>{idleCount}</b></span>
          <span className="factory-pill"><StatusDot kind="ready" />在线主机 <b>{onlineHosts}</b></span>
        </div>
        <div className="factory-toolbar">
          {([
            ['all', '全部'],
            ['working', '仅工作中'],
            ['local', '本机'],
            ['remote', '远程'],
          ] as const).map(([value, label]) => (
            <button
              key={value}
              ref={value === 'all' ? fallbackFocusRef : undefined}
              type="button"
              className="factory-filter"
              aria-pressed={filter === value}
              data-active={filter === value ? 'true' : undefined}
              onClick={() => setFilter(value)}
            >
              {label}
            </button>
          ))}
          <CdsButton size="xs" aria-pressed={view === 'scene'} tone={view === 'scene' ? 'primary' : 'secondary'} onClick={() => setView('scene')}>
            工坊俯视
          </CdsButton>
          <CdsButton size="xs" aria-pressed={view === 'cards'} tone={view === 'cards' ? 'primary' : 'secondary'} onClick={() => setView('cards')}>
            监控卡片
          </CdsButton>
          <CdsButton size="xs" tone="ghost" onClick={openWorkers}>工位管理</CdsButton>
          <CdsButton size="xs" tone="primary" onClick={() => openAccounts()}>添加工位</CdsButton>
        </div>
      </div>

      {ticker.length > 0 && (
        <div className="factory-ticker" aria-label="全厂实时动态">
          {ticker.map(item => (
            <button
              type="button"
              key={item.id}
              onClick={event => {
                if (item.kind === 'worker') selectStation(item.accountId, 'view', item.workerId ?? null, event.currentTarget)
                else if (item.kind === 'pipeline') openPipelines(item.pipelineId)
                else if (item.roomId) openRoom(item.roomId)
              }}
              title={item.text}
            >
              <span className="factory-ticker-kind">
                {item.kind === 'worker' ? '派单' : item.kind === 'pipeline' ? '编排' : '讨论'}
              </span>
              <span>{clip(item.text, 42)}</span>
              {item.live && <LiveElapsed since={item.since} />}
            </button>
          ))}
        </div>
      )}

      {groups.length === 0 ? (
        <div className="factory-empty">
          <Sparkles size={20} />
          <p>{stations.length === 0 ? '还没有可用的工位，先添加一个账号。' : '当前筛选下没有工位。'}</p>
          {stations.length === 0 && (
            <CdsButton tone="primary" size="sm" onClick={() => openAccounts()}>添加工位</CdsButton>
          )}
        </div>
      ) : groups.map(group => (
        <section className="factory-section" key={group.hostId}>
          <div className="factory-section-head">
            <span>{sectionTitle(group.host)}</span>
            <span>{group.stations.length} 个工位</span>
          </div>
          <div className="factory-bays">
            {group.stations.map(station => (
              <StationBay
                key={station.account.id}
                station={station}
                selected={selectedId === station.account.id}
                view={view}
                onSelect={trigger => selectStation(station.account.id, 'view', null, trigger)}
                onDispatch={trigger => selectStation(station.account.id, 'dispatch', null, trigger)}
              />
            ))}
          </div>
        </section>
      ))}

      {selectedStation && (
        <StationDrawer
          key={selectedStation.account.id}
          mesh={mesh}
          notify={notify}
          station={selectedStation}
          account={selectedStation.account}
          host={selectedStation.host}
          hosts={orderedHosts}
          workers={workers}
          close={closeDrawer}
          openRoom={openRoom}
          openPipelines={openPipelines}
          intent={intent}
          initialWorkerId={drawerWorkerId}
        />
      )}
    </div>
  )
}

