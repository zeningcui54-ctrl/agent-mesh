import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { AgentAccount, HostNode, HubToUi, PipelineRun, TurnEvent, TurnRequest, TurnResult } from '@agent-mesh/shared'
import { exportPipeline, PipelineOrchestrator } from '../packages/hub-server/src/pipeline-orchestrator.js'
import { JsonStore, newToken, now } from '../packages/hub-server/src/store.js'

const cleanup: (() => Promise<unknown>)[] = []
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close() })

const result = (content: string): TurnResult => ({ status: 'completed', content })
const date = '2026-11-29T00:00:00.000Z'

async function fixture(config: Partial<PipelineRun> = {}, respond?: (request: TurnRequest, index: number, emit: (event: TurnEvent) => void) => TurnResult | Promise<TurnResult>) {
  const dir = await mkdtemp(join(tmpdir(), 'agent-mesh-pipeline-test-'))
  cleanup.push(() => rm(dir, { recursive: true, force: true }))
  const store = await JsonStore.open(dir)
  const hosts = ['local', 'lan'].map((id): HostNode => ({
    id, name: id, label: id === 'lan' ? '局域网电脑' : '主控机', isLocal: id === 'local', hostname: id, ips: [],
    primaryIp: '', platform: 'win32', status: 'online', rttMs: null, lastSeenAt: date, detectedProviders: [],
  }))
  store.state.hosts.push(...hosts)
  store.state.accounts.push(...['planner', 'primary', 'backup', 'reviewer'].map((id, index): AgentAccount => ({
    id, name: id, accountLabel: `${id} identity`, hostId: index % 2 ? 'lan' : 'local', provider: 'codex',
    sandboxMode: 'workspace-write', cwd: 'F:/account-default', useDefaultHome: true, authStatus: 'logged_in', createdAt: date,
  })))
  const requests: TurnRequest[] = []
  const frames: HubToUi[] = []
  const aborts: string[] = []
  const pending = new Map<string, (value: TurnResult) => void>()
  const orchestrator = new PipelineOrchestrator(store, {
    runTurn: async (request, _timeout, emit) => {
      const index = requests.push(request) - 1
      const turn = respond?.(request, index, emit) ?? result(request.account.id === 'reviewer' ? '通过\n[PASS]' : `结果 ${index + 1}`)
      return Promise.race([turn, new Promise<TurnResult>(resolve => pending.set(request.id, resolve))]).finally(() => pending.delete(request.id))
    },
    abort: id => { aborts.push(id); pending.get(id)?.({ status: 'aborted', content: '' }) },
  }, frame => { frames.push(structuredClone(frame)) })
  cleanup.push(async () => { await orchestrator.shutdown(); await store.save() })
  const pipeline: PipelineRun = {
    id: 'pipeline', title: '交付任务', goal: '验证跨机协作', tier: 'standard', plannerAccountId: 'planner',
    executorAccountIds: ['primary', 'backup'], reviewerAccountId: 'reviewer', requirePlanApproval: false,
    maxReworkRounds: 2, activeExecutorIndex: 0, reworkCount: 0, cwd: 'F:/workspace', executorSandboxMode: 'workspace-write',
    status: 'idle', steps: [], attachments: [], createdAt: date, updatedAt: date, ...config,
  }
  store.state.pipelines.push(pipeline)
  const settle = async (status: PipelineRun['status']) => {
    await expect.poll(() => [pipeline.status, orchestrator.busy(pipeline.id)]).toEqual([status, false])
  }
  const stages = () => pipeline.steps.filter(step => step.accountId).map(step => step.stage)
  return { dir, store, hosts, orchestrator, pipeline, requests, frames, aborts, settle, stages }
}

test.each([
  ['light', ['plan', 'execute']],
  ['standard', ['plan', 'execute', 'review', 'summary']],
  ['max', ['plan', 'plan_review', 'plan', 'execute', 'review', 'summary']],
] as const)('runs the %s stages with per-role sandbox and directory', async (tier, expected) => {
  const { orchestrator, pipeline, settle, stages, requests } = await fixture({ tier })
  orchestrator.start(pipeline)
  await settle('completed')
  expect(stages()).toEqual(expected)
  expect(requests.map(request => request.account.sandboxMode)).toEqual(expected.map(stage => stage === 'execute' ? 'workspace-write' : 'read-only'))
  expect(requests.every(request => request.account.cwd === 'F:/workspace')).toBe(true)
  expect(requests.every(request => request.threadId === undefined)).toBe(true)
})

test('holds the plan for approval and supports human notes and plan rework before approval', async () => {
  const { orchestrator, pipeline, settle, stages, requests } = await fixture({ tier: 'light', requirePlanApproval: true })
  orchestrator.start(pipeline)
  await settle('awaiting_approval')
  expect(stages()).toEqual(['plan'])
  expect(() => orchestrator.rework(pipeline, 'execute', '跳过')).toThrow()
  orchestrator.rework(pipeline, 'plan', '补充验收边界')
  await settle('awaiting_approval')
  expect(stages()).toEqual(['plan', 'plan'])
  expect(requests[1]?.prompt).toContain('补充验收边界')
  orchestrator.interject(pipeline, '先检查工作副本')
  orchestrator.approve(pipeline, '获准开工')
  await settle('completed')
  expect(requests[2]?.prompt).toContain('先检查工作副本')
  expect(requests[2]?.prompt).toContain('获准开工')
  expect(stages()).toEqual(['plan', 'plan', 'execute'])
})

test('reruns the executor with reviewer defects and finishes on an exact final PASS line', async () => {
  const { orchestrator, pipeline, settle, stages, requests } = await fixture({}, (request, index) => {
    if (request.account.id !== 'reviewer') return result('实现与测试证据')
    return result(index === 2 ? '缺少错误处理测试\n[REWORK]' : '复检通过\n[PASS]\n')
  })
  orchestrator.start(pipeline)
  await settle('completed')
  expect(stages()).toEqual(['plan', 'execute', 'review', 'execute', 'review', 'summary'])
  expect(pipeline.steps.filter(step => step.stage === 'review').map(step => step.verdict)).toEqual(['rework', 'pass'])
  expect(pipeline.reworkCount).toBe(1)
  expect(requests[3]?.prompt).toContain('缺少错误处理测试')
})

test('pauses at the rework cap, accepts manual executor rework and records a forced pass', async () => {
  const { orchestrator, pipeline, settle, requests } = await fixture({ maxReworkRounds: 0 }, request =>
    result(request.account.id === 'reviewer' ? '[PASS] means success\n缺少验收证据' : '执行记录'))
  orchestrator.start(pipeline)
  await settle('paused')
  expect(pipeline.steps.find(step => step.stage === 'review')?.verdict).toBe('rework')
  expect(pipeline.steps.some(step => step.content.includes('达到自动返工上限'))).toBe(true)
  orchestrator.rework(pipeline, 'execute', '执行新验收用例')
  await settle('paused')
  expect(requests[3]?.prompt).toContain('执行新验收用例')
  expect(pipeline.reworkCount).toBe(1)
  orchestrator.pass(pipeline, '人工核验已完成')
  expect(pipeline.status).toBe('completed')
  expect(pipeline.steps.at(-1)?.content).toContain('人工核验已完成')
})

test('falls back after a CLI quota/timeout error and carries the handoff to the next host', async () => {
  const { orchestrator, pipeline, settle, requests } = await fixture({ tier: 'light' }, (request, _index, emit) => {
    if (request.account.id !== 'primary') return result('交付成果')
    emit({ type: 'text', delta: '已完成一部分' })
    return { status: 'error', content: '', error: 'Quota exceeded' }
  })
  orchestrator.start(pipeline)
  await settle('completed')
  expect(requests.map(request => request.account.id)).toEqual(['planner', 'primary', 'backup'])
  expect(requests[2]?.account.hostId).toBe('local')
  expect(requests[2]?.prompt).toContain('已完成一部分')
  expect(pipeline.activeExecutorIndex).toBe(1)
  expect(pipeline.steps.find(step => step.stage === 'system')?.content).toContain('Quota exceeded')
})

test('skips an offline executor and fails only after the backup also errors', async () => {
  const { orchestrator, pipeline, hosts, settle, requests } = await fixture({ tier: 'light' }, request =>
    request.account.id === 'backup' ? { status: 'error', content: '', error: 'Turn timed out' } : result('计划'))
  hosts[1]!.status = 'offline'
  orchestrator.start(pipeline)
  await settle('failed')
  expect(requests.map(request => request.account.id)).toEqual(['planner', 'backup'])
  expect(pipeline.steps.filter(step => step.stage === 'execute').map(step => step.error)).toEqual(['主机离线', 'Turn timed out'])
  expect(pipeline.steps.at(-1)?.content).toContain('全部力工均执行失败')
})

test('applies per-role model overrides, falls back to account models, and exports the effective models', async () => {
  const { store, orchestrator, pipeline, settle, requests } = await fixture({
    plannerModel: 'planner-override', reviewerModel: 'reviewer-override', executorModels: { primary: 'primary-override' },
  }, request => request.account.id === 'primary' ? { status: 'error', content: '', error: 'Quota exceeded' }
    : result(request.account.id === 'reviewer' ? '通过\n[PASS]' : '完成'))
  for (const account of store.state.accounts) account.model = `${account.id}-default`
  orchestrator.start(pipeline)
  await settle('completed')
  const expected = ['planner-override', 'primary-override', 'backup-default', 'reviewer-override', 'planner-override']
  expect(requests.map(request => request.account.model)).toEqual(expected)
  expect(pipeline.steps.filter(step => step.accountId).map(step => step.model)).toEqual(expected)
  const exported = exportPipeline(pipeline)
  for (const model of new Set(expected)) expect(exported).toContain(model)
})

test('keeps account models when a pipeline has no per-role override', async () => {
  const { store, orchestrator, pipeline, settle, requests } = await fixture({ tier: 'light' })
  for (const account of store.state.accounts) account.model = `${account.id}-default`
  orchestrator.start(pipeline)
  await settle('completed')
  expect(requests.map(request => request.account.model)).toEqual(['planner-default', 'primary-default'])
  expect(pipeline.steps.filter(step => step.accountId).map(step => step.model)).toEqual(['planner-default', 'primary-default'])
  expect(exportPipeline(pipeline)).toContain('primary-default')
})

test('streams text and tool logs, aborts the actual turn, and exports the complete Markdown report', async () => {
  const { orchestrator, pipeline, settle, frames, aborts } = await fixture({
    tier: 'light', attachments: [{ id: 'notes', name: '验收说明', content: '覆盖跨机切换', createdAt: date }],
  }, (request, _index, emit) => {
    if (request.account.id === 'planner') return result('编排方案')
    emit({ type: 'tool', phase: 'started', name: 'inspection', detail: '检查工作区' })
    emit({ type: 'text', delta: '正在执行' })
    return new Promise<TurnResult>(() => {})
  })
  orchestrator.start(pipeline)
  await expect.poll(() => pipeline.steps.at(-1)?.content).toBe('正在执行')
  const active = pipeline.steps.at(-1)!
  orchestrator.abort(pipeline)
  await settle('aborted')
  expect(active.status).toBe('aborted')
  expect(aborts).toEqual([active.id])
  expect(frames.filter(frame => frame.type === 'pipeline.step_delta').map(frame => frame.eventIndex)).toEqual([0, 1])
  expect(exportPipeline(pipeline)).toContain('# 交付任务')
  expect(exportPipeline(pipeline)).toContain('附件 · 验收说明')
  expect(exportPipeline(pipeline)).toContain('inspection · started · 检查工作区')
  expect(exportPipeline(pipeline)).toContain('编排已由操作者中止')
})

test('starts an idle workspace by chatting with the planner and waits for approval before execution', async () => {
  const { orchestrator, pipeline, settle, stages, requests } = await fixture({
    tier: 'light', goal: '', title: '编排工作台 · 10:00', requirePlanApproval: true,
  })
  orchestrator.chat(pipeline, '帮我交付导出功能\n验收：覆盖跨机切换')
  await settle('awaiting_approval')
  expect(pipeline.goal).toBe('帮我交付导出功能\n验收：覆盖跨机切换')
  expect(pipeline.title).toBe('帮我交付导出功能')
  expect(pipeline.steps[0]).toMatchObject({ stage: 'human', content: '帮我交付导出功能\n验收：覆盖跨机切换' })
  expect(stages()).toEqual(['plan'])
  expect(requests[0]?.prompt).toContain('你正在与操作者直接对接')
  expect(requests[0]?.prompt).toContain('# 任务\n帮我交付导出功能')
  expect(requests[0]?.prompt).not.toContain('人类批注')
  orchestrator.chat(pipeline, '再补充一条：保留日志')
  await settle('awaiting_approval')
  expect(stages()).toEqual(['plan', 'plan'])
  expect(requests[1]?.prompt).toContain('再补充一条：保留日志')
  expect(pipeline.goal).toBe('帮我交付导出功能\n验收：覆盖跨机切换')
  orchestrator.approve(pipeline, '按此执行')
  await settle('completed')
  expect(stages()).toEqual(['plan', 'plan', 'execute'])
  expect(pipeline.reworkCount).toBe(0)
})

test('opens a new round after delivery and resets the executor chain and rework counter', async () => {
  const { orchestrator, pipeline, settle, stages, requests } = await fixture({
    tier: 'light', goal: '首轮目标', title: '编排工作台 · 09:00', requirePlanApproval: true,
  })
  orchestrator.start(pipeline)
  await settle('awaiting_approval')
  orchestrator.approve(pipeline)
  await settle('completed')
  expect(stages()).toEqual(['plan', 'execute'])
  pipeline.activeExecutorIndex = 2
  pipeline.reworkCount = 1
  orchestrator.chat(pipeline, '第二轮：补充新的验收要求')
  await settle('awaiting_approval')
  expect(pipeline.goal).toBe('首轮目标')
  expect(pipeline.title).toBe('编排工作台 · 09:00')
  expect(stages()).toEqual(['plan', 'execute', 'plan'])
  orchestrator.approve(pipeline)
  await settle('completed')
  expect(pipeline.activeExecutorIndex).toBe(0)
  expect(pipeline.reworkCount).toBe(0)
  expect(requests.map(request => request.account.id)).toEqual(['planner', 'primary', 'planner', 'primary'])
  expect(requests[3]?.prompt).toContain('第二轮：补充新的验收要求')
})

test('initializes missing collections in an older store and pauses a streaming run after restart', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-mesh-migration-test-'))
  cleanup.push(() => rm(dir, { recursive: true, force: true }))
  await writeFile(join(dir, 'hub.json'), JSON.stringify({ pairToken: newToken(), hosts: [], nodeKeys: [], accounts: [], rooms: [], messages: [], workers: [] }))
  const old = await JsonStore.open(dir)
  expect(old.state.presets).toEqual([])
  expect(old.state.pipelines).toEqual([])
  const { pipeline } = await fixture()
  pipeline.status = 'executing'
  pipeline.currentStage = 'execute'
  pipeline.currentAccountId = 'primary'
  pipeline.steps.push({ id: 'turn', pipelineId: pipeline.id, seq: 1, stage: 'execute', round: 0, accountName: 'primary',
    content: '未结束的记录', status: 'streaming', events: [], createdAt: now() })
  old.state.pipelines.push(pipeline)
  await old.save()
  const reopened = (await JsonStore.open(dir)).state.pipelines[0]!
  expect(reopened.status).toBe('paused')
  expect(reopened.currentAccountId).toBeUndefined()
  expect(reopened.steps[0]).toMatchObject({ error: 'Hub 已重启', status: 'aborted', content: '未结束的记录' })
  expect(reopened.steps[1]).toMatchObject({ stage: 'system', seq: 2 })
})

test('max tier runs a plan review pass before requesting approval', async () => {
  const { orchestrator, pipeline, settle, stages } = await fixture({
    tier: 'max', goal: '', title: '编排工作台 · 10:00', requirePlanApproval: true,
  })
  orchestrator.chat(pipeline, '帮我交付导出功能\n验收：覆盖跨机切换')
  await settle('awaiting_approval')
  expect(stages()).toEqual(['plan', 'plan_review', 'plan'])
})

test('every pipeline turn receives the complete second attachment', async () => {
  const { orchestrator, pipeline, settle, requests } = await fixture({ tier: 'light', goal: '交付附件功能', requirePlanApproval: false })
  pipeline.attachments.push(
    { id: 'attachment-1', name: 'first.md', content: 'x'.repeat(64_000), createdAt: now() },
    { id: 'attachment-2', name: 'second.md', content: '第二份附件验收标识-SECOND-MARKER', createdAt: now() },
  )
  orchestrator.start(pipeline)
  await settle('completed')
  expect(requests.length).toBeGreaterThan(0)
  expect(requests.every(request => request.prompt.includes('第二份附件验收标识-SECOND-MARKER'))).toBe(true)
})

test('planner chat resumes with an incremental prompt and a full fallback', async () => {
  const { orchestrator, pipeline, requests } = await fixture(
    { tier: 'light', goal: '续聊任务', requirePlanApproval: true },
    () => ({ ...result('首轮军师答复'), threadId: 'planner-thread' }),
  )
  const attachment = '大附件标识'.padEnd(64_000, 'x')
  pipeline.attachments.push({ id: 'attachment-1', name: 'notes.md', content: attachment, createdAt: now() })
  const chat = async (message: string) => {
    await orchestrator.chat(pipeline, message)
    for (let attempt = 0; orchestrator.busy(pipeline.id) && attempt < 100; attempt++) {
      await new Promise<void>(resolve => setTimeout(resolve, 10))
    }
    expect(orchestrator.busy(pipeline.id)).toBe(false)
  }

  await chat('请先看附件')
  await chat('请补充第二轮建议')

  expect(requests).toHaveLength(2)
  const [first, second] = requests
  expect(first?.prompt).toContain(attachment)
  expect(second?.account.id).toBe(first?.account.id)
  expect(second?.threadId).toBe('planner-thread')
  expect(second?.prompt).toContain('请补充第二轮建议')
  expect(second?.prompt).not.toContain('# 附件')
  expect(second?.prompt).not.toContain('首轮军师答复')
  expect(second?.fallbackPrompt).toContain(attachment)
  expect(second?.fallbackPrompt).toContain('首轮军师答复')
})

test('resolves per-host workspace paths from hostCwds across cross-host executor failover', async () => {
  const { orchestrator, pipeline, settle, requests } = await fixture({
    tier: 'light', goal: '跨主机目录映射验收', requirePlanApproval: false,
    cwd: 'F:\\fallback-shared',
    hostCwds: { lan: 'E:\\remote-proj', local: 'F:\\local-proj' },
  }, request => request.account.id === 'primary'
    ? { status: 'error', content: '', error: 'quota reached' }
    : result('done'))
  orchestrator.start(pipeline)
  await settle('completed')
  const execCalls = requests.filter(r => r.account.id === 'primary' || r.account.id === 'backup')
  expect(execCalls.map(r => [r.account.id, r.account.cwd])).toEqual([
    ['primary', 'E:\\remote-proj'],
    ['backup', 'F:\\local-proj'],
  ])
})
