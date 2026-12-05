import { randomUUID } from 'node:crypto'
import type { AgentAccount, HubToUi, WorkerDispatch, WorkerTurn } from '@agent-mesh/shared'
import type { NodeBroker } from './broker.js'
import { HttpError } from './errors.js'
import { JsonStore, now } from './store.js'

type Placement = Pick<AgentAccount, 'model' | 'cwd' | 'sandboxMode' | 'reasoningEffort'>

export class WorkerManager {
  private readonly active = new Map<string, { turnId: string; finished: Promise<void> }>()

  constructor(private readonly store: JsonStore, private readonly broker: Pick<NodeBroker, 'runTurn' | 'abort'>, private readonly push: (frame: HubToUi) => void) {}

  start(account: AgentAccount, spec: string, overrides: Partial<Placement>) {
    const effective = { ...account, ...overrides }
    effective.reasoningEffort ??= 'high'
    const date = now()
    const dispatch: WorkerDispatch = {
      id: randomUUID(), accountId: account.id, hostId: effective.hostId, provider: effective.provider,
      model: effective.model, reasoningEffort: effective.reasoningEffort, cwd: effective.cwd, sandboxMode: effective.sandboxMode,
      spec, status: 'queued', turns: [], createdAt: date, updatedAt: date,
    }
    this.store.state.workers.push(dispatch)
    this.updated(dispatch)
    this.run(dispatch, effective, spec)
    return dispatch
  }

  send(dispatch: WorkerDispatch, body: string) {
    if (this.active.has(dispatch.id)) throw new HttpError(409, 'Worker already has an active turn')
    const account = this.store.state.accounts.find(item => item.id === dispatch.accountId)
    if (!account || account.hostId !== dispatch.hostId || account.provider !== dispatch.provider) throw new HttpError(409, 'Worker account or placement is no longer available')
    this.run(dispatch, {
      ...account, model: dispatch.model,
      reasoningEffort: dispatch.reasoningEffort ?? account.reasoningEffort ?? 'high',
      cwd: dispatch.cwd, sandboxMode: dispatch.sandboxMode,
    }, body)
    return dispatch
  }

  abort(dispatch: WorkerDispatch) {
    const active = this.active.get(dispatch.id)
    if (active) this.broker.abort(active.turnId)
    return dispatch
  }

  async shutdown() {
    for (const run of this.active.values()) this.broker.abort(run.turnId)
    await Promise.all([...this.active.values()].map(run => run.finished))
  }

  private updated(dispatch: WorkerDispatch) {
    dispatch.updatedAt = now()
    this.store.backgroundSave()
    this.push({ type: 'worker.updated', worker: dispatch })
  }

  private run(dispatch: WorkerDispatch, account: AgentAccount, body: string) {
    const role = account.rolePrompt ? `Role: ${account.rolePrompt}\n\n` : ''
    const history = dispatch.turns.filter(turn => turn.status === 'completed')
      .map(turn => `Operator:\n${turn.prompt}\n\nWorker:\n${turn.content}`)
    const full = `${role}${[...history, `Operator:\n${body}`].join('\n\n')}`
    const turn: WorkerTurn = { id: randomUUID(), prompt: body, content: '', events: [], status: 'streaming', createdAt: now() }
    dispatch.turns.push(turn)
    dispatch.status = 'running'
    this.updated(dispatch)
    const began = Date.now()
    const finished = this.broker.runTurn({
      id: turn.id, account, prompt: dispatch.threadId ? `${role}${body}` : full, fallbackPrompt: full, threadId: dispatch.threadId,
    }, 10 * 60_000, event => {
      turn.events.push(event)
      if (event.type === 'text') turn.content += event.delta
      if (event.type === 'reset') turn.content = ''
      this.push({ type: 'worker.delta', dispatchId: dispatch.id, turnId: turn.id, event })
    }).then(result => {
      turn.status = result.status
      turn.error = result.error
      if (result.status === 'completed' || result.content) turn.content = result.content
      if (result.status === 'completed') dispatch.threadId = result.threadId
      // Drop a thread that failed so the next operator message starts from the
      // complete transcript rather than retrying the same broken session.
      if (result.status === 'error') delete dispatch.threadId
      dispatch.status = result.status === 'error' ? 'failed' : result.status
    }, error => {
      turn.status = 'error'
      turn.error = error instanceof Error ? error.message : String(error)
      dispatch.status = 'failed'
    }).finally(() => {
      turn.durationMs = Date.now() - began
      this.active.delete(dispatch.id)
      this.updated(dispatch)
    })
    this.active.set(dispatch.id, { turnId: turn.id, finished })
  }
}
