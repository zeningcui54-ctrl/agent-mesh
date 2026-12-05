const errorMessages: Array<[RegExp, string]> = [
  [/invalid json|must be an object/i, '请求格式无效，请检查输入。'],
  [/body too large/i, '内容太大，请缩短内容后重试。'],
  [/must be a valid IPv4/i, '请输入有效的 IPv4、IPv6 地址或主机名。'],
  [/requires? cwd/i, '工作区可写模式需要填写目标主机上的工作目录。'],
  [/isolated accounts require profiledir/i, '隔离账号需要填写槽位目录。'],
  [/account host is offline|node is offline/i, '账号所在主机离线，请先接入节点。'],
  [/already exists on this host/i, '该主机上已有同名账号。'],
  [/remove this host.*accounts/i, '请先删除此主机上的账号。'],
  [/remove this account from/i, '请先将该账号从讨论室移除。'],
  [/running worker|active worker turns|active turn/i, '任务正在执行，请等待结束或先中止。'],
  [/stop discussions|stop the discussion|already running, paused/i, '请先结束当前讨论，再进行此操作。'],
  [/only a running room/i, '只有运行中的讨论可以暂停。'],
  [/only a paused room/i, '只有已暂停的讨论可以继续。'],
  [/moderator must/i, '主持人必须是讨论室成员。'],
  [/invalid room mode/i, '请选择有效的讨论模式。'],
  [/supply between.*room members/i, '请选择至少一名讨论室成员。'],
  [/account not found|host not found|room not found|worker not found/i, '该记录已不存在，请刷新后重试。'],
  [/turn timed out/i, '本轮执行超时。'],
  [/node disconnected/i, '节点连接中断。'],
  [/authentication request timed out/i, '授权请求超时，请重试。'],
  [/hub restarted/i, 'Hub 已重启。'],
]

export class ApiError extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}

export function translateDetail(detail?: string, fallback = '') {
  if (!detail) return fallback
  return errorMessages.find(([pattern]) => pattern.test(detail))?.[1] ?? detail
}

export async function request<T>(token: string, path: string, options: { method?: string; body?: unknown; text?: boolean; signal?: AbortSignal } = {}): Promise<T> {
  const headers = new Headers()
  if (token) headers.set('Authorization', `Bearer ${token}`)
  if (options.body !== undefined) headers.set('Content-Type', 'application/json')
  const timeout = AbortSignal.timeout(15_000)
  const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout
  let response: Response
  try {
    response = await fetch(path, { method: options.method ?? 'GET', headers, body: options.body === undefined ? undefined : JSON.stringify(options.body), signal, cache: 'no-store' })
  } catch (error) {
    if (options.signal?.aborted) throw error
    throw new ApiError(0, timeout.aborted ? '请求超时，请稍后重试。' : '无法连接 Hub，请检查 Hub 是否正在运行。')
  }
  if (!response.ok) {
    const detail = await response.json().then(value => typeof value?.error === 'string' ? value.error : '').catch(() => '')
    if (response.status === 401) throw new ApiError(401, 'Hub 拒绝访问，请填写有效的管理员令牌。')
    const known = errorMessages.find(([pattern]) => pattern.test(detail))?.[1]
    const localized = detail && /[\u4e00-\u9fff]/u.test(detail) ? detail : undefined
    const fallback = response.status === 404 ? '该记录已不存在，请刷新后重试。'
      : response.status === 409 ? '当前状态无法执行此操作，请刷新后重试。'
      : response.status === 400 ? '请求被拒绝，请检查必填项、格式和长度。'
      : response.status === 413 ? '内容太大，请缩短内容后重试。' : `Hub 请求失败（${response.status}）。`
    throw new ApiError(response.status, known ?? localized ?? fallback)
  }
  if (response.status === 204) return undefined as T
  if (options.text) return await response.text() as T
  return await response.json().catch(() => { throw new ApiError(502, 'Hub 返回了无法读取的数据，请重试。') }) as T
}
