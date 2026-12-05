import { randomBytes, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pipelineRunning, type AgentAccount, type HostNode, type PipelinePreset, type PipelineRun, type Room, type RoomMessage, type WorkerDispatch } from '@agent-mesh/shared'

interface HubState {
  pairToken: string
  hosts: HostNode[]
  nodeKeys: { hostId: string; hash: string }[]
  accounts: AgentAccount[]
  autoProvisioned?: string[]
  /** `${parentHostId}:${vmName}` -> guest host id, learned from one-time join tokens. */
  vmBindings?: Record<string, string>
  rooms: Room[]
  messages: RoomMessage[]
  workers: WorkerDispatch[]
  presets: PipelinePreset[]
  pipelines: PipelineRun[]
}

export const now = () => new Date().toISOString()
export const newToken = () => randomBytes(24).toString('hex')

export class JsonStore {
  private pending = Promise.resolve()
  private saveTimer?: NodeJS.Timeout
  private constructor(private readonly path: string, readonly state: HubState) {}

  static async open(dir: string) {
    await mkdir(dir, { recursive: true })
    const path = join(dir, 'hub.json')
    let state: HubState
    try {
      state = JSON.parse(await readFile(path, 'utf8'))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      state = { pairToken: newToken(), hosts: [], nodeKeys: [], accounts: [], autoProvisioned: [], vmBindings: {}, rooms: [], messages: [], workers: [], presets: [], pipelines: [] }
    }
    state.autoProvisioned ??= []
    state.vmBindings ??= {}
    state.presets ??= []
    state.pipelines ??= []
    for (const host of state.hosts) { host.status = 'offline'; host.rttMs = null }
    for (const room of state.rooms) {
      if (room.status === 'running') room.status = 'paused'
      delete room.currentSpeakerAccountId
    }
    for (const message of state.messages) {
      if (message.status === 'streaming') { message.status = 'aborted'; message.error = 'Hub restarted' }
    }
    for (const worker of state.workers) {
      if (worker.status === 'queued' || worker.status === 'running') worker.status = 'aborted'
      for (const turn of worker.turns) {
        if (turn.status === 'streaming') { turn.status = 'aborted'; turn.error = 'Hub restarted' }
      }
    }
    for (const pipeline of state.pipelines) {
      if (!pipelineRunning(pipeline.status)) continue
      const date = now()
      pipeline.status = 'paused'
      pipeline.updatedAt = date
      delete pipeline.currentAccountId
      for (const step of pipeline.steps) {
        if (step.status !== 'streaming') continue
        step.status = 'aborted'
        step.error = 'Hub 已重启'
      }
      pipeline.steps.push({
        id: randomUUID(), pipelineId: pipeline.id, seq: (pipeline.steps.at(-1)?.seq ?? 0) + 1,
        stage: 'system', round: pipeline.reworkCount, accountName: '系统', content: 'Hub 已重启，编排已暂停。请选择重写方案或重新执行。',
        events: [], status: 'completed', createdAt: date,
      })
    }
    const store = new JsonStore(path, state)
    await store.save()
    return store
  }

  save() {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer)
      this.saveTimer = undefined
    }
    const snapshot = JSON.stringify(this.state)
    const write = this.pending.catch(() => {}).then(async () => {
      const temporary = `${this.path}.tmp`
      await writeFile(temporary, snapshot, { mode: 0o600 })
      for (let attempt = 0; ; attempt++) {
        try { await rename(temporary, this.path); break } catch (error) {
          if (attempt >= 3 || !['EPERM', 'EBUSY', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
          await delay(25 * (attempt + 1))
        }
      }
    })
    this.pending = write
    return write
  }

  backgroundSave() {
    if (this.saveTimer) return
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined
      void this.save().catch(error => console.error('AgentMesh state write failed:', error.message))
    }, 200)
  }
}
