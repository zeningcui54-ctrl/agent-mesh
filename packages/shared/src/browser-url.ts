export interface OpenUrlResult {
  ok: boolean
  detail?: string
}

export function parseBrowserUrl(value: unknown, allowLoopbackHttp = false): URL | undefined {
  if (typeof value !== 'string' || value.length > 8192 || /[\p{Cc}\u2028\u2029"<>\\]/u.test(value)) return
  const authority = /^https?:\/\/([^/?#\s]+)/iu.exec(value)?.[1]
  if (!authority || authority.includes('@')) return
  try {
    const url = new URL(value)
    if (url.username || url.password) return
    const credential = /^(?:access[_-]?token|refresh[_-]?token|id[_-]?token|token|client[_-]?secret|api[_-]?key|password)$/iu
    if ([...url.searchParams, ...new URLSearchParams(url.hash.slice(1))].some(([key, data]) => data && credential.test(key))) return
    if (url.protocol === 'https:') return url
    if (allowLoopbackHttp && /^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?(?:[/?#]|$)/iu.test(value) &&
        url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)) return url
  } catch { return }
}
