import { randomUUID } from 'node:crypto'
import { authorized, pipelineRunning, type AgentAccount, type HubToUi, type PipelineRun, type PipelineStage, type PipelineStatus, type PipelineStep } from '@agent-mesh/shared'
import type { NodeBroker } from './broker.js'
import { HttpError } from './errors.js'
import { JsonStore, now } from './store.js'

type RoleStage = Exclude<PipelineStage, 'human' | 'system'>
type ReworkTarget = 'plan' | 'execute'
type Job = { pipeline: PipelineRun; cancelled: boolean; step?: PipelineStep; done: Promise<void> }

const commands: Record<RoleStage, string> = {
  plan: '你是军师。拆解目标和约束，制定可执行步骤与可验证的验收标准。仅输出方案。',
  plan_review: '你是方案预审官。独立找出方案的遗漏、风险、顺序问题与不可验证的验收标准，给出具体修订意见。仅审查方案。',
  execute: '你是力工。按当前方案执行，并交付实际改动、验证结果和剩余限制。返工时逐项处理审核缺陷。接力时先核实当前主机上可见的工作成果，再继续任务。',
  review: '你是独立审核官。根据目标与方案核查执行证据，列出具体缺陷与可复验的通过条件。最后一行仅输出 [PASS] 或 [REWORK]。',
  summary: '你是军师。根据执行与审核记录总结已交付内容、验证结果和未解决事项。仅输出交付总结。',
}
const stageTitles: Record<PipelineStage, string> = {
  plan: '军师方案', plan_review: '方案预审', execute: '力工执行', review: '审核验收', summary: '交付总结', human: '人类批注', system: '系统记录',
}
const stageStatus: Record<RoleStage, PipelineStatus> = {
  plan: 'planning', plan_review: 'planning', execute: 'executing', review: 'reviewing', summary: 'reviewing',
}

function resolveRoleModel(pipeline: PipelineRun, stage: RoleStage, account: AgentAccount) {
  if (stage === 'execute') return pipeline.executorModels?.[account.id] || account.model
  if (stage === 'review' || stage === 'plan_review') return pipeline.reviewerModel || account.model
  return pipeline.plannerModel || account.model
}

function resolveRoleEffort(pipeline: PipelineRun, stage: RoleStage, account: AgentAccount) {
  if (stage === 'execute') return pipeline.executorEfforts?.[account.id] ?? account.reasoningEffort ?? 'high'
  if (stage === 'review' || stage === 'plan_review') return pipeline.reviewerEffort ?? account.reasoningEffort ?? 'high'
  return pipeline.plannerEffort ?? account.reasoningEffort ?? 'high'
}

function roleThreadKey(stage: RoleStage, accountId: string) {
  const role = stage === 'execute' ? 'execute' : stage === 'review' || stage === 'plan_review' ? 'review' : 'plan'
  return `${role}:${accountId}`
}

function buildPrompt(pipeline: PipelineRun, stage: RoleStage, account: AgentAccount, instruction?: string, sinceSeq?: number) {
  const rolePrompt = stage === 'execute' ? pipeline.executorPrompt
    : stage === 'review' || stage === 'plan_review' ? pipeline.reviewerPrompt : pipeline.plannerPrompt
  const relevant = new Set<PipelineStep>()
  if (sinceSeq === undefined) {
    // The aligned goal is already sent as `# 任务`; keep the recent dialogue but never repeat it as history.
    const goal = pipeline.goal.trim()
    for (const step of pipeline.steps
      .filter(step => step.status !== 'streaming' && !(step.stage === 'human' && step.content.trim() === goal))
      .slice(-12)) relevant.add(step)
    for (const stage of ['plan', 'plan_review', 'execute', 'review'] as const) {
      const step = pipeline.steps.findLast(item => item.stage === stage && item.status === 'completed')
      if (step) relevant.add(step)
    }
  } else {
    for (const step of pipeline.steps) {
      if (step.seq > sinceSeq && step.status !== 'streaming') relevant.add(step)
    }
  }
  const history = [...relevant].sort((a, b) => a.seq - b.seq)
    .map(step => `[${stageTitles[step.stage]} · ${step.accountName} · ${step.status}]\n${step.content.slice(0, 10_000)}${step.error ? `\n${step.error}` : ''}`).join('\n\n')
  const attachments = sinceSeq === undefined
    ? pipeline.attachments.map(file => `### ${file.name}\n${file.content}`).join('\n\n').slice(0, 256_000)
    : ''
  return [
    commands[stage],
    stage === 'plan' && pipeline.tier === 'light' ? '给出简明方案。' : undefined,
    stage === 'review' && pipeline.tier === 'max' ? '逐项验证验收标准，缺少证据的项目需要返工。' : undefined,
    account.rolePrompt, rolePrompt,
    stage !== 'execute' || pipeline.executorSandboxMode === 'read-only' ? '当前回合只读。' : undefined,
    `# 任务\n${pipeline.title}\n${pipeline.goal}`,
    attachments && `# 附件\n${attachments}`,
    history && `# 编排记录\n${history}`,
    instruction && `# 当前阶段要求\n${instruction}`,
  ].filter(Boolean).join('\n\n')
}

export class PipelineOrchestrator {
  private readonly jobs = new Map<string, Job>()
  private closing = false

  constructor(private readonly store: JsonStore, private readonly broker: Pick<NodeBroker, 'runTurn' | 'abort'>, private readonly push: (frame: HubToUi) => void) {}

  busy(id: string) { return this.jobs.has(id) }

  private async reviewPlanIfMax(job: Job) {
    const { pipeline } = job
    if (pipeline.tier !== 'max' || !pipeline.reviewerAccountId) return true
    const review = await this.turn(job, 'plan_review', pipeline.reviewerAccountId)
    if (!this.check(job, review)) return false
    const revised = await this.turn(job, 'plan', pipeline.plannerAccountId, '按方案预审意见修订并输出最终执行方案。')
    if (!this.check(job, revised)) return false
    return true
  }

  start(pipeline: PipelineRun) {
    this.launch(pipeline, 'plan', async job => {
      const plan = await this.turn(job, 'plan', pipeline.plannerAccountId)
      if (!this.check(job, plan)) return
      if (!(await this.reviewPlanIfMax(job))) return
      await this.afterPlan(job)
    })
  }

  approve(pipeline: PipelineRun, note?: string) {
    if (pipeline.status !== 'awaiting_approval') throw new HttpError(409, 'Pipeline is not awaiting plan approval')
    this.launch(pipeline, 'execute', async job => {
      this.note(pipeline, 'human', note ? `批准方案\n\n${note}` : '批准方案，交给力工执行。')
      await this.execute(job)
    })
  }

  chat(pipeline: PipelineRun, content: string) {
    if (this.busy(pipeline.id)) throw new HttpError(409, 'Pipeline is currently running a turn')
    this.note(pipeline, 'human', content)
    if (!pipeline.goal.trim()) {
      pipeline.goal = content.trim()
      if (pipeline.title.startsWith('编排工作台')) {
        pipeline.title = content.trim().split(/\r?\n/u)[0]!.slice(0, 36)
      }
    }
    this.launch(pipeline, 'plan', async job => {
      const plan = await this.turn(job, 'plan', pipeline.plannerAccountId,
        '你正在与操作者直接对接。先基于操作者的最新消息澄清关键细节或给出清晰可执行方案与验收标准；本回合仅与操作者对接和规划，不要直接修改文件。')
      if (!this.check(job, plan)) return
      if (!(await this.reviewPlanIfMax(job))) return
      await this.afterPlan(job)
    })
  }

  interject(pipeline: PipelineRun, content: string) { this.note(pipeline, 'human', content) }

  private resetForExecution(pipeline: PipelineRun) {
    const lastPlan = pipeline.steps.findLast(step => step.stage === 'plan' && step.status === 'completed')
    const lastExecution = pipeline.steps.findLast(step => step.stage === 'execute')
    if (!lastExecution || (lastPlan && lastPlan.seq > lastExecution.seq)) {
      pipeline.reworkCount = 0
      pipeline.activeExecutorIndex = 0
    } else if (pipeline.activeExecutorIndex >= pipeline.executorAccountIds.length) {
      pipeline.activeExecutorIndex = 0
    }
  }

  rework(pipeline: PipelineRun, target: ReworkTarget, content: string) {
    if (pipeline.status === 'awaiting_approval' && target !== 'plan') throw new HttpError(409, 'Revise the plan or approve it before execution')
    if (!['awaiting_approval', 'paused', 'failed', 'completed', 'aborted'].includes(pipeline.status)) {
      throw new HttpError(409, 'Pipeline must be paused or settled before requesting rework')
    }
    const lastPlan = pipeline.steps.findLast(step => step.stage === 'plan' && step.status === 'completed')
    const lastExecution = pipeline.steps.findLast(step => step.stage === 'execute')
    if (target === 'execute' && (!lastPlan || (pipeline.requirePlanApproval && (lastExecution?.seq ?? 0) < lastPlan.seq))) {
      throw new HttpError(409, 'Finish and approve the plan before reworking execution')
    }
    this.launch(pipeline, target, async job => {
      this.note(pipeline, 'human', content)
      if (target === 'plan') {
        const revised = await this.turn(job, 'plan', pipeline.plannerAccountId, '按最新人类意见重写执行方案。')
        if (this.check(job, revised)) await this.afterPlan(job)
      } else {
        pipeline.reworkCount++
        if (pipeline.activeExecutorIndex >= pipeline.executorAccountIds.length) pipeline.activeExecutorIndex = 0
        await this.execute(job, '按最新人类意见继续返工。')
      }
    })
  }

  pass(pipeline: PipelineRun, note?: string) {
    if (this.busy(pipeline.id) || !['paused', 'failed', 'completed'].includes(pipeline.status)) throw new HttpError(409, 'Pipeline cannot be passed in its current state')
    this.note(pipeline, 'human', note ? `人工放行\n\n${note}` : '人工放行，结束编排。')
    this.transition(pipeline, 'completed')
  }

  abort(pipeline: PipelineRun) {
    if (!pipelineRunning(pipeline.status) && !['awaiting_approval', 'paused'].includes(pipeline.status)) throw new HttpError(409, 'Pipeline is not active')
    this.cancel(pipeline, 'aborted', '编排已由操作者中止。')
  }

  async shutdown() {
    this.closing = true
    const jobs = [...this.jobs.values()]
    for (const { pipeline } of jobs) {
      if (pipelineRunning(pipeline.status)) this.cancel(pipeline, 'paused', 'Hub 正在关闭，编排已暂停。')
    }
    await Promise.all(jobs.map(job => job.done))
  }

  private cancel(pipeline: PipelineRun, status: 'aborted' | 'paused', message: string) {
    const job = this.jobs.get(pipeline.id)
    if (job) {
      job.cancelled = true
      if (job.step?.status === 'streaming') {
        this.broker.abort(job.step.id)
        this.finishStep(job.step, 'aborted', undefined, message)
      }
    }
    this.note(pipeline, 'system', message)
    this.transition(pipeline, status)
  }

  private launch(pipeline: PipelineRun, stage: 'plan' | 'execute', run: (job: Job) => Promise<void>) {
    if (this.closing || this.jobs.has(pipeline.id)) throw new HttpError(409, 'Pipeline is already running or the Hub is closing')
    const job: Job = { pipeline, cancelled: false, done: Promise.resolve() }
    this.jobs.set(pipeline.id, job)
    this.transition(pipeline, stageStatus[stage], stage)
    job.done = Promise.resolve().then(() => {
      if (!job.cancelled) return run(job)
    }).catch(() => {
      if (!job.cancelled) {
        if (job.step?.status === 'streaming') this.finishStep(job.step, 'error', undefined, '编排回合意外停止。')
        this.fail(pipeline, '编排意外停止。')
      }
    }).finally(() => this.jobs.delete(pipeline.id))
  }

  private async afterPlan(job: Job) {
    if (job.pipeline.requirePlanApproval) {
      this.transition(job.pipeline, 'awaiting_approval', 'plan')
      return
    }
    await this.execute(job)
  }

  private async execute(job: Job, instruction?: string) {
    const pipeline = job.pipeline
    this.resetForExecution(pipeline)
    while (!job.cancelled) {
      const step = await this.runExecutor(job, instruction)
      if (job.cancelled || !step) return
      if (pipeline.tier === 'light') break
      if (!pipeline.reviewerAccountId) { await this.summarize(job); return }
      const review = await this.turn(job, 'review', pipeline.reviewerAccountId)
      if (!this.check(job, review)) return
      if (review.verdict === 'pass') { await this.summarize(job); return }
      if (pipeline.reworkCount >= pipeline.maxReworkRounds) {
        this.note(pipeline, 'system', '已达到自动返工上限。可附意见继续返工，或人工放行。')
        this.transition(pipeline, 'paused', 'review')
        return
      }
      pipeline.reworkCount++
      instruction = '根据最近一次验收记录逐项修复缺陷，再提交验证结果。'
    }
    if (!job.cancelled) this.transition(pipeline, 'completed')
  }

  private async runExecutor(job: Job, instruction?: string) {
    const pipeline = job.pipeline
    while (!job.cancelled && pipeline.activeExecutorIndex < pipeline.executorAccountIds.length) {
      const id = pipeline.executorAccountIds[pipeline.activeExecutorIndex]!
      const step = await this.turn(job, 'execute', id, instruction)
      if (job.cancelled) return
      if (step.status === 'completed') return step
      pipeline.activeExecutorIndex++
      const nextId = pipeline.executorAccountIds[pipeline.activeExecutorIndex]
      if (nextId) {
        const next = this.store.state.accounts.find(account => account.id === nextId)
        this.note(pipeline, 'system', `力工「${step.accountName}」执行失败（${step.error ?? '回合已结束'}）。切换至「${next?.name ?? nextId}」接力。`)
      } else {
        this.fail(pipeline, `全部力工均执行失败。最后失败原因：${step.error ?? '回合已结束'}`)
      }
    }
  }

  private async summarize(job: Job) {
    const summary = await this.turn(job, 'summary', job.pipeline.plannerAccountId)
    if (this.check(job, summary)) this.transition(job.pipeline, 'completed')
  }

  private check(job: Job, step: PipelineStep) {
    if (job.cancelled) return false
    if (step.status === 'completed') return true
    this.fail(job.pipeline, `${stageTitles[step.stage]}失败：${step.error ?? '回合已结束'}`)
    return false
  }

  private fail(pipeline: PipelineRun, message: string) {
    this.note(pipeline, 'system', message)
    this.transition(pipeline, 'failed', pipeline.currentStage)
  }

  private async turn(job: Job, stage: RoleStage, id: string, instruction?: string) {
    const { pipeline } = job
    const account = this.store.state.accounts.find(item => item.id === id)
    const host = this.store.state.hosts.find(item => item.id === account?.hostId)
    const model = account ? resolveRoleModel(pipeline, stage, account) : undefined
    const step = this.newStep(pipeline, stage, account?.name ?? id, {
      accountId: id, accountLabel: account?.accountLabel, hostId: account?.hostId,
      hostName: host?.label || host?.name, provider: account?.provider, model, status: 'streaming',
    })
    job.step = step
    this.transition(pipeline, stageStatus[stage], stage, id)
    this.push({ type: 'pipeline.step', step })
    const started = Date.now()
    if (!account || !host || host.status !== 'online' || !authorized(account.authStatus)) {
      const error = !account ? '账号已移除' : host?.status !== 'online' ? '主机离线' : '账号未授权'
      return this.finishStep(step, 'error', started, error)
    }
    const threadKey = roleThreadKey(stage, account.id)
    const threadId = pipeline.threadMap?.[threadKey]
    const sinceSeq = threadId ? pipeline.lastSeenSeqMap?.[threadKey] : undefined
    const clearThread = () => {
      if (job.cancelled && (pipeline.threadMap?.[threadKey] !== threadId ||
        (threadId && pipeline.lastSeenSeqMap?.[threadKey] !== sinceSeq))) return
      delete pipeline.threadMap?.[threadKey]
      delete pipeline.lastSeenSeqMap?.[threadKey]
      if (job.cancelled) this.store.backgroundSave()
    }
    try {
      const scoped = {
        ...account,
        model,
        reasoningEffort: resolveRoleEffort(pipeline, stage, account),
        cwd: pipeline.hostCwds?.[account.hostId] || pipeline.cwd,
        sandboxMode: stage === 'execute' ? pipeline.executorSandboxMode : 'read-only' as const,
      }
      const fallbackPrompt = buildPrompt(pipeline, stage, account, instruction)
      const prompt = sinceSeq === undefined ? fallbackPrompt : buildPrompt(pipeline, stage, account, instruction, sinceSeq)
      const result = await this.broker.runTurn({ id: step.id, account: scoped, prompt, fallbackPrompt, threadId }, stage === 'execute' ? 30 * 60_000 : 10 * 60_000, event => {
        if (job.cancelled || step.status !== 'streaming') return
        if (event.type === 'text') step.content += event.delta
        if (event.type === 'reset') step.content = ''
        const eventIndex = step.events.push(event) - 1
        this.push({ type: 'pipeline.step_delta', pipelineId: pipeline.id, stepId: step.id, eventIndex, event })
      })
      if (job.cancelled || result.status !== 'completed') {
        clearThread()
      } else if (result.threadId) {
        (pipeline.threadMap ??= {})[threadKey] = result.threadId
        ;(pipeline.lastSeenSeqMap ??= {})[threadKey] = step.seq
      } else {
        delete pipeline.threadMap?.[threadKey]
      }
      if (job.cancelled) return step
      step.content = result.content || step.content
      if (stage === 'review' && result.status === 'completed') {
        const lastLine = step.content.trimEnd().split(/\r?\n/u).at(-1)?.trim()
        step.verdict = lastLine === '[PASS]' ? 'pass' : 'rework'
        if (lastLine !== '[PASS]' && lastLine !== '[REWORK]') this.note(pipeline, 'system', '验收未按要求给出明确结论，需返工。')
      }
      return this.finishStep(step, result.status, started, result.error)
    } catch {
      clearThread()
      if (job.cancelled) return step
      return this.finishStep(step, 'error', started, '节点未能完成 CLI 回合。')
    }
  }

  private finishStep(step: PipelineStep, status: PipelineStep['status'], started?: number, error?: string) {
    step.status = status
    step.error = error
    if (started !== undefined) step.durationMs = Date.now() - started
    this.store.backgroundSave()
    this.push({ type: 'pipeline.step_complete', step })
    return step
  }

  private newStep(pipeline: PipelineRun, stage: PipelineStage, accountName: string, input: Partial<PipelineStep>) {
    const step: PipelineStep = {
      id: randomUUID(), pipelineId: pipeline.id, seq: (pipeline.steps.at(-1)?.seq ?? 0) + 1,
      stage, round: pipeline.reworkCount, accountName, content: '', events: [], status: 'completed', createdAt: now(), ...input,
    }
    pipeline.steps.push(step)
    return step
  }

  private note(pipeline: PipelineRun, stage: 'human' | 'system', content: string) {
    const step = this.newStep(pipeline, stage, stage === 'human' ? '人类' : '系统', { content })
    this.touch(pipeline)
    this.store.backgroundSave()
    this.push({ type: 'pipeline.step', step })
  }

  private transition(pipeline: PipelineRun, status: PipelineStatus, stage?: PipelineStage, accountId?: string) {
    Object.assign(pipeline, { status, currentStage: stage, currentAccountId: accountId })
    this.touch(pipeline)
    this.store.backgroundSave()
    this.push({ type: 'pipeline.updated', pipeline })
  }

  private touch(pipeline: PipelineRun) {
    pipeline.updatedAt = new Date(Math.max(Date.now(), Date.parse(pipeline.updatedAt) + 1)).toISOString()
  }
}

export function exportPipeline(pipeline: PipelineRun) {
  const singleLine = (value: string) => value.replace(/[\r\n]+/gu, ' ')
  const parts = [
    `# ${singleLine(pipeline.title)}`,
    [
      `- 档位 · ${pipeline.tier}`,
      `- 状态 · ${pipeline.status}`,
      `- 返工次数 · ${pipeline.reworkCount}（自动上限 ${pipeline.maxReworkRounds}）`,
      `- 方案审批 · ${pipeline.requirePlanApproval ? '开启' : '关闭'}`,
      `- 力工沙箱 · ${pipeline.executorSandboxMode}`,
      pipeline.cwd && `- 工作目录 · ${singleLine(pipeline.cwd)}`,
      ...(pipeline.hostCwds ? Object.entries(pipeline.hostCwds).map(([hostId, path]) => `- 主机目录映射 · ${singleLine(hostId)}: ${singleLine(path)}`) : []),
      `- 创建时间 · ${pipeline.createdAt}`,
      `- 更新时间 · ${pipeline.updatedAt}`,
    ].filter(Boolean).join('\n'),
    `## 任务目标\n\n${pipeline.goal}`,
  ]
  for (const file of pipeline.attachments) parts.push(`## 附件 · ${singleLine(file.name)}\n\n${file.content}`)
  for (const step of pipeline.steps) {
    const identity = [step.accountName, step.accountLabel, step.hostName, step.provider, step.model].filter(Boolean).map(value => singleLine(value!)).join(' · ')
    const verdict = step.verdict === 'pass' ? ' · [PASS]' : step.verdict === 'rework' ? ' · [REWORK]' : ''
    const metadata = `${identity} · ${step.createdAt} · ${step.status}${verdict}${step.durationMs !== undefined ? ` · ${step.durationMs} ms` : ''}`
    const logs = step.events.flatMap(event => event.type === 'tool' ? [`${event.name} · ${event.phase}${event.detail ? ` · ${event.detail}` : ''}`]
      : event.type === 'log' || event.type === 'error' ? [event.message] : [])
    parts.push([
      `## ${step.seq}. ${stageTitles[step.stage]}`, metadata, step.content,
      step.error && `**错误** · ${step.error}`,
      logs.length && `### 工具与日志\n\n${logs.map(line => `> ${line.replace(/\r?\n/gu, '\n> ')}`).join('\n')}`,
    ].filter(Boolean).join('\n\n'))
  }
  return parts.join('\n\n') + '\n'
}
