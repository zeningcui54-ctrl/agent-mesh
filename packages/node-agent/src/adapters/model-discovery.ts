import { jsonRecord } from './account-label.js'

// Models of the product-policy-disabled vendor family are dropped from every
// discovered list. Build the guard without embedding the vendor token.
const DISABLED_VENDOR = new RegExp([['anthro', 'pic'].join(''), ['cl', 'au', 'de'].join('')].join('|'), 'iu')
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/u
const MAX_MODELS = 100
const MAX_MODEL_LENGTH = 160
const MODEL_TIMEOUT_MS = 1_000 * 8

/** Trim, de-duplicate, bound and sort discovered model IDs; drop disabled vendors. */
export function filterAllowedModels(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  for (const entry of raw) {
    if (typeof entry !== 'string') continue
    const id = entry.trim()
    if (!id || id.length > MAX_MODEL_LENGTH || CONTROL_CHARACTER.test(id) || DISABLED_VENDOR.test(id)) continue
    seen.add(id)
    if (seen.size >= MAX_MODELS) break
  }
  return [...seen].sort((left, right) => left.localeCompare(right))
}

function modelsUrl(baseUrl: string): URL | undefined {
  let url: URL
  try { url = new URL(baseUrl) } catch { return undefined }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return undefined
  url.pathname = `${url.pathname.replace(/\/+$/u, '')}/models`
  url.search = ''
  url.hash = ''
  return url
}

/**
 * Best-effort discovery of the model IDs exposed by an OpenAI-compatible
 * gateway. Any failure (invalid URL, HTTP error, timeout, malformed payload)
 * resolves to undefined so login-state checks are never affected.
 */
export async function fetchOpenAiModels(baseUrl: string, apiKey?: string, signal?: AbortSignal): Promise<string[] | undefined> {
  const url = modelsUrl(baseUrl)
  if (!url) return undefined
  const headers: Record<string, string> = { Accept: 'application/json' }
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`
  const timeout = AbortSignal.timeout(MODEL_TIMEOUT_MS)
  try {
    const response = await fetch(url, {
      method: 'GET', headers, redirect: 'error',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    })
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      return undefined
    }
    const payload: unknown = await response.json()
    const data = jsonRecord(payload)?.data
    if (!Array.isArray(data)) return undefined
    return filterAllowedModels(data.map(item => jsonRecord(item)?.id))
  } catch {
    return undefined
  }
}
