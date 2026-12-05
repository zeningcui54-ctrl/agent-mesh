import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { matchesOAuthCallback, OAUTH_BODY_LIMIT, type OAuthCallback, type OAuthRelayRequest, type OAuthRelayResponse } from '@agent-mesh/shared'

type BrowserRequest = Pick<OAuthRelayRequest, 'method' | 'path' | 'headers' | 'bodyBase64'>

const responseHeaders = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; frame-ancestors 'none'",
}

function fail(response: ServerResponse, status: number, message: string) {
  response.writeHead(status, { ...responseHeaders, 'Content-Type': 'text/plain; charset=utf-8', Connection: 'close' }).end(message)
}

async function readBody(request: IncomingMessage) {
  const chunks: Buffer[] = []
  let size = 0
  // Leave the socket available for the 413 response when the limit is reached.
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > OAUTH_BODY_LIMIT) return
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, size)
}

export function openOAuthRelay(callback: OAuthCallback, forward: (request: BrowserRequest) => Promise<OAuthRelayResponse>) {
  let inFlight = false
  let closed = false
  const handle = async (request: IncomingMessage, response: ServerResponse) => {
    const method = request.method ?? ''
    const path = request.url ?? ''
    const host = request.headers.host?.toLowerCase()
    if (host !== `localhost:${callback.port}` && host !== `127.0.0.1:${callback.port}`) return fail(response, 400, 'Invalid callback host')
    if (closed || inFlight) return fail(response, 409, 'Callback is no longer available')
    if ((method !== 'GET' && method !== 'POST') || path.split('?')[0] !== callback.callbackPath) return fail(response, 404, 'Unknown callback path')
    if (Number(request.headers['content-length']) > OAUTH_BODY_LIMIT) return fail(response, 413, 'Callback body is too large')

    inFlight = true
    try {
      const body = await readBody(request)
      if (!body) return fail(response, 413, 'Callback body is too large')
      const contentType = request.headers['content-type']
      if ((method === 'GET' && body.length) || !matchesOAuthCallback(callback, method, path, contentType, body.toString('utf8'))) {
        return fail(response, 400, 'Invalid callback request')
      }
      if (closed) return fail(response, 410, 'Callback is no longer available')
      const remote = await forward({
        method, path, headers: typeof contentType === 'string' && method === 'POST' ? { 'content-type': contentType } : {},
        bodyBase64: body.length ? body.toString('base64') : undefined,
      })
      if (remote.error || !Number.isInteger(remote.status) || remote.status < 200 || remote.status > 599 ||
        typeof remote.bodyBase64 !== 'string' || remote.bodyBase64.length > Math.ceil(OAUTH_BODY_LIMIT / 3) * 4) {
        return fail(response, 502, 'Remote callback could not be completed')
      }
      const payload = Buffer.from(remote.bodyBase64, 'base64')
      if (payload.length > OAUTH_BODY_LIMIT) return fail(response, 502, 'Remote callback response is too large')
      const content = remote.headers?.['content-type']
      const type = typeof content === 'string' && /^(?:text\/(?:html|plain)|application\/json)(?:;\s*charset=[a-z0-9_-]+)?$/iu.test(content)
        ? content : 'text/plain; charset=utf-8'
      // Provider HTML is displayed as a document with no active scripts or network access.
      response.writeHead(remote.status, { ...responseHeaders, 'Content-Type': type, Connection: 'close' }).end(payload)
    } catch {
      if (!response.headersSent && !response.destroyed) fail(response, 502, 'Remote callback could not be completed')
    } finally {
      inFlight = false
    }
  }
  const server = createServer({ maxHeaderSize: 32 * 1024, headersTimeout: 10_000, requestTimeout: 10_000, keepAliveTimeout: 1000 },
    (request, response) => { void handle(request, response) })
  server.setTimeout(12_000, socket => socket.destroy())
  return new Promise<() => void>((resolve, reject) => {
    server.on('error', reject)
    server.listen(callback.port, '127.0.0.1', () => resolve(() => {
      if (closed) return
      closed = true
      server.close()
      server.closeIdleConnections()
    }))
  })
}
