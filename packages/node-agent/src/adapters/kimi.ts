import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import type { AgentAccount, LoginOptions, TurnRequest } from '@agent-mesh/shared'
import { safeIdentity } from './account-label.js'
import { credentialFile, keyStatus, slotEnv, StructuredCliAdapter } from './structured-cli.js'
import type { LoginEmitter, TurnEmitter } from './adapter.js'

/** Read only public identity keys from config.toml; credential files are never opened. */
async function kimiIdentity(roots: string[]) {
  for (const root of roots) {
    const config = await readFile(join(root, 'config.toml'), 'utf8').catch(() => '')
    const email = /^\s*(?:email|username|account)\s*=\s*["']([^"']{3,100})["']/imu.exec(config)?.[1]
    const label = safeIdentity(email, 100)
    if (label) return label
  }
  return undefined
}

const keys = ['KIMI_API_KEY', 'MOONSHOT_API_KEY', 'KIMI_MODEL_API_KEY']

const workspaceTools = `from kimi_cli.soul.agent import BuiltinSystemPromptArgs
from kimi_cli.soul.approval import Approval
from kimi_cli.tools.file import StrReplaceFile, WriteFile
from kimi_cli.utils.path import is_within_directory
from kosong.tooling import ToolError

class WorkspacePaths:
    async def _validate_path(self, path):
        if not is_within_directory(path.canonical(), self._work_dir):
            return ToolError(message="Writes must stay inside the working directory.", brief="Outside workspace")
        return await super()._validate_path(path)

class WorkspaceWriteFile(WorkspacePaths, WriteFile):
    def __init__(self, builtin_args: BuiltinSystemPromptArgs, approval: Approval):
        super().__init__(builtin_args, approval)

class WorkspaceStrReplaceFile(WorkspacePaths, StrReplaceFile):
    def __init__(self, builtin_args: BuiltinSystemPromptArgs, approval: Approval):
        super().__init__(builtin_args, approval)
`

async function kimiEnvironment(account: AgentAccount) {
  const { env, home } = await slotEnv(account, 'KIMI_SHARE_DIR', keys)
  if (!account.useDefaultHome) {
    env.KIMI_CODE_HOME = home
    env.HOME = env.USERPROFILE = home
    env.PYTHON_KEYRING_BACKEND = 'keyring.backends.null.Keyring'
  }
  env.PYTHONUTF8 = '1'
  env.PYTHONIOENCODING = 'utf-8'
  const key = account.apiConfig?.apiKey || (account.apiConfig?.apiKeyEnv && process.env[account.apiConfig.apiKeyEnv])
  if (key) env.KIMI_MODEL_API_KEY = key
  if (account.apiConfig?.baseUrl) env.KIMI_MODEL_BASE_URL = account.apiConfig.baseUrl
  if (account.model) env.KIMI_MODEL_NAME = account.model
  return { env, home }
}

export class KimiAdapter extends StructuredCliAdapter {
  readonly provider = 'kimi'
  constructor() { super('kimi') }

  async detect() {
    const version = await super.detect()
    if (version.installed && /no longer maintained|please use the new/iu.test(version.version ?? '')) {
      return { provider: 'kimi' as const, installed: false, detail: 'The installed Kimi launcher is a retired distribution stub' }
    }
    return version
  }

  async checkAuth(account: AgentAccount) {
    const key = keyStatus(account, keys)
    if (key) return key
    const { env, home } = await kimiEnvironment(account)
    const roots = account.useDefaultHome
      ? [env.KIMI_SHARE_DIR ?? join(home, '.kimi'), env.KIMI_CODE_HOME ?? join(home, '.kimi-code'), join(home, '.kimi')]
      : [home, join(home, '.kimi')]
    if (await credentialFile(...roots.map(root => join(root, 'credentials', 'kimi-code.json')))) {
      return { status: 'logged_in' as const, detail: 'OAuth credentials found on the node', accountLabel: await kimiIdentity(roots) }
    }
    return await credentialFile(...roots.map(root => join(root, 'config.toml')))
      ? { status: 'unknown' as const, detail: 'Kimi configuration exists; CLI login and keys must be verified on the node' }
      : { status: 'not_logged_in' as const }
  }

  async startLogin(account: AgentAccount, emit: LoginEmitter, signal?: AbortSignal, options?: LoginOptions) {
    const instruction = 'On the node, run kimi then /login. For isolated login set HOME, USERPROFILE and KIMI_SHARE_DIR to the slot, and set PYTHON_KEYRING_BACKEND=keyring.backends.null.Keyring.'
    if (options?.method !== 'remote_browser') return this.localLogin(account, emit, instruction, signal)
    const { env } = await kimiEnvironment(account)
    return this.loginWithBrowser(account, emit, instruction, env, signal, ['login'])
  }

  protected async run(request: TurnRequest, emit: TurnEmitter, signal: AbortSignal) {
    const { account } = request
    const { env } = await kimiEnvironment(account)
    const dir = await mkdtemp(join(tmpdir(), 'agent-mesh-kimi-'))
    try {
      const agent = join(dir, 'agent.yaml')
      const tools = ['kimi_cli.tools.file:ReadFile', 'kimi_cli.tools.file:Glob', 'kimi_cli.tools.file:Grep']
      if (account.sandboxMode === 'workspace-write') {
        // Kimi print mode approves edits automatically. Wrap its editing tools
        // to enforce the workspace boundary even for absolute paths.
        await writeFile(join(dir, 'agent_mesh_kimi_tools.py'), workspaceTools)
        env.PYTHONPATH = [dir, env.PYTHONPATH].filter(Boolean).join(delimiter)
        tools.push('agent_mesh_kimi_tools:WorkspaceWriteFile', 'agent_mesh_kimi_tools:WorkspaceStrReplaceFile')
      }
      await writeFile(join(dir, 'system.md'), 'You are a workspace assistant. Follow the supplied role and task.\n')
      await writeFile(agent, ['version: 1', 'agent:', '  name: agent-mesh', '  system_prompt_path: system.md', '  tools:', ...tools.map(tool => `    - ${tool}`), ''].join('\n'))
      const threadId = request.threadId ?? randomUUID()
      const args = ['--print', '--input-format', 'stream-json', '--output-format', 'stream-json', '--agent-file', agent, '--session', threadId]
      if (account.model) args.push('--model', account.model)
      emit({ type: 'thread', threadId })
      return await this.execute({ ...request, threadId }, emit, signal, args, env, `${JSON.stringify({ role: 'user', content: request.prompt })}\n`)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }
}
