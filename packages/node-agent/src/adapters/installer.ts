import type { InstallResult, ProviderId } from '@agent-mesh/shared'
import { spawnCli } from '../spawn-cli.js'

export interface ProviderInstallSpec {
  provider: ProviderId
  command: string
  args: string[]
  display: string
}

// Strictly allowlisted official CLI installers.
export const INSTALLABLE_PROVIDERS: Readonly<Partial<Record<ProviderId, ProviderInstallSpec>>> = {
  codex: { provider: 'codex', command: 'npm', args: ['install', '-g', '@openai/codex'], display: 'npm install -g @openai/codex' },
  opencode: { provider: 'opencode', command: 'npm', args: ['install', '-g', 'opencode-ai'], display: 'npm install -g opencode-ai' },
  codebuddy: { provider: 'codebuddy', command: 'npm', args: ['install', '-g', '@tencent-ai/codebuddy-code'], display: 'npm install -g @tencent-ai/codebuddy-code' },
  gemini: { provider: 'gemini', command: 'npm', args: ['install', '-g', '@google/gemini-cli'], display: 'npm install -g @google/gemini-cli' },
  qwen: { provider: 'qwen', command: 'npm', args: ['install', '-g', '@qwen-code/qwen-code'], display: 'npm install -g @qwen-code/qwen-code' },
  copilot: { provider: 'copilot', command: 'npm', args: ['install', '-g', '@github/copilot'], display: 'npm install -g @github/copilot' },
  kimi: { provider: 'kimi', command: 'uv', args: ['tool', 'install', '--python', '3.13', 'kimi-cli==0.88'], display: 'uv tool install --python 3.13 kimi-cli==0.88' },
}

export async function installProviderCli(provider: ProviderId, emit: (message: string) => void, signal?: AbortSignal): Promise<InstallResult> {
  const spec = INSTALLABLE_PROVIDERS[provider]
  if (!spec) {
    const detail = provider === 'cursor'
      ? 'Cursor CLI 请在目标主机终端运行官方安装脚本后刷新检测（不支持自动静默安装）。'
      : '该厂商无需远程安装 CLI。'
    emit(detail)
    return { ok: false, detail }
  }
  emit(`开始执行安装命令：${spec.display}`)
  try {
    const result = await spawnCli(spec.command, spec.args, {
      signal,
      stdout: line => { if (line.trim()) emit(line) },
      stderr: line => { if (line.trim()) emit(line) },
    })
    if (result.code === 0) {
      emit(`${provider} CLI 安装完成，正在重新探测版本与登录态…`)
      return { ok: true, detail: `${spec.display} 安装成功` }
    }
    const detail = result.stderr.trim() || result.stdout.trim() || `安装命令退出码 ${result.code}`
    emit(`安装失败：${detail}`)
    return { ok: false, detail }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    emit(`安装异常：${detail}`)
    return { ok: false, detail }
  }
}
