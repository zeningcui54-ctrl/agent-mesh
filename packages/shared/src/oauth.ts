export const OAUTH_BODY_LIMIT = 256 * 1024

export interface OAuthCallback {
  url: string
  port: number
  callbackPath: string
  state?: string
}

export interface OAuthRelayRequest {
  type: 'oauth.relay_request'
  relayId: string
  requestId: string
  port: number
  method: string
  path: string
  headers: Record<string, string>
  bodyBase64?: string
}

export interface OAuthRelayResponse {
  type: 'oauth.relay_response'
  relayId: string
  status: number
  headers: Record<string, string>
  bodyBase64: string
  error?: string
}

export function parseOAuthCallback(value: string): OAuthCallback | undefined {
  if (typeof value !== 'string' || value.length > 8192) return
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' || url.username || url.password || url.hash || url.searchParams.getAll('redirect_uri').length !== 1) return
    if (['access_token', 'refresh_token', 'id_token', 'client_secret', 'code'].some(key => url.searchParams.has(key))) return
    const redirect = url.searchParams.get('redirect_uri')!
    if (!/^http:\/\/(?:localhost|127\.0\.0\.1):[1-9]\d{3,4}(?:[/?]|$)/iu.test(redirect)) return
    const target = new URL(redirect)
    const port = Number(target.port)
    if (port < 1024 || port > 65535 || target.hash || target.username || target.password || !safePath(target.pathname)) return
    return { url: url.href, port, callbackPath: target.pathname, state: url.searchParams.get('state') ?? undefined }
  } catch { return }
}

function safePath(value: string) {
  return value.startsWith('/') && !value.startsWith('//') && !/[\\#\u0000-\u0020\u007f]/u.test(value)
}

export function matchesOAuthCallback(callback: OAuthCallback, method: string, path: string, contentType?: string, form = '') {
  if ((method !== 'GET' && method !== 'POST') || !safePath(path) || path.length > 16_384 || path.split('?')[0] !== callback.callbackPath) return false
  if (method === 'POST' && !/^application\/x-www-form-urlencoded(?:\s*;|$)/iu.test(contentType ?? '')) return false
  if (!callback.state) return true
  const query = new URLSearchParams(path.includes('?') ? path.slice(path.indexOf('?') + 1) : '')
  const states = method === 'POST' ? [...query.getAll('state'), ...new URLSearchParams(form).getAll('state')] : query.getAll('state')
  return states.length === 1 && states[0] === callback.state
}

export const CLI_SESSION_LOGOUT = ['codex', 'opencode', 'copilot', 'cursor'] as const
