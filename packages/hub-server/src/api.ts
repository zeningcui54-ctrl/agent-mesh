import { randomUUID } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { Express } from 'express'
import { CLI_SESSION_LOGOUT, PROVIDERS, type AgentAccount, type HostNode, type HubToUi, type PipelinePreset, type PipelineRun, type ProviderId, type Room, type RoomAttachment } from '@agent-mesh/shared'
import { joinLinuxScriptSha256 } from './bootstrap.js'
import { NodeBroker } from './broker.js'
import { HttpError } from './errors.js'
import { scanLanPeers, systemPing, validPingTarget } from './network.js'
import { DiscussionOrchestrator } from './orchestrator.js'
import { exportPipeline, PipelineOrchestrator } from './pipeline-orchestrator.js'
import { exportRoom } from './prompt-builder.js'
import { JsonStore, newToken, now } from './store.js'
import { UpdateService } from './updater.js'
import { accountConfig, badRequest, findAccount, findHost, loginOptions, optionalText, parseHostLabel, parseTags, pipelineConfig, placement, publicAccount, record, roomConfig, text, validateInstallDistro, validateWorkspace, vmBrowserUrl, vmCreateOptions, vmIsolationProfile, vmName, vmPacks, vmProxyUrl } from './validation.js'
import { WorkerManager } from './worker-manager.js'

function pipelineTitle(input: Record<string, unknown>, preset: PipelinePreset | undefined, date: string) {
  const fallback = () => preset?.name
    ?? `编排工作台 · ${new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(date))}`
  const raw = input.title
  if (raw === undefined || raw === null) return fallback()
  if (typeof raw !== 'string' || raw.length > 150 || raw.includes('\0')) return badRequest('title must be a string of at most 150 characters')
  return raw.trim() || fallback()
}

function pipelineGoal(input: Record<string, unknown>) {
  const raw = input.goal
  if (raw === undefined || raw === null) return ''
  if (typeof raw !== 'string' || raw.length > 64_000 || raw.includes('\0')) return badRequest('goal must be a string of at most 64000 characters')
  return raw.trim() ? raw : ''
}

export function mountApi(app: Express, store: JsonStore, broker: NodeBroker, discussions: DiscussionOrchestrator, workers: WorkerManager, pipelines: PipelineOrchestrator, push: (frame: HubToUi) => void, ping: typeof systemPing = systemPing, discoveryPort?: number, hubEndpoint: (request: IncomingMessage, host?: HostNode) => string = () => 'http://127.0.0.1:3890') {
  const state = store.state
  const updater = new UpdateService()
  const roomById = (id: string) => {
    const room = state.rooms.find(item => item.id === id)
    if (!room) throw new HttpError(404, 'Room not found')
    return room
  }
  const workerById = (id: string) => {
    const worker = state.workers.find(item => item.id === id)
    if (!worker) throw new HttpError(404, 'Worker not found')
    return worker
  }
  const uniqueAccount = (name: string, hostId: string, except?: string) => {
    if (state.accounts.some(item => item.id !== except && item.hostId === hostId && item.name.toLowerCase() === name.toLowerCase())) {
      throw new HttpError(409, 'Account name already exists on this host')
    }
  }
  const accountInPipeline = (id: string) => state.pipelines.some(pipeline => pipelines.busy(pipeline.id)
    && [pipeline.plannerAccountId, pipeline.reviewerAccountId, ...pipeline.executorAccountIds].includes(id))

  app.post('/api/pair/rotate', async (_request, response) => {
    state.pairToken = newToken()
    await store.save()
    response.json({ pairToken: state.pairToken })
  })
  app.post('/api/network/ping', async (request, response) => {
    const { target } = record(request.body)
    if (!validPingTarget(target)) return badRequest('target must be a valid IPv4 address, IPv6 address, or hostname')
    response.json(await ping(target))
  })
  app.post('/api/network/scan', async (request, response) => {
    const body = request.body && typeof request.body === 'object' ? request.body as Record<string, unknown> : {}
    // Also trigger real-time CLI & login rescan on all online paired hosts.
    for (const host of state.hosts) {
      if (host.status === 'online') broker.rescanHost(host.id)
    }
    const peers = await scanLanPeers(state.hosts, { discoveryPort, ping, skipArp: body.skipArp === true })
    response.json({ scannedAt: now(), peers })
  })

  app.get('/api/hosts', (_request, response) => response.json(state.hosts))
  app.patch('/api/hosts/:id', async (request, response) => {
    const host = findHost(state.hosts, request.params.id)
    const input = record(request.body)
    const hasLabel = Object.hasOwn(input, 'label')
    const hasTags = Object.hasOwn(input, 'tags')
    if (!hasLabel && !hasTags) return badRequest('Supply label or tags')
    if (hasLabel) {
      host.label = parseHostLabel(input.label)
    }
    if (hasTags) {
      const tags = parseTags(input.tags)
      host.tags = tags.length ? tags : undefined
    }
    await store.save()
    broker.publishHost(host)
    response.json(host)
  })
  app.post('/api/hosts/:id/rescan', (request, response) => {
    const host = findHost(state.hosts, request.params.id)
    if (!broker.rescanHost(host.id)) throw new HttpError(409, 'Account host is offline')
    response.status(202).json({ hostId: host.id, status: 'scanning' })
  })
  app.post('/api/hosts/:id/open-url', async (request, response) => {
    const host = findHost(state.hosts, request.params.id)
    const { url } = record(request.body)
    const pending = broker.openUrlOnHost(host.id, text(url, 'url'))
    if (!pending) throw new HttpError(409, '目标主机已离线。')
    response.json(await pending)
  })
  app.get('/api/hosts/:id/fs', async (request, response) => {
    const host = findHost(state.hosts, request.params.id)
    const rawPath = request.query.path
    if (rawPath !== undefined && (typeof rawPath !== 'string' || rawPath.length > 4096 || rawPath.includes('\0'))) return badRequest('path must be a string of at most 4096 characters')
    const path = typeof rawPath === 'string' && rawPath.trim() ? rawPath : undefined
    if (host.status !== 'online') throw new HttpError(409, '目标主机已离线。')
    const result = await broker.listFsOnHost(host.id, path)
    if (!result) throw new HttpError(409, '目标主机已离线。')
    // 504 = timed out, 502 = disconnected, 400 = the node refused the request itself.
    if (!result.ok) throw new HttpError(result.errorStatus ?? 400, result.detail || '读取目录失败。')
    response.json(result)
  })
  app.post('/api/hosts/:id/workspaces', async (request, response) => {
    const host = findHost(state.hosts, request.params.id)
    const input = record(request.body)
    const path = optionalText(input.path, 'path', 4096)
    const parentPath = optionalText(input.parentPath, 'parentPath', 4096)
    const name = optionalText(input.name, 'name', 80)
    if (path && (parentPath || name)) return badRequest('path cannot be combined with parentPath or name')
    if (parentPath && !name) return badRequest('parentPath requires name')
    if (!path && !name) return badRequest('Supply name, parentPath with name, or path')
    if (host.status !== 'online') throw new HttpError(409, '目标主机已离线。')
    const result = await broker.ensureDirOnHost(host.id, { path, parentPath, name })
    if (!result) throw new HttpError(409, '目标主机已离线。')
    if (!result.ok) throw new HttpError(result.errorStatus ?? 400, result.detail || '创建工作目录失败。')
    response.json({ hostId: host.id, ok: true, path: result.path, created: !!result.created, detail: result.detail })
  })
  app.post('/api/hosts/:id/install-provider', (request, response) => {
    const host = findHost(state.hosts, request.params.id)
    const { provider } = record(request.body)
    if (typeof provider !== 'string' || !PROVIDERS.includes(provider as ProviderId)) return badRequest('Unsupported provider')
    const pending = broker.installProvider(host.id, provider as ProviderId)
    if (!pending) throw new HttpError(409, 'Account host is offline')
    response.status(202).json({ hostId: host.id, provider, ...pending })
  })
  app.delete('/api/hosts/:id', async (request, response) => {
    const id = request.params.id
    if (!state.hosts.some(host => host.id === id)) throw new HttpError(404, 'Host not found')
    if (id === 'local') throw new HttpError(409, 'The built-in local host is managed by the Hub')
    if (state.accounts.some(account => account.hostId === id)) throw new HttpError(409, 'Remove this host’s accounts first')
    state.hosts = state.hosts.filter(host => host.id !== id)
    state.nodeKeys = state.nodeKeys.filter(key => key.hostId !== id)
    broker.remove(id)
    await store.save()
    response.status(204).end()
  })

  const VM_JOIN_TTL = 15 * 60_000
  const VM_OP_DEADLINE = 10 * 60_000
  const requireVmCapability = (value: HostNode) => {
    if (!(value.vmEngines ?? []).includes('wsl2')) {
      throw new HttpError(400, '该主机节点版本过旧，未声明 WSL2 虚拟主机能力，请升级节点后重试。')
    }
    return value
  }
  const vmHost = (value: string) => {
    const host = findHost(state.hosts, value)
    if (host.status !== 'online') throw new HttpError(409, '目标主机已离线，请先恢复节点连接。')
    return requireVmCapability(host)
  }
  const vmJoinCredential = async (host: HostNode, name: string) => ({
    token: broker.issueVmJoinToken(host.id, name),
    scriptSha256: await joinLinuxScriptSha256(),
  })
  app.get('/api/hosts/:id/vms', async (request, response) => {
    const host = vmHost(request.params.id)
    const deadlineAt = Date.now() + 15_000
    const pending = broker.requestVm(host.id, requestId => ({ type: 'vm.inspect', requestId }), deadlineAt, { broadcast: false })
    if (!pending) throw new HttpError(409, '目标主机已离线，请先恢复节点连接。')
    const result = await pending.done
    if (!result.env) throw new HttpError(502, result.detail ?? '目标主机未返回 WSL2 环境信息。')
    response.json(result.env)
  })
  app.post('/api/hosts/:id/vms/setup', (request, response) => {
    const host = vmHost(request.params.id)
    const distro = validateInstallDistro(record(request.body ?? {}).distro)
    const deadlineAt = Date.now() + VM_OP_DEADLINE
    const pending = broker.requestVm(host.id, requestId => ({ type: 'vm.setup_wsl', requestId, distro, deadlineAt }), deadlineAt)
    if (!pending) throw new HttpError(409, '目标主机已离线，请先恢复节点连接。')
    response.status(202).json({ hostId: host.id, requestId: pending.requestId })
  })
  app.post('/api/hosts/:id/vms', async (request, response) => {
    const host = vmHost(request.params.id)
    const options = vmCreateOptions(record(request.body))
    const hubUrl = hubEndpoint(request, host)
    // The guest receives a one-time, VM-scoped token instead of the Hub pair token.
    const { token, scriptSha256 } = await vmJoinCredential(host, options.name)
    const deadlineAt = Date.now() + VM_JOIN_TTL
    const pending = broker.requestVm(host.id, requestId => ({ type: 'vm.create', requestId, options, hubUrl, pairToken: token, scriptSha256, deadlineAt }), deadlineAt)
    if (!pending) throw new HttpError(409, '目标主机已离线，请先恢复节点连接。')
    response.status(202).json({ hostId: host.id, requestId: pending.requestId, name: options.name })
  })
  app.post('/api/hosts/:id/vms/:name/start', async (request, response) => {
    const host = vmHost(request.params.id)
    const name = vmName(request.params.name)
    const input = record(request.body ?? {})
    const packs = vmPacks(input.packs)
    const proxyUrl = vmProxyUrl(input.proxyUrl)
    const hubUrl = hubEndpoint(request, host)
    const { token, scriptSha256 } = await vmJoinCredential(host, name)
    const deadlineAt = Date.now() + VM_JOIN_TTL
    const pending = broker.requestVm(host.id, requestId => ({
      type: 'vm.start', requestId, name, packs: packs.length ? packs : undefined, proxyUrl, hubUrl, pairToken: token, scriptSha256, deadlineAt,
    }), deadlineAt)
    if (!pending) throw new HttpError(409, '目标主机已离线，请先恢复节点连接。')
    response.status(202).json({ hostId: host.id, requestId: pending.requestId, name })
  })
  app.post('/api/hosts/:id/vms/:name/stop', (request, response) => {
    const host = vmHost(request.params.id)
    const name = vmName(request.params.name)
    const deadlineAt = Date.now() + VM_OP_DEADLINE
    const pending = broker.requestVm(host.id, requestId => ({ type: 'vm.stop', requestId, name, deadlineAt }), deadlineAt)
    if (!pending) throw new HttpError(409, '目标主机已离线，请先恢复节点连接。')
    response.status(202).json({ hostId: host.id, requestId: pending.requestId, name })
  })
  app.post('/api/hosts/:id/vms/:name/health-check', async (request, response) => {
    const host = vmHost(request.params.id)
    const name = vmName(request.params.name)
    const deadlineAt = Date.now() + 60_000
    const pending = broker.requestVm(host.id, requestId => ({ type: 'vm.health_check', requestId, name, deadlineAt }), deadlineAt)
    if (!pending) throw new HttpError(409, '目标主机已离线，请先恢复节点连接。')
    const result = await pending.done
    if (!result.ok) throw new HttpError(result.detail?.includes('不合法') ? 400 : 502, result.detail ?? '环境体检失败。')
    response.json(result.health ?? { vmName: name, checkedAt: new Date().toISOString(), overall: 'warning', checks: [] })
  })
  app.post('/api/hosts/:id/vms/:name/isolation', (request, response) => {
    const host = vmHost(request.params.id)
    const name = vmName(request.params.name)
    const profile = vmIsolationProfile(record(request.body ?? {}))
    const deadlineAt = Date.now() + VM_OP_DEADLINE
    const pending = broker.requestVm(host.id, requestId => ({ type: 'vm.apply_isolation', requestId, name, profile, deadlineAt }), deadlineAt)
    if (!pending) throw new HttpError(409, '目标主机已离线，请先恢复节点连接。')
    response.status(202).json({ hostId: host.id, requestId: pending.requestId, name })
  })
  app.post('/api/hosts/:id/vms/:name/browser', async (request, response) => {
    const host = vmHost(request.params.id)
    const name = vmName(request.params.name)
    const url = vmBrowserUrl(record(request.body ?? {}).url)
    const deadlineAt = Date.now() + 20_000
    const pending = broker.requestVm(host.id, requestId => ({ type: 'vm.launch_browser', requestId, name, url, deadlineAt }), deadlineAt)
    if (!pending) throw new HttpError(409, '目标主机已离线，请先恢复节点连接。')
    const result = await pending.done
    if (!result.ok || !result.browser?.ok) throw new HttpError(400, result.browser?.detail ?? result.detail ?? '洁净浏览器启动失败。')
    response.json(result.browser)
  })
  app.delete('/api/hosts/:id/vms/:name', (request, response) => {
    const host = vmHost(request.params.id)
    const name = vmName(request.params.name)
    const cleanup = request.query.cleanup === '1'
    const deadlineAt = Date.now() + VM_OP_DEADLINE
    const pending = broker.requestVm(host.id, requestId => ({ type: 'vm.delete', requestId, name, deadlineAt }), deadlineAt, {
      // Guest cleanup settles before the result is cached so both the live frame
      // and GET /api/vm-ops/:requestId carry the exact reason a guest was kept.
      onBeforeFinish: async result => {
        if (!result.ok) return result
        const removal = await broker.completeVmRemoval(host.id, name, cleanup)
        if (!removal.detail) return result
        // The removal reason must survive the broker's 2000-character cap even
        // when the node already returned a near-limit detail.
        const budget = Math.max(0, 1950 - removal.detail.length)
        const kept = result.detail ? result.detail.slice(0, budget) : ''
        return { ...result, detail: kept ? `${removal.detail}（${kept}）` : removal.detail }
      },
    })
    if (!pending) throw new HttpError(409, '目标主机已离线，请先恢复节点连接。')
    response.status(202).json({ hostId: host.id, requestId: pending.requestId, name })
  })
  // Lets a reconnecting UI recover a VM result that completed while it was offline.
  app.get('/api/vm-ops/:requestId', (request, response) => {
    const status = broker.getVmOpStatus(request.params.requestId)
    if (!status) throw new HttpError(404, '虚拟主机操作结果不存在或已过期。')
    if (status.status === 'pending') {
      response.status(202).json({ hostId: status.hostId, pending: true })
      return
    }
    response.json({ hostId: status.hostId, result: status.result })
  })
  app.get('/api/accounts', (_request, response) => response.json(state.accounts.map(publicAccount)))
  app.post('/api/accounts', async (request, response) => {
    const config = accountConfig(record(request.body), state.hosts)
    validateWorkspace(config)
    uniqueAccount(config.name, config.hostId)
    const account: AgentAccount = { ...config, id: randomUUID(), authStatus: 'unknown', createdAt: now() }
    state.accounts.push(account)
    await store.save()
    response.status(201).json(publicAccount(account))
  })
  app.patch('/api/accounts/:id', async (request, response) => {
    const account = findAccount(state.accounts, request.params.id)
    const config = accountConfig(record(request.body), state.hosts, account)
    validateWorkspace(config)
    for (const room of state.rooms) if (room.memberAccountIds.includes(account.id)) validateWorkspace({ ...config, ...room.memberOverrides[account.id] })
    uniqueAccount(config.name, config.hostId, account.id)
    const changed = ['hostId', 'provider', 'useDefaultHome', 'profileDir', 'apiConfig', 'customCliConfig', 'model', 'cwd', 'sandboxMode'] as const
    const changedSession = changed.some(key => JSON.stringify(account[key]) !== JSON.stringify(config[key]))
    if (changedSession && state.rooms.some(room => room.memberAccountIds.includes(account.id) && (room.status !== 'idle' || discussions.busy(room.id)))) {
      throw new HttpError(409, 'Stop discussions using this account before changing its configuration')
    }
    if (changedSession && state.workers.some(worker => worker.accountId === account.id && ['running', 'queued'].includes(worker.status))) {
      throw new HttpError(409, 'Wait for or abort active worker turns before changing this account')
    }
    if (changedSession && accountInPipeline(account.id)) throw new HttpError(409, 'Wait for or abort active pipelines before changing this account')
    const updated: AgentAccount = { ...account, ...config }
    if (changedSession) {
      updated.authStatus = 'unknown'
      delete updated.authDetail
      for (const room of state.rooms) {
        delete room.threadMap[account.id]
        delete room.lastSeenSeqMap[account.id]
      }
      for (const worker of state.workers) if (worker.accountId === account.id) delete worker.threadId
      state.accounts[state.accounts.indexOf(account)] = updated
    } else {
      Object.assign(account, updated)
    }
    await store.save()
    response.json(publicAccount(updated))
  })
  app.delete('/api/accounts/:id', async (request, response) => {
    const account = findAccount(state.accounts, request.params.id)
    if (state.rooms.some(room => room.memberAccountIds.includes(account.id))) throw new HttpError(409, 'Remove this account from its rooms first')
    if (state.workers.some(worker => worker.accountId === account.id && ['running', 'queued'].includes(worker.status))) throw new HttpError(409, 'This account has a running worker')
    if (accountInPipeline(account.id)) throw new HttpError(409, 'This account is assigned to an active pipeline')
    state.accounts = state.accounts.filter(item => item !== account)
    await store.save()
    response.status(204).end()
  })
  for (const [path, operation] of [['check-auth', 'check'], ['login', 'login'], ['logout', 'logout']] as const) {
    app.post(`/api/accounts/:id/${path}`, (request, response) => {
      const account = findAccount(state.accounts, request.params.id)
      const options = operation === 'login' ? loginOptions(request.body) : undefined
      if ((operation === 'logout' || options?.relogin) && !CLI_SESSION_LOGOUT.some(id => id === account.provider)) {
        return badRequest('This provider does not support CLI logout')
      }
      const pending = broker.requestAuth(account, operation, options)
      if (!pending) throw new HttpError(409, 'Account host is offline')
      response.status(202).json({ accountId: account.id, ...pending })
    })
  }

  app.get('/api/rooms', (_request, response) => response.json(state.rooms))
  app.post('/api/rooms', async (request, response) => {
    const config = roomConfig(record(request.body), state.accounts)
    const date = now()
    const room: Room = { ...config, id: randomUUID(), status: 'idle', currentTurn: 0, attachments: [], threadMap: {}, lastSeenSeqMap: {}, createdAt: date, updatedAt: date }
    state.rooms.push(room)
    await store.save()
    discussions.notify(room)
    response.status(201).json(room)
  })
  app.get('/api/rooms/:id', (request, response) => {
    const room = roomById(request.params.id)
    response.json({ ...room, messages: discussions.messages(room.id) })
  })
  app.patch('/api/rooms/:id', async (request, response) => {
    const room = roomById(request.params.id)
    if (room.status !== 'idle' || discussions.busy(room.id)) throw new HttpError(409, 'Stop the discussion before editing the room configuration')
    const config = roomConfig(record(request.body), state.accounts, room)
    for (const id of Object.keys(room.threadMap)) {
      if (!config.memberAccountIds.includes(id) || JSON.stringify(room.memberOverrides[id]) !== JSON.stringify(config.memberOverrides[id])) {
        delete room.threadMap[id]
        delete room.lastSeenSeqMap[id]
      }
    }
    Object.assign(room, config, { updatedAt: now() })
    await store.save()
    discussions.notify(room)
    response.json(room)
  })
  app.delete('/api/rooms/:id', async (request, response) => {
    const room = roomById(request.params.id)
    await discussions.stopForDelete(room)
    state.rooms = state.rooms.filter(item => item !== room)
    state.messages = state.messages.filter(message => message.roomId !== room.id)
    await store.save()
    discussions.notifyRemoved(room.id)
    response.status(204).end()
  })
  app.post('/api/rooms/:id/attachments', async (request, response) => {
    const room = roomById(request.params.id)
    const input = record(request.body)
    const attachment: RoomAttachment = {
      id: randomUUID(), name: text(input.name, 'name', 250), content: text(input.content, 'content', 256_000), createdAt: now(),
    }
    room.attachments.push(attachment)
    room.updatedAt = now()
    await store.save()
    discussions.notify(room)
    response.status(201).json(attachment)
  })
  app.post('/api/rooms/:id/start', (request, response) => {
    const room = roomById(request.params.id)
    const input = record(request.body)
    discussions.start(room, text(input.topic, 'topic', 64_000), optionalText(input.senderName, 'senderName', 150))
    response.status(202).json(room)
  })
  app.post('/api/rooms/:id/interject', (request, response) => {
    const room = roomById(request.params.id)
    const input = record(request.body)
    if (input.interrupt !== undefined && typeof input.interrupt !== 'boolean') return badRequest('interrupt must be a boolean')
    const message = discussions.interject(room, text(input.content ?? input.body, 'content', 64_000), input.interrupt ?? false, optionalText(input.senderName, 'senderName', 150))
    response.status(201).json(message)
  })
  for (const action of ['pause', 'resume', 'abort'] as const) {
    app.post(`/api/rooms/:id/${action}`, (request, response) => {
      const room = roomById(request.params.id)
      discussions[action](room)
      response.json(room)
    })
  }
  app.get('/api/rooms/:id/export', (request, response) => {
    const room = roomById(request.params.id)
    response.type('text/markdown').send(exportRoom(room, discussions.messages(room.id)))
  })

  app.post('/api/workers/start', (request, response) => {
    const input = record(request.body)
    const host = input.hostId ?? input.host ?? input.on
    const account = findAccount(state.accounts, text(input.accountId ?? input.account, 'account'), host === undefined ? undefined : findHost(state.hosts, text(host, 'host')))
    const overrides = placement(input)
    validateWorkspace({ ...account, ...overrides })
    const worker = workers.start(account, text(input.spec, 'spec', 64_000), overrides)
    response.status(202).json(worker)
  })
  app.get('/api/workers', (_request, response) => response.json(state.workers))
  app.get('/api/workers/:id', (request, response) => response.json(workerById(request.params.id)))
  app.post('/api/workers/:id/send', (request, response) => {
    const input = record(request.body)
    response.status(202).json(workers.send(workerById(request.params.id), text(input.body ?? input.content, 'body', 64_000)))
  })
  app.post('/api/workers/:id/abort', (request, response) => response.json(workers.abort(workerById(request.params.id))))

  const presetById = (id: string) => {
    const preset = state.presets.find(item => item.id === id)
    if (!preset) throw new HttpError(404, 'Pipeline preset not found')
    return preset
  }
  const pipelineById = (id: string) => {
    const pipeline = state.pipelines.find(item => item.id === id)
    if (!pipeline) throw new HttpError(404, 'Pipeline not found')
    return pipeline
  }
  const requireUniquePreset = (name: string, except?: string) => {
    if (state.presets.some(item => item.id !== except && item.name.toLowerCase() === name.toLowerCase())) {
      throw new HttpError(409, 'A pipeline preset with this name already exists')
    }
  }
  app.get('/api/presets', (_request, response) => response.json(state.presets))
  app.post('/api/presets', async (request, response) => {
    const input = record(request.body)
    const name = text(input.name, 'name', 150).trim()
    requireUniquePreset(name)
    const date = now()
    const preset: PipelinePreset = { ...pipelineConfig(input, state.accounts), id: randomUUID(), name, createdAt: date, updatedAt: date }
    state.presets.push(preset)
    push({ type: 'preset.updated', preset })
    await store.save()
    response.status(201).json(preset)
  })
  app.patch('/api/presets/:id', async (request, response) => {
    const preset = presetById(request.params.id)
    const input = record(request.body)
    const name = text(input.name ?? preset.name, 'name', 150).trim()
    requireUniquePreset(name, preset.id)
    Object.assign(preset, pipelineConfig(input, state.accounts, preset), { name, updatedAt: now() })
    push({ type: 'preset.updated', preset })
    await store.save()
    response.json(preset)
  })
  app.delete('/api/presets/:id', async (request, response) => {
    const { id } = presetById(request.params.id)
    state.presets = state.presets.filter(item => item.id !== id)
    push({ type: 'preset.removed', presetId: id })
    await store.save()
    response.status(204).end()
  })

  app.get('/api/pipelines', (_request, response) => response.json(state.pipelines))
  app.post('/api/pipelines', async (request, response) => {
    const input = record(request.body)
    const presetId = optionalText(input.presetId, 'presetId', 150)
    const preset = presetId ? presetById(presetId) : undefined
    const config = pipelineConfig(input, state.accounts, preset)
    const date = now()
    const rawFiles = input.attachments ?? []
    if (!Array.isArray(rawFiles) || rawFiles.length > 16) return badRequest('Supply up to 16 attachments')
    const MAX_PIPELINE_ATTACHMENTS_TOTAL = 256_000
    let attachmentTotal = 0
    const attachments: RoomAttachment[] = rawFiles.map(value => {
      const file = record(value, 'attachment')
      const name = text(file.name, 'attachment name', 250).trim()
      const content = text(file.content, 'attachment content', 64_000)
      attachmentTotal += `### ${name}\n${content}`.length
      if (attachmentTotal > MAX_PIPELINE_ATTACHMENTS_TOTAL) return badRequest(`附件总长度超过 256,000 字符上限，超限附件：${name}`)
      return { id: randomUUID(), name, content, createdAt: date }
    })
    const title = pipelineTitle(input, preset, date)
    const goal = pipelineGoal(input)
    const pipeline: PipelineRun = {
      ...config, id: randomUUID(), title, goal, presetId,
      activeExecutorIndex: 0, reworkCount: 0, status: 'idle', attachments, steps: [], createdAt: date, updatedAt: date,
    }
    state.pipelines.unshift(pipeline)
    if (goal) {
      try { pipelines.start(pipeline) } catch (error) {
        state.pipelines = state.pipelines.filter(item => item !== pipeline)
        throw error
      }
    } else {
      push({ type: 'pipeline.updated', pipeline })
    }
    await store.save()
    response.status(201).json(pipeline)
  })
  app.get('/api/pipelines/:id', (request, response) => response.json(pipelineById(request.params.id)))
  app.post('/api/pipelines/:id/chat', async (request, response) => {
    const pipeline = pipelineById(request.params.id)
    const input = record(request.body)
    pipelines.chat(pipeline, text(input.content, 'content', 64_000))
    await store.save()
    response.json(pipeline)
  })
  app.delete('/api/pipelines/:id', async (request, response) => {
    const { id } = pipelineById(request.params.id)
    if (pipelines.busy(id)) throw new HttpError(409, 'Running pipelines cannot be deleted')
    state.pipelines = state.pipelines.filter(item => item.id !== id)
    push({ type: 'pipeline.removed', pipelineId: id })
    await store.save()
    response.status(204).end()
  })
  for (const action of ['approve', 'interject', 'rework', 'pass', 'abort'] as const) {
    app.post(`/api/pipelines/:id/${action}`, async (request, response) => {
      const pipeline = pipelineById(request.params.id)
      const input = record(request.body ?? {})
      switch (action) {
        case 'approve': pipelines.approve(pipeline, optionalText(input.note, 'note', 64_000)); break
        case 'interject': pipelines.interject(pipeline, text(input.content, 'content', 64_000)); break
        case 'rework': {
          const target = input.target ?? 'execute'
          if (target !== 'execute' && target !== 'plan') return badRequest('rework target must be plan or execute')
          pipelines.rework(pipeline, target, text(input.content ?? input.note, 'content', 64_000))
          break
        }
        case 'pass': pipelines.pass(pipeline, optionalText(input.note, 'note', 64_000)); break
        case 'abort': pipelines.abort(pipeline); break
      }
      await store.save()
      response.json(pipeline)
    })
  }
  app.get('/api/pipelines/:id/export', (request, response) => response.type('text/markdown').send(exportPipeline(pipelineById(request.params.id))))
  app.get('/api/update/status', (_request, response) => response.json(updater.status()))
  app.post('/api/update/check', async (request, response) => {
    const input = record(request.body ?? {})
    const force = input.force === true || input.force === 'true'
    const rawRepo = input.repo
    const repo = typeof rawRepo === 'string' && rawRepo.trim() ? rawRepo.trim() : undefined
    response.json(await updater.check({ force, repo }))
  })
  app.post('/api/update/download', (_request, response) => response.status(202).json(updater.startDownload()))
}
