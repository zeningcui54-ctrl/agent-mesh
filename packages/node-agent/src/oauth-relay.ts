import { matchesOAuthCallback, OAUTH_BODY_LIMIT, type OAuthCallback, type OAuthRelayRequest, type OAuthRelayResponse } from '@agent-mesh/shared'

export function oauthRelayError(relayId: string, status: number, error: string): OAuthRelayResponse {
  return { type: 'oauth.relay_response', relayId, status, headers: {}, bodyBase64: '', error }
}

export async function proxyOAuthCallback(frame: OAuthRelayRequest, callback: OAuthCallback | undefined, signal?: AbortSignal): Promise<OAuthRelayResponse> {
  const { relayId, method, path, port } = frame
  if (!callback || port !== callback.port || signal?.aborted) return oauthRelayError(relayId, 403, 'Callback session or port was not registered')
  const contentType = frame.headers?.['content-type']
  const rawBody = frame.bodyBase64 ?? ''
  if (typeof path !== 'string' || typeof rawBody !== 'string' || rawBody.length > Math.ceil(OAUTH_BODY_LIMIT / 3) * 4 ||
      (contentType !== undefined && (typeof contentType !== 'string' || contentType.length > 128 || /[\r\n]/u.test(contentType)))) {
    return oauthRelayError(relayId, 400, 'Invalid callback request')
  }
  const body = Buffer.from(rawBody, 'base64')
  if (body.length > OAUTH_BODY_LIMIT || (method === 'GET' && body.length) ||
      !matchesOAuthCallback(callback, method, path, contentType, body.toString('utf8'))) {
    return oauthRelayError(relayId, 403, 'Callback path or authorization state did not match')
  }
  try {
    const localTimeout = AbortSignal.timeout(10_000)
    const response = await fetch(`http://127.0.0.1:${callback.port}${path}`, {
      method, redirect: 'manual', signal: signal ? AbortSignal.any([signal, localTimeout]) : localTimeout,
      headers: contentType && method === 'POST' ? { 'Content-Type': contentType } : {},
      body: method === 'POST' ? new Uint8Array(body) : undefined,
    })
    const chunks: Buffer[] = []
    let size = 0
    if (response.body) {
      const reader = response.body.getReader()
      try {
        for (;;) {
          const { value, done } = await reader.read()
          if (done) break
          size += value.byteLength
          if (size > OAUTH_BODY_LIMIT) {
            await reader.cancel()
            return oauthRelayError(relayId, 502, 'Remote callback response is too large')
          }
          chunks.push(Buffer.from(value))
        }
      } finally { reader.releaseLock() }
    }
    const type = response.headers.get('content-type')
    return { type: 'oauth.relay_response', relayId, status: response.status, headers: type ? { 'content-type': type } : {},
      bodyBase64: Buffer.concat(chunks, size).toString('base64') }
  } catch {
    // Callback URLs contain one-time codes. Never log a request or raw network error here.
    return oauthRelayError(relayId, 502, 'The CLI callback did not respond')
  }
}
