import { readFile } from 'node:fs/promises'

type JsonRecord = Record<string, unknown>

export function jsonRecord(value: unknown): JsonRecord | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonRecord : undefined
}

export async function readJsonFile(path: string): Promise<JsonRecord | undefined> {
  try {
    return jsonRecord(JSON.parse(await readFile(path, 'utf8')))
  } catch {
    return undefined
  }
}

/** Collapse whitespace and cap a public identity string; never accept objects or tokens. */
export function safeIdentity(value: unknown, maxLength = 120): string | undefined {
  if (typeof value !== 'string') return undefined
  const text = value.replace(/\s+/gu, ' ').trim()
  return text ? text.slice(0, maxLength) : undefined
}

/** Decode only the JWT payload segment. Callers read public claims and never log the token. */
export function jwtClaims(token: unknown): JsonRecord | undefined {
  if (typeof token !== 'string') return undefined
  const segment = token.split('.')[1]
  if (!segment) return undefined
  try {
    return jsonRecord(JSON.parse(Buffer.from(segment, 'base64url').toString('utf8')))
  } catch {
    return undefined
  }
}

export function formatPlan(value: unknown): string | undefined {
  const plan = safeIdentity(value, 40)
  if (!plan) return undefined
  const known: Record<string, string> = {
    plus: 'Plus', pro: 'Pro', free: 'Free', team: 'Team', business: 'Business', enterprise: 'Enterprise', edu: 'Edu',
  }
  return known[plan.toLowerCase()] ?? `${plan[0]!.toUpperCase()}${plan.slice(1)}`
}

export function joinLabel(...parts: Array<string | undefined>): string | undefined {
  const text = parts.filter(Boolean).join(' · ')
  return text || undefined
}
