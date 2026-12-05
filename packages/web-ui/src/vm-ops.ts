import type { VmActionResult, VmEnvStatus } from '@agent-mesh/shared'

export type VmOpEntry = { hostId: string; logs?: string[]; result?: VmActionResult }
export type VmOpTarget = { requestId: string; hostId: string }
export type VmOpLookupResponse = { hostId: string; result?: VmActionResult; pending?: boolean }
export type TrackedVmOp = { hostId: string; trackedAt: number }
export type VmRecoveryState = {
  vmOps: Record<string, VmOpEntry>
  vmEnv: Record<string, VmEnvStatus>
  vmEnvRefreshSeq: Record<string, number>
}
export type VmEnvVersionState = {
  vmEnv: Record<string, VmEnvStatus>
  /** Generation counter per host, bumped whenever a live `vm.complete` env lands. */
  vmEnvVersion: Record<string, number>
}

/** Tracked request ids expire after 30 minutes and are capped at 40 entries. */
export const VM_OP_TRACK_TTL = 30 * 60_000
export const VM_OP_TRACK_LIMIT = 40
const MISSING_VM_OP_DETAIL = '操作状态已失效（Hub 可能已重启或结果缓存已过期），请刷新环境状态后重试。'

/**
 * Unfinished UI activities plus every request id registered right after the
 * HTTP 202 response. Tracking is what lets a reconnect recover an operation
 * whose first `vm.event` never arrived.
 */
export function pendingVmOpTargets(
  vmOps: Record<string, VmOpEntry>,
  tracked: Iterable<[string, string | TrackedVmOp]>,
): VmOpTarget[] {
  const targets = new Map<string, string>()
  for (const [requestId, entry] of tracked) {
    if (!vmOps[requestId]?.result) targets.set(requestId, typeof entry === 'string' ? entry : entry.hostId)
  }
  for (const [requestId, activity] of Object.entries(vmOps)) {
    if (!activity?.result) targets.set(requestId, activity.hostId)
  }
  return [...targets].map(([requestId, hostId]) => ({ requestId, hostId }))
}

/**
 * Drops tracked ids older than the TTL and keeps only the newest
 * `VM_OP_TRACK_LIMIT` survivors, so a lost lookup can never grow unbounded and
 * a permanently failing id eventually stops being polled.
 */
export function pruneTrackedVmOps(
  tracked: Iterable<[string, TrackedVmOp]>,
  now = Date.now(),
): Map<string, TrackedVmOp> {
  const fresh = new Map<string, TrackedVmOp>()
  for (const [requestId, entry] of tracked) {
    if (now - entry.trackedAt <= VM_OP_TRACK_TTL) fresh.set(requestId, entry)
  }
  while (fresh.size > VM_OP_TRACK_LIMIT) {
    const oldest = fresh.keys().next().value
    if (oldest === undefined) break
    fresh.delete(oldest)
  }
  return fresh
}

/**
 * Applies HTTP-recovered results. A recovery is never authoritative for the
 * live environment: it only records the settled result and bumps a per-host
 * refresh signal, so an old `start` result can never overwrite a newer
 * `stopped` environment delivered by the real-time socket.
 */
export function applyRecoveredVmOps<T extends VmRecoveryState>(
  state: T,
  recovered: Array<VmOpTarget & { result: VmActionResult }>,
  knownHostIds?: Iterable<string>,
): T {
  let next = state
  for (const item of recovered) {
    if (next.vmOps[item.requestId]?.result) continue
    const existing = next.vmOps[item.requestId]
    // A host removed via `host.removed` must not be revived by an in-flight
    // HTTP recovery; there is no activity to preserve and no card to show.
    if (knownHostIds && !existing && ![...knownHostIds].includes(item.hostId)) continue
    next = {
      ...next,
      vmOps: {
        ...next.vmOps,
        [item.requestId]: { ...existing, hostId: item.hostId, logs: existing?.logs ?? [], result: item.result },
      },
      vmEnvRefreshSeq: {
        ...next.vmEnvRefreshSeq,
        [item.hostId]: (next.vmEnvRefreshSeq[item.hostId] ?? 0) + 1,
      },
    }
  }
  return next
}

/**
 * Applies an environment snapshot delivered by a live `vm.complete` frame and
 * bumps that host's version, so any HTTP inspect captured earlier can be
 * recognised as stale when its response finally arrives.
 */
export function applyLiveVmEnv<T extends VmEnvVersionState>(state: T, hostId: string, env: VmEnvStatus): T {
  return {
    ...state,
    vmEnv: { ...state.vmEnv, [hostId]: env },
    vmEnvVersion: { ...state.vmEnvVersion, [hostId]: (state.vmEnvVersion[hostId] ?? 0) + 1 },
  }
}

/**
 * Applies an HTTP inspect snapshot unless a newer live `vm.complete` has
 * superseded it while the request was in flight. Without `expectedVersion`
 * the snapshot is always applied.
 */
export function applyVmEnvSnapshot<T extends VmEnvVersionState>(
  state: T, hostId: string, env: VmEnvStatus, expectedVersion?: number,
): T {
  if (expectedVersion !== undefined && (state.vmEnvVersion[hostId] ?? 0) > expectedVersion) return state
  return { ...state, vmEnv: { ...state.vmEnv, [hostId]: env } }
}

/**
 * Polls operation state for every target. A 404 proves the Hub has no record;
 * every other transient failure stays tracked for the next poll.
 */
export async function pollVmOps(
  targets: VmOpTarget[],
  get: (requestId: string) => Promise<VmOpLookupResponse>,
): Promise<{ recovered: Array<VmOpTarget & { result: VmActionResult }>; missing: VmOpTarget[] }> {
  const settled = await Promise.allSettled(targets.map(async target => {
    const data = await get(target.requestId)
    if (!data.result) return undefined
    return { requestId: target.requestId, hostId: data.hostId || target.hostId, result: data.result }
  }))
  const recovered: Array<VmOpTarget & { result: VmActionResult }> = []
  const missing: VmOpTarget[] = []
  settled.forEach((item, index) => {
    const target = targets[index]
    if (!target) return
    if (item.status === 'fulfilled') {
      if (item.value) recovered.push(item.value)
      return
    }
    if ((item.reason as { status?: unknown } | undefined)?.status === 404) missing.push(target)
  })
  return { recovered, missing }
}

/** Backwards-compatible view of the successful lookups used by callers that ignore 404s. */
export async function fetchFinishedVmOps(
  targets: VmOpTarget[],
  get: (requestId: string) => Promise<VmOpLookupResponse>,
): Promise<Array<VmOpTarget & { result: VmActionResult }>> {
  return (await pollVmOps(targets, get)).recovered
}

/**
 * Settles unfinished operations whose Hub record is gone. Bare tracked ids
 * without an activity are ignored so a failed lookup cannot invent a card.
 */
export function applyMissingVmOps<T extends VmRecoveryState>(
  state: T,
  missing: VmOpTarget[],
  knownHostIds?: Iterable<string>,
): T {
  const knownHosts = knownHostIds ? new Set(knownHostIds) : undefined
  let next = state
  for (const item of missing) {
    const existing = next.vmOps[item.requestId]
    if (!existing || existing.result) continue
    const hostExists = !knownHosts || knownHosts.has(item.hostId)
    next = {
      ...next,
      vmOps: {
        ...next.vmOps,
        [item.requestId]: { ...existing, result: { ok: false, detail: MISSING_VM_OP_DETAIL } },
      },
      ...(hostExists ? {
        vmEnvRefreshSeq: {
          ...next.vmEnvRefreshSeq,
          [item.hostId]: (next.vmEnvRefreshSeq[item.hostId] ?? 0) + 1,
        },
      } : {}),
    }
  }
  return next
}
