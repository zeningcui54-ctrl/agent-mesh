import type { AgentAccount, AuthResult, DetectedProvider, TurnRequest, TurnResult } from '@agent-mesh/shared'
import { AbortableAdapter, type LoginEmitter, type TurnEmitter } from './adapter.js'
import { fetchOpenAiModels } from './model-discovery.js'

export const OPENAI_COMPAT_PRESETS = {
  deepseek: { baseUrl: 'https://api.deepseek.com/v1', apiKeyEnv: 'DEEPSEEK_API_KEY' },
  glm: { baseUrl: 'https://open.bigmodel.cn/api/paas/v4', apiKeyEnv: 'ZHIPUAI_API_KEY' },
  kimi: { baseUrl: 'https://api.moonshot.cn/v1', apiKeyEnv: 'MOONSHOT_API_KEY' },
  qwen: { baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', apiKeyEnv: 'DASHSCOPE_API_KEY' },
  doubao: { baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', apiKeyEnv: 'ARK_API_KEY' },
  ollama: { baseUrl: 'http://127.0.0.1:11434/v1' },
} as const

function apiKey(account: AgentAccount) {
  const config = account.apiConfig
  return config?.apiKey || (config?.apiKeyEnv ? process.env[config.apiKeyEnv] : undefined)
}

interface CompletionDelta {
  error?: { message?: string }
  choices?: { index?: number; delta?: { content?: string; reasoning_content?: string; reasoning?: string } }[]
}

export class OpenAiCompatAdapter extends AbortableAdapter {
  readonly provider = 'openai-compat'

  async detect(): Promise<DetectedProvider> { return { provider: this.provider, installed: true, detail: 'Built-in HTTP SSE client' } }

  async checkAuth(account: AgentAccount): Promise<AuthResult> {
    const config = account.apiConfig
    if (!config?.baseUrl) return { status: 'not_logged_in', detail: 'Configure apiConfig.baseUrl' }
    const key = apiKey(account)
    // Discover models only with a resolvable credential, or for endpoints that
    // intentionally run unauthenticated such as a local Ollama server.
    const models = key || !config.apiKeyEnv ? await fetchOpenAiModels(config.baseUrl, key) : undefined
    const discovered = models?.length ? { availableModels: models } : {}
    if (key) return { status: 'api_key_ready', ...discovered }
    if (config.apiKeyEnv) return { status: 'not_logged_in', detail: `Set ${config.apiKeyEnv} on the node` }
    return { status: 'unknown', detail: 'No API key configured; unauthenticated endpoints such as local Ollama are supported', ...discovered }
  }

  async startLogin(account: AgentAccount, emit: LoginEmitter) {
    const result = await this.checkAuth(account)
    if (result.detail) emit({ type: 'progress', message: result.detail })
    return result
  }

  protected async run(request: TurnRequest, emit: TurnEmitter, signal: AbortSignal): Promise<TurnResult> {
    const { account } = request
    if (!account.apiConfig?.baseUrl || !account.model) throw new Error('OpenAI-compatible accounts require baseUrl and model')
    const url = new URL(account.apiConfig.baseUrl)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Invalid API base URL')
    url.pathname = `${url.pathname.replace(/\/+$/u, '')}/chat/completions`
    const key = apiKey(account)
    if (!key && account.apiConfig.apiKeyEnv) throw new Error(`API key environment variable ${account.apiConfig.apiKeyEnv} is unset`)
    const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'text/event-stream' }
    if (key) headers.Authorization = `Bearer ${key}`
    const response = await fetch(url, {
      method: 'POST', headers, signal, redirect: 'error',
      body: JSON.stringify({ model: account.model, stream: true, messages: [{ role: 'user', content: request.fallbackPrompt ?? request.prompt }] }),
    })
    if (!response.ok || !response.body) {
      await response.body?.cancel()
      throw new Error(`Completion request failed with HTTP ${response.status}`)
    }
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let pending = ''
    let fields: string[] = []
    let content = ''
    let reasoning = ''
    let done = false
    const flushReasoning = () => {
      if (!reasoning) return
      const chunk = reasoning
      reasoning = ''
      emit({ type: 'log', message: `思考：${chunk}` })
    }
    const dispatch = () => {
      const value = fields.join('\n')
      fields = []
      if (!value) return
      if (value === '[DONE]') { done = true; return }
      const frame: CompletionDelta = JSON.parse(value)
      if (frame.error) throw new Error(frame.error.message || 'Completion stream returned an error')
      const delta = frame.choices?.find(choice => (choice.index ?? 0) === 0)?.delta
      const thought = typeof delta?.reasoning_content === 'string' && delta.reasoning_content
        ? delta.reasoning_content : delta?.reasoning
      if (typeof thought === 'string' && thought) {
        reasoning += thought
        if (reasoning.length >= 120 || /[\r\n]/u.test(thought)) flushReasoning()
      }
      const text = delta?.content
      if (typeof text === 'string' && text) {
        flushReasoning()
        content += text
        emit({ type: 'text', delta: text })
      }
    }
    const line = (value: string) => {
      if (!value) dispatch()
      else if (value.startsWith('data:')) fields.push(value.slice(5).replace(/^ /u, ''))
    }
    try {
      while (!done) {
        const chunk = await reader.read()
        if (chunk.done) break
        const lines = (pending + decoder.decode(chunk.value, { stream: true })).split(/\r?\n/u)
        pending = lines.pop() ?? ''
        for (const value of lines) {
          line(value)
          if (done) break
        }
      }
      if (!done) {
        line(pending + decoder.decode())
        dispatch()
      }
      flushReasoning()
      return { status: 'completed', content }
    } finally {
      await reader.cancel().catch(() => {})
      reader.releaseLock()
    }
  }
}
