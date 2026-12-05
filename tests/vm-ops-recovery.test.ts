import { describe, expect, test } from 'vitest'
import type { VmActionResult, VmEnvStatus } from '@agent-mesh/shared'
import { applyLiveVmEnv, applyMissingVmOps, applyRecoveredVmOps, applyVmEnvSnapshot, fetchFinishedVmOps, pendingVmOpTargets, pollVmOps, pruneTrackedVmOps } from '../packages/web-ui/src/vm-ops'

describe('recovering VM operations after a reconnect', () => {
  test('fetches a request tracked from HTTP 202 even when no vm.event ever arrived', async () => {
    const result: VmActionResult = { ok: true, detail: '已创建' }
    const targets = pendingVmOpTargets({}, new Map([['req-202', 'host-a']]))
    expect(targets).toEqual([{ requestId: 'req-202', hostId: 'host-a' }])
    const requested: string[] = []
    const recovered = await fetchFinishedVmOps(targets, async requestId => {
      requested.push(requestId)
      return { hostId: 'host-a', result }
    })
    expect(requested).toEqual(['req-202'])
    expect(recovered).toEqual([{ requestId: 'req-202', hostId: 'host-a', result }])
  })

  test('merges unfinished activities with tracked ids and skips completed ones', () => {
    const targets = pendingVmOpTargets({
      running: { hostId: 'host-b' },
      finished: { hostId: 'host-c', result: { ok: true } },
    }, [['finished', 'host-c'], ['tracked', 'host-d']])
    expect(targets).toEqual([
      { requestId: 'tracked', hostId: 'host-d' },
      { requestId: 'running', hostId: 'host-b' },
    ])
  })

  test('keeps recovering the remaining operations when one lookup fails', async () => {
    const recovered = await fetchFinishedVmOps([{ requestId: 'gone', hostId: 'host-a' }, { requestId: 'ready', hostId: 'host-a' }], async requestId => {
      if (requestId === 'gone') throw new Error('404')
      return { hostId: 'host-a', result: { ok: true, detail: '已启动' } }
    })
    expect(recovered.map(item => item.requestId)).toEqual(['ready'])
  })

  test('retries a transiently failed lookup on the next poll and keeps the tracked id', async () => {
    const tracked = new Map([['req-flaky', { hostId: 'host-a', trackedAt: 1_000 }]])
    let attempts = 0
    const lookup = async (requestId: string) => {
      attempts++
      if (attempts === 1) throw new Error('ECONNRESET')
      return { hostId: 'host-a', result: { ok: true, detail: '已创建' } }
    }
    expect(await fetchFinishedVmOps(pendingVmOpTargets({}, tracked), lookup)).toEqual([])
    // Still inside the 30-minute window, so the low-frequency poll asks again.
    const retried = pendingVmOpTargets({}, pruneTrackedVmOps(tracked, 1_000 + 60_000))
    expect(retried).toEqual([{ requestId: 'req-flaky', hostId: 'host-a' }])
    expect(await fetchFinishedVmOps(retried, lookup)).toEqual([
      { requestId: 'req-flaky', hostId: 'host-a', result: { ok: true, detail: '已创建' } },
    ])
  })

  test('a 202 arriving after the reconnect sweep still triggers an immediate lookup', async () => {
    // trackVmOp records the id (and calls recoverVmOps with it) even though the
    // reconnect sweep had already finished before the HTTP response came back.
    const tracked = new Map([['req-202-late', { hostId: 'host-b', trackedAt: 5 }]])
    const requested: string[] = []
    const recovered = await fetchFinishedVmOps(pendingVmOpTargets({}, tracked), async requestId => {
      requested.push(requestId)
      return { hostId: 'host-b', result: { ok: true, detail: '已删除' } }
    })
    expect(requested).toEqual(['req-202-late'])
    expect(recovered).toEqual([{ requestId: 'req-202-late', hostId: 'host-b', result: { ok: true, detail: '已删除' } }])
  })

  test('a recovered old result never overwrites a newer vmEnv delivered by the live socket', () => {
    const stopped: VmEnvStatus = {
      engine: 'wsl2', supported: true, wslInstalled: true, templateDistros: ['Ubuntu'], baseImageCached: true,
      vms: [{ name: 'amesh-linux-1', label: 'linux-1', engine: 'wsl2', state: 'stopped', version: 2 }],
    }
    const staleStart: VmActionResult = {
      ok: true,
      env: {
        ...stopped,
        vms: [{ name: 'amesh-linux-1', label: 'linux-1', engine: 'wsl2', state: 'running', version: 2 }],
      },
      vm: { name: 'amesh-linux-1', label: 'linux-1', engine: 'wsl2', state: 'running', version: 2 },
    }
    const state = {
      vmEnv: { 'host-a': stopped },
      vmEnvRefreshSeq: {} as Record<string, number>,
      vmOps: { 'req-start': { hostId: 'host-a' } },
    }
    const next = applyRecoveredVmOps(state, [{ requestId: 'req-start', hostId: 'host-a', result: staleStart }])
    // The live "stopped" snapshot wins; recovery only records the result and
    // asks the page to re-run inspect.
    expect(next.vmEnv['host-a']).toBe(stopped)
    expect(next.vmEnv['host-a']?.vms[0]?.state).toBe('stopped')
    expect(next.vmOps['req-start']?.result).toBe(staleStart)
    expect(next.vmEnvRefreshSeq['host-a']).toBe(1)
  })

  test('a recovered result for a host without a snapshot still leaves vmEnv empty', () => {
    const next = applyRecoveredVmOps({
      vmEnv: {} as Record<string, VmEnvStatus>,
      vmEnvRefreshSeq: {} as Record<string, number>,
      vmOps: {},
    }, [{ requestId: 'req-stop', hostId: 'host-b', result: { ok: true, detail: '已停止' } }])
    expect(next.vmEnv['host-b']).toBeUndefined()
    expect(next.vmOps['req-stop']?.result).toEqual({ ok: true, detail: '已停止' })
    expect(next.vmEnvRefreshSeq['host-b']).toBe(1)
  })

  test('an already settled operation is never replaced or signalled again', () => {
    const newerStop: VmActionResult = { ok: true, detail: '已停止' }
    const next = applyRecoveredVmOps({
      vmEnv: {} as Record<string, VmEnvStatus>,
      vmEnvRefreshSeq: {} as Record<string, number>,
      vmOps: { 'req-op': { hostId: 'host-a', result: newerStop } },
    }, [{ requestId: 'req-op', hostId: 'host-a', result: { ok: true, detail: '已启动' } }])
    expect(next.vmOps['req-op']?.result).toBe(newerStop)
    expect(next.vmEnvRefreshSeq['host-a']).toBeUndefined()
  })

  test('a late inspect snapshot is discarded when a live vm.complete bumped the host version', () => {
    const stopped: VmEnvStatus = {
      engine: 'wsl2', supported: true, wslInstalled: true, templateDistros: ['Ubuntu'], baseImageCached: true,
      vms: [{ name: 'amesh-linux-1', label: 'linux-1', engine: 'wsl2', state: 'stopped', version: 2 }],
    }
    const running: VmEnvStatus = { ...stopped, vms: [{ ...stopped.vms[0]!, state: 'running' }] }
    const before = { vmEnv: { 'host-a': running }, vmEnvVersion: { 'host-a': 0 } }
    // The HTTP inspect captures the generation before it goes out.
    const version = before.vmEnvVersion['host-a'] ?? 0
    // While it is in flight, a live stop result arrives and supersedes the env.
    const live = applyLiveVmEnv(before, 'host-a', stopped)
    expect(live.vmEnv['host-a']).toBe(stopped)
    expect(live.vmEnvVersion['host-a']).toBe(1)
    // The late `running` inspect carries the stale generation and is dropped.
    const late = applyVmEnvSnapshot(live, 'host-a', running, version)
    expect(late.vmEnv['host-a']).toBe(stopped)
    expect(late.vmEnvVersion['host-a']).toBe(1)
    // Without a competing live frame the same snapshot is still applied.
    const applied = applyVmEnvSnapshot(before, 'host-a', running, version)
    expect(applied.vmEnv['host-a']).toBe(running)
  })

  test('a late recovery for a host removed by host.removed never revives a logless activity', () => {
    const empty = { vmEnv: {} as Record<string, VmEnvStatus>, vmEnvRefreshSeq: {} as Record<string, number>, vmOps: {} as Record<string, { hostId: string; logs?: string[]; result?: VmActionResult }> }
    const late = [{ requestId: 'req-removed', hostId: 'removed-host', result: { ok: true, detail: '已删除' } as VmActionResult }]
    // With the current host list supplied, the zombie record is skipped outright.
    const skipped = applyRecoveredVmOps(empty, late, new Set(['still-here']))
    expect(skipped.vmOps['req-removed']).toBeUndefined()
    expect(skipped.vmEnvRefreshSeq['removed-host']).toBeUndefined()
    // Even if it cannot be skipped, the rebuilt activity always has a logs array.
    const rebuilt = applyRecoveredVmOps(empty, late)
    expect(rebuilt.vmOps['req-removed']?.logs).toEqual([])
    expect((rebuilt.vmOps['req-removed']?.logs ?? []).length).toBe(0)
    expect(() => (rebuilt.vmOps['req-removed']?.logs ?? []).length).not.toThrow()
  })

  test('prunes tracked ids older than 30 minutes and caps the map at 40 entries', () => {
    const now = 1_000_000_000
    const ttl = 30 * 60_000
    const stale = new Map([
      ['old', { hostId: 'host-a', trackedAt: now - ttl - 1 }],
      ['borderline', { hostId: 'host-a', trackedAt: now - ttl }],
      ['fresh', { hostId: 'host-a', trackedAt: now }],
    ])
    expect([...pruneTrackedVmOps(stale, now).keys()]).toEqual(['borderline', 'fresh'])

    const many = new Map(Array.from({ length: 45 }, (_, index) => [`req-${index}`, { hostId: 'host-a', trackedAt: now }]))
    const pruned = pruneTrackedVmOps(many, now)
    expect(pruned.size).toBe(40)
    expect(pruned.has('req-0')).toBe(false)
    expect(pruned.has('req-44')).toBe(true)
  })
})

describe('distinguishing pending, missing and transient VM operations', () => {
  test('keeps a 202 pending response tracked instead of treating it as missing', async () => {
    const targets = [{ requestId: 'req-pending', hostId: 'host-a' }]
    const result = await pollVmOps(targets, async () => ({ hostId: 'host-a', pending: true }))
    expect(result).toEqual({ recovered: [], missing: [] })
    expect(pendingVmOpTargets({ 'req-pending': { hostId: 'host-a', logs: [] } }, new Map())).toEqual(targets)
  })

  test('classifies only HTTP 404 as missing and retries transient failures', async () => {
    const targets = [
      { requestId: 'req-gone', hostId: 'host-a' },
      { requestId: 'req-500', hostId: 'host-a' },
      { requestId: 'req-network', hostId: 'host-a' },
      { requestId: 'req-ready', hostId: 'host-a' },
    ]
    const result = await pollVmOps(targets, async requestId => {
      if (requestId === 'req-gone') throw Object.assign(new Error('not found'), { status: 404 })
      if (requestId === 'req-500') throw Object.assign(new Error('server error'), { status: 500 })
      if (requestId === 'req-network') throw new Error('ECONNRESET')
      return { hostId: 'host-a', result: { ok: true, detail: 'done' } }
    })
    expect(result.missing.map(item => item.requestId)).toEqual(['req-gone'])
    expect(result.recovered.map(item => item.requestId)).toEqual(['req-ready'])
  })

  test('settles stale unfinished activities, bumps refresh and clears the pending lock', () => {
    const state = {
      vmOps: {
        'req-stale': { hostId: 'host-a', logs: ['running'] },
        'req-done': { hostId: 'host-a', result: { ok: true, detail: 'done' } as VmActionResult },
      },
      vmEnv: {} as Record<string, VmEnvStatus>,
      vmEnvRefreshSeq: { 'host-a': 2 },
    }
    const next = applyMissingVmOps(state, [{ requestId: 'req-stale', hostId: 'host-a' }], new Set(['host-a']))
    expect(next.vmOps['req-stale']?.result?.ok).toBe(false)
    expect(next.vmOps['req-stale']?.result?.detail).toContain('操作状态已失效')
    expect(next.vmEnvRefreshSeq['host-a']).toBe(3)
    expect(pendingVmOpTargets(next.vmOps, new Map())).toEqual([])
    expect(next.vmOps['req-done']).toBe(state.vmOps['req-done'])
  })

  test('does not invent a card or refresh signal for an untracked missing id', () => {
    const state = {
      vmOps: {} as Record<string, { hostId: string; logs?: string[]; result?: VmActionResult }>,
      vmEnv: {} as Record<string, VmEnvStatus>,
      vmEnvRefreshSeq: {} as Record<string, number>,
    }
    const next = applyMissingVmOps(state, [{ requestId: 'ghost', hostId: 'host-a' }], new Set(['host-a']))
    expect(next.vmOps).toEqual({})
    expect(next.vmEnvRefreshSeq).toEqual({})
  })
})
