import { useCallback, useEffect, useRef, useState } from 'react'
import { websocketUrl, type AgentAccount, type AuthResult, type HostNode, type HubToUi, type InstallResult, type LoginEvent, type PipelinePreset, type PipelineRun, type PipelineStep, type ProviderId, type Room, type RoomAttachment, type RoomMessage, type TurnEvent, type VmActionResult, type VmEnvStatus, type WorkerDispatch } from '@agent-mesh/shared'
import { ApiError, request } from './api'
import { idPath } from './model'
import { applyLiveVmEnv, applyMissingVmOps, applyRecoveredVmOps, applyVmEnvSnapshot, pendingVmOpTargets, pollVmOps, pruneTrackedVmOps, type TrackedVmOp, type VmOpLookupResponse, type VmOpTarget } from './vm-ops'

type RoomDetail = Room & { messages: RoomMessage[] }
export type LoginActivity = { accountId: string; events: LoginEvent[]; result?: AuthResult }
export type InstallActivity = { hostId: string; provider: ProviderId; logs: string[]; result?: InstallResult }
export type VmActivity = { hostId: string; logs: string[]; result?: VmActionResult }
export type Connection = 'connecting' | 'online' | 'offline'
type MeshState = {
  hosts: HostNode[]
  accounts: AgentAccount[]
  rooms: Room[]
  workers: WorkerDispatch[]
  presets: PipelinePreset[]
  pipelines: PipelineRun[]
  messages: Record<string, RoomMessage[]>
  auth: Record<string, LoginActivity>
  installs: Record<string, InstallActivity>
  vmEnv: Record<string, VmEnvStatus>
  /** Generation per host, bumped by live `vm.complete` env frames (not by HTTP recovery). */
  vmEnvVersion: Record<string, number>
  /** Per-host counters bumped by HTTP recovery so the page re-runs a live inspect. */
  vmEnvRefreshSeq: Record<string, number>
  vmOps: Record<string, VmActivity>
}
const empty: MeshState = { hosts: [], accounts: [], rooms: [], workers: [], presets: [], pipelines: [], messages: {}, auth: {}, installs: {}, vmEnv: {}, vmEnvVersion: {}, vmEnvRefreshSeq: {}, vmOps: {} }
const MAX_COMPLETED_VM_OPS = 30

/** Keeps every unfinished operation plus only the most recent completed ones. */
function pruneVmOps(vmOps: MeshState['vmOps']) {
  const completed = Object.keys(vmOps).filter(id => !!vmOps[id]?.result)
  if (completed.length <= MAX_COMPLETED_VM_OPS) return vmOps
  const recent = new Set(completed.slice(-MAX_COMPLETED_VM_OPS))
  return Object.fromEntries(Object.entries(vmOps).filter(([id, activity]) => !activity.result || recent.has(id))) as MeshState['vmOps']
}

export function upsert<T extends { id: string }>(items: T[], item: T) {
  const index = items.findIndex(value => value.id === item.id)
  return index === -1 ? [...items, item] : items.map((value, i) => i === index ? item : value)
}

function addEvent<T extends { content: string; events: TurnEvent[] }>(item: T, event: TurnEvent): T {
  const content = event.type === 'text' ? item.content + event.delta : event.type === 'reset' ? '' : item.content
  return { ...item, content, events: [...item.events, event] }
}

function mergeStep(steps: PipelineStep[], step: PipelineStep) {
  const previous = steps.find(item => item.id === step.id)
  if (previous && step.status === 'streaming' && (previous.status !== 'streaming' || previous.events.length > step.events.length)) return steps
  return upsert(steps, step)
}

function mergePipeline(pipelines: PipelineRun[], pipeline: PipelineRun) {
  const previous = pipelines.find(item => item.id === pipeline.id)
  if (!previous) return upsert(pipelines, pipeline)
  if (previous.updatedAt > pipeline.updatedAt) return pipelines
  return upsert(pipelines, { ...pipeline, steps: pipeline.steps.reduce(mergeStep, previous.steps) })
}

function applyFrame(state: MeshState, frame: HubToUi): MeshState {
  switch (frame.type) {
    case 'host.updated': return { ...state, hosts: upsert(state.hosts, frame.host) }
    case 'host.removed': {
      const vmEnv = Object.fromEntries(Object.entries(state.vmEnv).map(([hostId, env]) => [hostId, {
        ...env,
        vms: env.vms.map(vm => vm.pairedHostId === frame.hostId ? { ...vm, pairedHostId: undefined } : vm),
      }])) as MeshState['vmEnv']
      delete vmEnv[frame.hostId]
      const vmEnvRefreshSeq = { ...state.vmEnvRefreshSeq }
      delete vmEnvRefreshSeq[frame.hostId]
      const vmEnvVersion = { ...state.vmEnvVersion }
      delete vmEnvVersion[frame.hostId]
      return {
        ...state,
        hosts: state.hosts.filter(host => host.id !== frame.hostId),
        vmEnv,
        vmEnvVersion,
        vmEnvRefreshSeq,
        vmOps: Object.fromEntries(Object.entries(state.vmOps).filter(([, activity]) => activity.hostId !== frame.hostId)) as MeshState['vmOps'],
      }
    }
    case 'account.updated': return { ...state, accounts: upsert(state.accounts, frame.account) }
    case 'account.removed': return { ...state, accounts: state.accounts.filter(account => account.id !== frame.accountId) }
    case 'room.updated': return { ...state, rooms: upsert(state.rooms, frame.room) }
    case 'room.removed': {
      const messages = { ...state.messages }
      delete messages[frame.roomId]
      return { ...state, messages, rooms: state.rooms.filter(room => room.id !== frame.roomId) }
    }
    case 'room.message':
    case 'room.message_complete': {
      const key = frame.message.roomId
      return { ...state, messages: { ...state.messages, [key]: upsert(state.messages[key] ?? [], frame.message) } }
    }
    case 'room.message_delta': {
      const rows = state.messages[frame.roomId]
      if (!rows?.some(message => message.id === frame.messageId && message.status === 'streaming')) return state
      return { ...state, messages: { ...state.messages, [frame.roomId]: rows.map(message => message.id === frame.messageId ? addEvent(message, frame.event) : message) } }
    }
    case 'worker.updated': return { ...state, workers: upsert(state.workers, frame.worker) }
    case 'preset.updated': {
      const newer = state.presets.some(preset => preset.id === frame.preset.id && preset.updatedAt > frame.preset.updatedAt)
      return newer ? state : { ...state, presets: upsert(state.presets, frame.preset) }
    }
    case 'preset.removed': return { ...state, presets: state.presets.filter(preset => preset.id !== frame.presetId) }
    case 'pipeline.updated': return { ...state, pipelines: mergePipeline(state.pipelines, frame.pipeline) }
    case 'pipeline.removed': return { ...state, pipelines: state.pipelines.filter(pipeline => pipeline.id !== frame.pipelineId) }
    case 'pipeline.step':
    case 'pipeline.step_complete': return {
      ...state, pipelines: state.pipelines.map(pipeline => pipeline.id !== frame.step.pipelineId ? pipeline : {
        ...pipeline, steps: mergeStep(pipeline.steps, frame.step),
      }),
    }
    case 'pipeline.step_delta': return {
      ...state, pipelines: state.pipelines.map(pipeline => pipeline.id !== frame.pipelineId ? pipeline : {
        ...pipeline, steps: pipeline.steps.map(step => step.id === frame.stepId && step.status === 'streaming' && step.events.length === frame.eventIndex
          ? addEvent(step, frame.event) : step),
      }),
    }
    case 'worker.delta': return { ...state, workers: state.workers.map(worker => worker.id === frame.dispatchId ? {
      ...worker, turns: worker.turns.map(turn => turn.id === frame.turnId && turn.status === 'streaming' ? addEvent(turn, frame.event) : turn),
    } : worker) }
    case 'auth.login_event': {
      const activity = state.auth[frame.requestId] ?? { accountId: frame.accountId, events: [] }
      return { ...state, auth: { ...state.auth, [frame.requestId]: { ...activity, events: [...activity.events, frame.event].slice(-500) } } }
    }
    case 'auth.status': {
      const activity = state.auth[frame.requestId] ?? { accountId: frame.accountId, events: [] }
      const events = activity.events.flatMap((event): LoginEvent[] => {
        if (event.type === 'progress') return [event]
        if (event.type === 'callback_relay' && event.relayReady === false) return [{ ...event, url: '' }]
        return []
      })
      return {
        ...state, auth: { ...state.auth, [frame.requestId]: { ...activity, events, result: frame.result } },
        accounts: state.accounts.map(account => account.id === frame.accountId ? {
          ...account, authStatus: frame.result.status, authDetail: frame.result.detail,
          accountLabel: frame.result.accountLabel ?? (frame.result.status === 'logged_in' || frame.result.status === 'api_key_ready' ? account.accountLabel : undefined),
          availableModels: frame.result.availableModels?.length
            ? frame.result.availableModels
            : frame.result.status === 'not_logged_in' ? undefined : account.availableModels,
        } : account),
      }
    }
    case 'provider.install_event': {
      const activity = state.installs[frame.requestId] ?? { hostId: frame.hostId, provider: frame.provider, logs: [] }
      return { ...state, installs: { ...state.installs, [frame.requestId]: { ...activity, logs: [...activity.logs, frame.message].slice(-500) } } }
    }
    case 'provider.install_complete': {
      const activity = state.installs[frame.requestId] ?? { hostId: frame.hostId, provider: frame.provider, logs: [] }
      return { ...state, installs: { ...state.installs, [frame.requestId]: { ...activity, result: frame.result } } }
    }
    case 'vm.event': {
      const activity = state.vmOps[frame.requestId] ?? { hostId: frame.hostId, logs: [] }
      return { ...state, vmOps: { ...state.vmOps, [frame.requestId]: { ...activity, logs: [...activity.logs, frame.message].slice(-400) } } }
    }
    case 'vm.complete': {
      const activity = state.vmOps[frame.requestId] ?? { hostId: frame.hostId, logs: [] }
      const withResult: MeshState = {
        ...state,
        vmOps: pruneVmOps({ ...state.vmOps, [frame.requestId]: { ...activity, result: frame.result } }),
      }
      // Only a live frame advances the generation; a late HTTP inspect that
      // captured an older generation must not roll this env back.
      return frame.result.env ? applyLiveVmEnv(withResult, frame.hostId, frame.result.env) : withResult
    }
    default: return state
  }
}

// A HTTP snapshot may already include some deltas received during its request.
// Skip that overlap until a full WebSocket frame establishes a new base.
function replay(state: MeshState, frames: HubToUi[]) {
  const groups = new Map<string, { indices: number[]; incoming: string[]; existing: TurnEvent[] }>()
  const replaced = new Set<string>()
  for (const [index, frame] of frames.entries()) {
    if (frame.type === 'room.message' || frame.type === 'room.message_complete') replaced.add(`room:${frame.message.id}`)
    if (frame.type === 'worker.updated') replaced.add(`worker:${frame.worker.id}`)
    if (frame.type !== 'room.message_delta' && frame.type !== 'worker.delta') continue
    const isRoom = frame.type === 'room.message_delta'
    const parent = isRoom ? `room:${frame.messageId}` : `worker:${frame.dispatchId}`
    if (replaced.has(parent)) continue
    const key = isRoom ? parent : `${parent}:${frame.turnId}`
    let group = groups.get(key)
    if (!group) {
      const existing = isRoom
        ? state.messages[frame.roomId]?.find(message => message.id === frame.messageId)?.events
        : state.workers.find(worker => worker.id === frame.dispatchId)?.turns.find(turn => turn.id === frame.turnId)?.events
      group = { indices: [], incoming: [], existing: existing ?? [] }
      groups.set(key, group)
    }
    group.indices.push(index)
    group.incoming.push(JSON.stringify(frame.event))
  }
  const skip = new Set<number>()
  for (const group of groups.values()) {
    const tail = group.existing.slice(-group.incoming.length).map(event => JSON.stringify(event))
    let count = tail.length
    while (count && !tail.slice(-count).every((event, index) => event === group.incoming[index])) count--
    group.indices.slice(0, count).forEach(index => skip.add(index))
  }
  return frames.reduce((current, frame, index) => skip.has(index) ? current : applyFrame(current, frame), state)
}

function frameRoom(frame: HubToUi) {
  if (frame.type === 'room.message' || frame.type === 'room.message_complete') return frame.message.roomId
  if (frame.type === 'room.message_delta' || frame.type === 'room.removed') return frame.roomId
  if (frame.type === 'room.updated') return frame.room.id
}

export function useMesh(token: string, focusedRoom: string | undefined, notify: (message: string, kind?: 'error' | 'success') => void) {
  const [state, setState] = useState<MeshState>(empty)
  const [connection, setConnection] = useState<Connection>('connecting')
  const [loading, setLoading] = useState(true)
  const [needsToken, setNeedsToken] = useState(false)
  const focus = useRef(focusedRoom)
  const details = useRef(new Map<string, HubToUi[]>())
  const stateRef = useRef(state)
  /** Request ids registered from HTTP 202 before any `vm.event` has arrived. */
  const pendingVmOpsRef = useRef(new Map<string, TrackedVmOp>())
  useEffect(() => { focus.current = focusedRoom }, [focusedRoom])
  useEffect(() => { stateRef.current = state }, [state])

  const api = useCallback(async <T,>(path: string, options?: Parameters<typeof request>[2]) => {
    try { return await request<T>(token, path, options) }
    catch (error) {
      if (error instanceof ApiError && error.status === 401) setNeedsToken(true)
      throw error
    }
  }, [token])

  /**
   * Fetches settled results for tracked or unfinished VM operations. A 404
   * settles the stale activity so the pending button lock is released, while a
   * transient failure leaves the id tracked for the next poll.
   */
  const recoverVmOps = useCallback(async (ids?: VmOpTarget[]) => {
    pendingVmOpsRef.current = pruneTrackedVmOps(pendingVmOpsRef.current)
    const targets = ids ?? pendingVmOpTargets(stateRef.current.vmOps, pendingVmOpsRef.current)
    const outstanding = targets.filter(target => !stateRef.current.vmOps[target.requestId]?.result)
    if (!outstanding.length) return
    const { recovered, missing } = await pollVmOps(outstanding, id => api<VmOpLookupResponse>(`/api/vm-ops/${idPath(id)}`))
    for (const item of recovered) {
      pendingVmOpsRef.current.delete(item.requestId)
      setState(current => {
        if (current.vmOps[item.requestId]?.result) return current
        const next = applyRecoveredVmOps(current, [item], new Set(current.hosts.map(host => host.id)))
        return { ...next, vmOps: pruneVmOps(next.vmOps) }
      })
    }
    for (const item of missing) pendingVmOpsRef.current.delete(item.requestId)
    if (missing.length) {
      setState(current => {
        const next = applyMissingVmOps(current, missing, new Set(current.hosts.map(host => host.id)))
        return { ...next, vmOps: pruneVmOps(next.vmOps) }
      })
    }
  }, [api])

  const loadRoom = useCallback(async (id: string, signal: AbortSignal) => {
    const buffer: HubToUi[] = []
    details.current.set(id, buffer)
    try {
      const { messages, ...room } = await api<RoomDetail>(`/api/rooms/${idPath(id)}`, { signal })
      if (!signal.aborted) setState(current => replay({ ...current, rooms: upsert(current.rooms, room), messages: { ...current.messages, [id]: messages } }, buffer))
    } catch (error) {
      if (!signal.aborted) notify(error instanceof Error ? error.message : '读取房间失败。', 'error')
    } finally {
      if (details.current.get(id) === buffer) details.current.delete(id)
    }
  }, [api, notify])

  useEffect(() => {
    const lifecycle = new AbortController()
    let socket: WebSocket | undefined
    let retry: ReturnType<typeof setTimeout> | undefined
    let ping: ReturnType<typeof setInterval> | undefined
    let lastPong = 0
    let attempts = 0
    let diagnosed = false
    setNeedsToken(false)
    setConnection('connecting')

    const connect = () => {
      if (lifecycle.signal.aborted) return
      const url = websocketUrl(window.location.origin, '/ws/ui')
      if (token) url.searchParams.set('token', token)
      const opened = new WebSocket(url)
      socket = opened
      let syncing: HubToUi[] | undefined
      let ready = false
      let closed = false
      const lifetime = AbortSignal.any([lifecycle.signal, AbortSignal.timeout(20_000)])
      const handshake = setTimeout(() => { if (!ready) opened.close() }, 6000)
      const sync = async (frames: HubToUi[]) => {
        try {
          const signal = lifetime
          const currentRoom = focus.current
          const [hosts, accounts, rooms, workers, presets, pipelines, detail] = await Promise.all([
            api<HostNode[]>('/api/hosts', { signal }), api<AgentAccount[]>('/api/accounts', { signal }),
            api<Room[]>('/api/rooms', { signal }), api<WorkerDispatch[]>('/api/workers', { signal }),
            api<PipelinePreset[]>('/api/presets', { signal }), api<PipelineRun[]>('/api/pipelines', { signal }),
            currentRoom ? api<RoomDetail>(`/api/rooms/${idPath(currentRoom)}`, { signal }).catch(error => {
              if (error instanceof ApiError && error.status === 404) return undefined
              throw error
            }) : undefined,
          ])
          if (closed || lifecycle.signal.aborted) return
          const snapshotFrames = frames.slice()
          setState(current => replay({ ...current, hosts, accounts, rooms, workers, presets, pipelines,
            messages: detail ? { ...current.messages, [detail.id]: detail.messages } : current.messages,
          }, snapshotFrames))
          setNeedsToken(false)
        } catch (error) {
          if (closed || lifecycle.signal.aborted) return
          if (!diagnosed) notify(error instanceof Error ? error.message : '同步 Hub 数据失败。', 'error')
          diagnosed = true
          setState(current => frames.reduce(applyFrame, current))
          opened.close()
        } finally {
          if (syncing === frames) syncing = undefined
          if (!closed && !lifecycle.signal.aborted) setLoading(false)
        }
      }

      // A VM result produced while the socket was down is fetched by request id.
      opened.onmessage = event => {
        if (lifecycle.signal.aborted || closed) return
        let frame: HubToUi
        try { frame = JSON.parse(event.data) as HubToUi } catch { return }
        if (!frame || typeof frame.type !== 'string') return
        if (frame.type === 'ui.ready' && !ready) {
          ready = true
          clearTimeout(handshake)
          diagnosed = false
          attempts = 0
          lastPong = Date.now()
          setConnection('online')
          syncing = []
          void sync(syncing).then(() => recoverVmOps(), () => recoverVmOps())
          ping = setInterval(() => {
            if (Date.now() - lastPong > 36_000) opened.close()
            else if (opened.readyState === WebSocket.OPEN) opened.send(JSON.stringify({ type: 'ui.ping' }))
          }, 12_000)
        } else if (frame.type === 'ui.pong') lastPong = Date.now()
        else {
          if (frame.type === 'vm.complete') pendingVmOpsRef.current.delete(frame.requestId)
          if (frame.type === 'host.removed') {
            for (const [requestId, entry] of pendingVmOpsRef.current) if (entry.hostId === frame.hostId) pendingVmOpsRef.current.delete(requestId)
          }
          const roomId = frameRoom(frame)
          if (roomId) details.current.get(roomId)?.push(frame)
          if (syncing) syncing.push(frame)
          else setState(current => applyFrame(current, frame))
        }
      }
      opened.onclose = () => {
        closed = true
        clearTimeout(handshake)
        clearInterval(ping)
        if (lifecycle.signal.aborted) return
        setConnection('offline')
        setLoading(false)
        if (!ready && !diagnosed) {
          diagnosed = true
          void api<HostNode[]>('/api/hosts', { signal: lifecycle.signal }).catch(error => {
            if (!lifecycle.signal.aborted) notify(error instanceof Error ? error.message : '无法连接实时服务。', 'error')
          })
        }
        retry = setTimeout(connect, Math.min(800 * 2 ** attempts++, 12_000))
      }
      opened.onerror = () => opened.close()
    }
    connect()
    return () => {
      lifecycle.abort()
      clearTimeout(retry)
      clearInterval(ping)
      socket?.close()
    }
  }, [api, notify, token, recoverVmOps])

  // A one-off recovery can fail on a transient blip; retry every 4 s while a
  // tracked operation is still live. Idle state costs zero network requests.
  useEffect(() => {
    if (connection !== 'online') return
    const timer = setInterval(() => {
      pendingVmOpsRef.current = pruneTrackedVmOps(pendingVmOpsRef.current)
      if (pendingVmOpTargets(stateRef.current.vmOps, pendingVmOpsRef.current).length) void recoverVmOps()
    }, 4_000)
    return () => clearInterval(timer)
  }, [connection, recoverVmOps])

  /** Registers a request id from an HTTP 202 so a reconnect can still recover it. */
  const trackVmOp = useCallback((hostId: string, requestId: string) => {
    if (!hostId || !requestId || stateRef.current.vmOps[requestId]?.result) return
    pendingVmOpsRef.current.set(requestId, { hostId, trackedAt: Date.now() })
    pendingVmOpsRef.current = pruneTrackedVmOps(pendingVmOpsRef.current)
    setState(current => current.vmOps[requestId]?.result ? current : {
      ...current,
      vmOps: pruneVmOps({ ...current.vmOps, [requestId]: current.vmOps[requestId] ?? { hostId, logs: [] } }),
    })
    // The HTTP 202 may land after a reconnect already recovered settled results.
    void recoverVmOps([{ requestId, hostId }])
  }, [recoverVmOps])

  return {
    state, connection, loading, needsToken, api, loadRoom, trackVmOp,
    putAccount: (account: AgentAccount) => setState(current => ({ ...current, accounts: upsert(current.accounts, account) })),
    dropAccount: (id: string) => setState(current => ({ ...current, accounts: current.accounts.filter(account => account.id !== id) })),
    putRoom: (room: Room) => setState(current => current.rooms.some(item => item.id === room.id && item.updatedAt > room.updatedAt) ? current : { ...current, rooms: upsert(current.rooms, room) }),
    putAttachment: (roomId: string, attachment: RoomAttachment) => setState(current => ({ ...current,
      rooms: current.rooms.map(room => room.id === roomId ? { ...room, attachments: upsert(room.attachments, attachment) } : room),
    })),
    dropRoom: (id: string) => setState(current => applyFrame(current, { type: 'room.removed', roomId: id })),
    putMessage: (message: RoomMessage) => setState(current => applyFrame(current, { type: 'room.message', message })),
    putWorker: (worker: WorkerDispatch) => setState(current => {
      const previous = current.workers.find(item => item.id === worker.id)
      if (previous && previous.updatedAt >= worker.updatedAt && previous.turns.length === worker.turns.length && previous.turns.some((turn, index) => {
        const incoming = worker.turns[index]
        return incoming?.status === 'streaming' && (turn.status !== 'streaming' || turn.events.length > incoming.events.length)
      })) return current
      return previous && previous.updatedAt > worker.updatedAt ? current : { ...current, workers: upsert(current.workers, worker) }
    }),
    putHost: (host: HostNode) => setState(current => applyFrame(current, { type: 'host.updated', host })),
    dropHost: (id: string) => setState(current => applyFrame(current, { type: 'host.removed', hostId: id })),
    /** Reads the current live-env generation from the latest committed state. */
    vmEnvVersion: (hostId: string) => stateRef.current.vmEnvVersion[hostId] ?? 0,
    putVmEnv: (hostId: string, env: VmEnvStatus, expectedVersion?: number) =>
      setState(current => applyVmEnvSnapshot(current, hostId, env, expectedVersion)),
    putPreset: (preset: PipelinePreset) => setState(current => applyFrame(current, { type: 'preset.updated', preset })),
    dropPreset: (id: string) => setState(current => applyFrame(current, { type: 'preset.removed', presetId: id })),
    putPipeline: (pipeline: PipelineRun) => setState(current => applyFrame(current, { type: 'pipeline.updated', pipeline })),
    dropPipeline: (id: string) => setState(current => applyFrame(current, { type: 'pipeline.removed', pipelineId: id })),
  }
}

export type Mesh = ReturnType<typeof useMesh>
