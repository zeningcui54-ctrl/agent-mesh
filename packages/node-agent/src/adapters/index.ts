import type { ProviderId } from '@agent-mesh/shared'
import type { Adapter } from './adapter.js'
import { AntigravityAdapter } from './antigravity.js'
import { CodeBuddyAdapter } from './codebuddy.js'
import { CodexAdapter } from './codex.js'
import { CopilotAdapter } from './copilot.js'
import { CursorAdapter } from './cursor.js'
import { CustomCliAdapter } from './custom-cli.js'
import { GeminiAdapter } from './gemini.js'
import { KimiAdapter } from './kimi.js'
import { OpenAiCompatAdapter } from './openai-compat.js'
import { OpenCodeAdapter } from './opencode.js'
import { QwenAdapter } from './qwen.js'

export type Adapters = ReadonlyMap<ProviderId, Adapter>

export function createAdapters(): Adapters {
  const adapters = [
    new CodexAdapter(),
    new AntigravityAdapter(),
    new GeminiAdapter(),
    new OpenCodeAdapter(),
    new CodeBuddyAdapter(),
    new QwenAdapter(),
    new KimiAdapter(),
    new CopilotAdapter(),
    new CursorAdapter(),
    new OpenAiCompatAdapter(),
    new CustomCliAdapter(),
  ]
  return new Map(adapters.map(adapter => [adapter.provider, adapter]))
}

export { CodexAdapter, codexAccountLabel } from './codex.js'
export { AntigravityAdapter, agyStream } from './antigravity.js'
export { CursorAdapter } from './cursor.js'
export { CodeBuddyAdapter } from './codebuddy.js'
export { OPENAI_COMPAT_PRESETS } from './openai-compat.js'
export { installProviderCli, INSTALLABLE_PROVIDERS, type ProviderInstallSpec } from './installer.js'
export type { Adapter } from './adapter.js'
