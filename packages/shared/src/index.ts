export const PROVIDERS = ['codex', 'antigravity', 'gemini', 'opencode', 'codebuddy', 'qwen', 'kimi', 'copilot', 'cursor', 'openai-compat', 'custom-cli'] as const
export const PROTOCOL_VERSION = 1
export const DISCOVERY_PORT = 3891
export const DISCOVERY_REQUEST = 'agent-mesh:discover:v1'
export const DISCOVERY_PEER_REQUEST = 'agent-mesh:peer-scan:v1'

export const REASONING_EFFORTS = ['low', 'medium', 'high', 'xhigh'] as const
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number]

export type ProviderId = typeof PROVIDERS[number]
export type SandboxMode = 'read-only' | 'workspace-write'
export type AuthStatus = 'logged_in' | 'not_logged_in' | 'api_key_ready' | 'unknown'
export type LoginMethod = 'default' | 'device' | 'browser' | 'remote_browser'
export type LoginOptions = { relogin?: boolean; method?: LoginMethod }

export interface DetectedProvider {
  provider: ProviderId
  installed: boolean
  version?: string
  detail?: string
  authStatus?: AuthStatus
  authDetail?: string
  /** Safe public identity such as an email, username, or plan name. Never a token. */
  accountLabel?: string
  availableModels?: string[]
}

export interface LanPeerDevice {
  ip: string
  hostname?: string
  name?: string
  hostId?: string
  /** Operator-assigned host remark, owned by the Hub. */
  label?: string
  tags?: string[]
  paired: boolean
  reachable: boolean
  rttMs: number | null
  source: 'udp' | 'arp' | 'host'
  platform?: string
  detectedProviders?: DetectedProvider[]
  lastSeenAt: string
}

export interface InstallResult {
  ok: boolean
  detail?: string
  detectedProviders?: DetectedProvider[]
}

export interface HostNode {
  id: string
  name: string
  /** Operator-assigned remark shown instead of the machine name. */
  label?: string
  /** Operator-assigned tags such as 主控机 or Win11虚拟机. */
  tags?: string[]
  isLocal: boolean
  hostname: string
  ips: string[]
  primaryIp: string
  platform: string
  status: 'online' | 'offline'
  rttMs: number | null
  lastSeenAt: string
  detectedProviders: DetectedProvider[]
  /** Virtual-host engines the node declares at registration. Old nodes omit this. */
  vmEngines?: VmEngine[]
}

export interface ApiConfig {
  baseUrl: string
  apiKey?: string
  apiKeyEnv?: string
}

export interface CustomCliConfig {
  command: string
  args?: string[]
  env?: Record<string, string>
  // The operator maps these values to the selected command's sandbox settings.
  sandboxValues?: Record<SandboxMode, string>
  /** The operator confirms the command is authorized and enforces its requested sandbox mode. */
  operatorAuthorized?: boolean
}

export interface AgentAccount {
  id: string
  hostId: string
  name: string
  provider: ProviderId
  model?: string
  reasoningEffort?: ReasoningEffort
  rolePrompt?: string
  sandboxMode: SandboxMode
  cwd?: string
  useDefaultHome: boolean
  profileDir?: string
  authStatus: AuthStatus
  authDetail?: string
  /** Safe detected identity such as 1341592353@qq.com · Plus. Never a token. */
  accountLabel?: string
  /** Non-secret list of allowed model IDs discovered from the account endpoint/CLI. */
  availableModels?: string[]
  apiConfig?: ApiConfig
  customCliConfig?: CustomCliConfig
  createdAt: string
}

export interface RoomAttachment {
  id: string
  name: string
  content: string
  createdAt: string
}

export type RoomMode = 'round_robin' | 'mention_first' | 'moderator'
export type RoomMemberOverride = Pick<AgentAccount, 'cwd' | 'sandboxMode' | 'model' | 'rolePrompt' | 'reasoningEffort'>

export interface Room {
  id: string
  name: string
  mode: RoomMode
  moderatorAccountId?: string
  memberAccountIds: string[]
  memberOverrides: Record<string, Partial<RoomMemberOverride>>
  maxTurns: number
  turnTimeoutSec: number
  status: 'idle' | 'running' | 'paused'
  currentTurn: number
  currentSpeakerAccountId?: string
  attachments: RoomAttachment[]
  threadMap: Record<string, string>
  lastSeenSeqMap: Record<string, number>
  createdAt: string
  updatedAt: string
}

export type TurnEvent =
  | { type: 'text'; delta: string }
  | { type: 'reset' }
  | { type: 'thread'; threadId: string }
  | { type: 'tool'; phase: 'started' | 'updated' | 'completed'; name: string; detail?: string }
  | { type: 'log' | 'error'; message: string }

export type OrchestrationTier = 'light' | 'standard' | 'max'
export type PipelineStatus = 'idle' | 'planning' | 'awaiting_approval' | 'executing' | 'reviewing' | 'completed' | 'paused' | 'failed' | 'aborted'
export type PipelineStage = 'plan' | 'plan_review' | 'execute' | 'review' | 'summary' | 'human' | 'system'

export interface PipelineConfig {
  tier: OrchestrationTier
  plannerAccountId: string
  executorAccountIds: string[]
  reviewerAccountId?: string
  requirePlanApproval: boolean
  maxReworkRounds: number
  cwd?: string
  hostCwds?: Record<string, string>
  executorSandboxMode: SandboxMode
  plannerPrompt?: string
  executorPrompt?: string
  reviewerPrompt?: string
  /** Overrides the planner account model for plan and summary stages. */
  plannerModel?: string
  /** Model overrides keyed by executor account id; unmatched executors keep their account model. */
  executorModels?: Record<string, string>
  /** Overrides the reviewer account model for plan_review and review stages. */
  reviewerModel?: string
  plannerEffort?: ReasoningEffort
  executorEfforts?: Record<string, ReasoningEffort>
  reviewerEffort?: ReasoningEffort
}

export interface PipelinePreset extends PipelineConfig {
  id: string
  name: string
  createdAt: string
  updatedAt: string
}

export interface PipelineStep {
  id: string
  pipelineId: string
  seq: number
  stage: PipelineStage
  round: number
  accountId?: string
  accountName: string
  accountLabel?: string
  hostId?: string
  hostName?: string
  provider?: ProviderId
  model?: string
  content: string
  events: TurnEvent[]
  verdict?: 'pass' | 'rework'
  durationMs?: number
  status: 'streaming' | 'completed' | 'aborted' | 'error'
  error?: string
  createdAt: string
}

export interface PipelineRun extends PipelineConfig {
  id: string
  title: string
  goal: string
  presetId?: string
  activeExecutorIndex: number
  reworkCount: number
  status: PipelineStatus
  currentStage?: PipelineStage
  currentAccountId?: string
  attachments: RoomAttachment[]
  steps: PipelineStep[]
  threadMap?: Record<string, string>
  lastSeenSeqMap?: Record<string, number>
  createdAt: string
  updatedAt: string
}

export function pipelineRunning(status: PipelineStatus) {
  return status === 'planning' || status === 'executing' || status === 'reviewing'
}

export function authorized(status: AuthStatus) {
  return status === 'logged_in' || status === 'api_key_ready'
}

export interface RoomMessage {
  id: string
  roomId: string
  seq: number
  senderType: 'human' | 'agent' | 'system'
  senderName: string
  accountId?: string
  accountLabel?: string
  hostId?: string
  hostName?: string
  hostIp?: string
  provider?: ProviderId
  model?: string
  content: string
  events: TurnEvent[]
  durationMs?: number
  status: 'streaming' | 'completed' | 'aborted' | 'error'
  error?: string
  createdAt: string
}

export interface WorkerTurn {
  id: string
  prompt: string
  content: string
  events: TurnEvent[]
  status: RoomMessage['status']
  durationMs?: number
  error?: string
  createdAt: string
}

export interface WorkerDispatch {
  id: string
  accountId: string
  hostId: string
  provider: ProviderId
  model?: string
  reasoningEffort?: ReasoningEffort
  cwd?: string
  sandboxMode: SandboxMode
  spec: string
  status: 'queued' | 'running' | 'completed' | 'failed' | 'aborted'
  threadId?: string
  turns: WorkerTurn[]
  createdAt: string
  updatedAt: string
}

export interface TurnRequest {
  id: string
  account: AgentAccount
  prompt: string
  fallbackPrompt?: string
  threadId?: string
}

export interface TurnResult {
  content: string
  threadId?: string
  status: 'completed' | 'aborted' | 'error'
  error?: string
}

export interface AuthResult {
  status: AuthStatus
  detail?: string
  accountLabel?: string
  /** Non-secret list of allowed model IDs discovered from the account endpoint/CLI. */
  availableModels?: string[]
}

export type LoginEvent =
  | { type: 'verification'; url?: string; code?: string }
  | { type: 'progress'; message: string }
  | { type: 'callback_relay'; url: string; port: number; callbackPath?: string; relayReady?: boolean; error?: string }

export type VmEngine = 'wsl2'
export const VM_PACKS = ['codex', 'lvs-haproxy'] as const
export type VmPackId = typeof VM_PACKS[number]

export interface VmIsolationProfile {
  proxyUrl?: string
  timezone?: string
  locale?: string
  strictProxy?: boolean
  expectedExitIp?: string
  expectedCountry?: string
}

export type VmCheckStatus = 'pass' | 'warn' | 'fail' | 'unknown'
export type VmHealthCheckId = 'proxy_stability' | 'exit_ip' | 'non_cn' | 'timezone' | 'locale' | 'ipv6' | 'dns_leak'

export interface VmHealthCheckItem {
  id: VmHealthCheckId
  label: string
  status: VmCheckStatus
  detail: string
}

export interface VmEnvHealthReport {
  vmName: string
  checkedAt: string
  overall: 'ready' | 'warning' | 'blocked'
  proxyUsed?: string
  exitIp?: string
  exitCountry?: string
  exitCity?: string
  exitTimezone?: string
  exitOrg?: string
  latencyAvgMs?: number
  latencyJitterMs?: number
  lossPercent?: number
  guestTimezone?: string
  guestLocale?: string
  guestIpv6Count?: number
  checks: VmHealthCheckItem[]
}

export interface VmBrowserLaunchResult {
  ok: boolean
  detail: string
  browser?: string
  profileDir?: string
  timezone?: string
  locale?: string
  proxyRedacted?: string
  url?: string
}

export interface HyperVProbeStatus {
  supported: boolean
  osCaption?: string
  vmmsRunning: boolean
  hypervisorPresent: boolean
  detail: string
}

export interface VmInstance {
  /** Managed distro name, always prefixed with `amesh-`. */
  name: string
  /** Display name without the `amesh-` prefix. */
  label: string
  engine: VmEngine
  state: 'running' | 'stopped'
  version: number
  /** Disk usage of ext4.vhdx in MiB if readable. */
  diskMb?: number
  /** Paired AgentMesh HostNode id when the in-VM node-agent is connected. */
  pairedHostId?: string
  packs?: VmPackId[]
  isolation?: VmIsolationProfile
  lastHealth?: VmEnvHealthReport
  browserProfileReady?: boolean
}

export interface VmEnvStatus {
  engine: VmEngine
  supported: boolean
  wslInstalled: boolean
  defaultVersion?: number
  templateDistros: string[]
  baseImageCached: boolean
  freeDiskGb?: number
  needsReboot?: boolean
  hyperv?: HyperVProbeStatus
  detail?: string
  vms: VmInstance[]
}

export interface VmCreateOptions {
  name: string
  /** Existing WSL template distro to clone from (e.g. Ubuntu). Defaults to first available. */
  templateDistro?: string
  packs?: VmPackId[]
  /** Optional proxy URL for inside the VM (e.g. http://192.168.0.108:7890). */
  proxyUrl?: string
  isolation?: VmIsolationProfile
  autoStart?: boolean
}

export interface VmActionResult {
  ok: boolean
  detail?: string
  needsReboot?: boolean
  env?: VmEnvStatus
  vm?: VmInstance
  health?: VmEnvHealthReport
  browser?: VmBrowserLaunchResult
}

export interface HostDiskInfo {
  path: string
  name: string
  totalGb: number
  freeGb: number
}

export interface HostDirEntry {
  name: string
  path: string
}

export interface HostFsListResult {
  ok: boolean
  platform?: 'win32' | 'linux' | 'darwin' | string
  currentPath?: string
  parentPath?: string
  disks?: HostDiskInfo[]
  quickPaths?: HostDirEntry[]
  entries?: HostDirEntry[]
  truncated?: boolean
  detail?: string
  /** Hub-internal: the HTTP status a failed request maps to. Never taken from a node. */
  errorStatus?: 400 | 502 | 504
}

export interface WorkspaceDirResult {
  ok: boolean
  path?: string
  created?: boolean
  detail?: string
  /** Hub-internal: the HTTP status a failed request maps to. Never taken from a node. */
  errorStatus?: 400 | 502 | 504
}

export type HubToNode =
  | { type: 'node.registered'; hostId: string }
  | { type: 'node.ping'; nonce: string }
  | { type: 'node.rescan' }
  | { type: 'provider.install'; requestId: string; provider: ProviderId }
  | { type: 'auth.check' | 'auth.logout'; requestId: string; account: AgentAccount }
  | ({ type: 'auth.start_login'; requestId: string; account: AgentAccount } & LoginOptions)
  | { type: 'auth.cancel'; requestId: string }
  | { type: 'host.open_url'; requestId: string; url: string }
  | { type: 'host.list_fs'; requestId: string; path?: string; deadlineAt?: number }
  | { type: 'host.ensure_dir'; requestId: string; path?: string; parentPath?: string; name?: string; deadlineAt?: number }
  | OAuthRelayRequest
  | { type: 'turn.run'; request: TurnRequest }
  | { type: 'turn.abort'; requestId: string }
  | { type: 'vm.inspect'; requestId: string }
  | { type: 'vm.setup_wsl'; requestId: string; distro?: string; deadlineAt?: number }
  /** `pairToken` carries the short-lived, VM-scoped join token, never the Hub pair token. */
  | { type: 'vm.create'; requestId: string; options: VmCreateOptions; hubUrl: string; pairToken: string; scriptSha256?: string; deadlineAt?: number }
  /** `pairToken` carries the short-lived, VM-scoped join token, never the Hub pair token. */
  | { type: 'vm.start'; requestId: string; name: string; packs?: VmPackId[]; proxyUrl?: string; hubUrl: string; pairToken: string; scriptSha256?: string; deadlineAt?: number }
  | { type: 'vm.stop'; requestId: string; name: string; deadlineAt?: number }
  | { type: 'vm.delete'; requestId: string; name: string; deadlineAt?: number }
  | { type: 'vm.health_check'; requestId: string; name: string; deadlineAt?: number }
  | { type: 'vm.apply_isolation'; requestId: string; name: string; profile: VmIsolationProfile; deadlineAt?: number }
  | { type: 'vm.launch_browser'; requestId: string; name: string; url?: string; deadlineAt?: number }

export type NodeToHub =
  | { type: 'node.register'; version: number; pairToken: string; nodeKey: string; localKey?: string; host: Pick<HostNode, 'id' | 'name' | 'hostname' | 'ips' | 'platform' | 'detectedProviders'> & { tags?: string[]; vmEngines?: VmEngine[] } }
  | { type: 'node.heartbeat' }
  | { type: 'node.pong'; nonce: string }
  | { type: 'node.providers'; detectedProviders: DetectedProvider[] }
  | { type: 'provider.install_event'; requestId: string; message: string }
  | { type: 'provider.install_complete'; requestId: string; result: InstallResult }
  | { type: 'auth.login_event'; requestId: string; event: LoginEvent }
  | { type: 'auth.status'; requestId: string; result: AuthResult }
  | { type: 'host.open_url_result'; requestId: string; ok: boolean; detail?: string }
  | { type: 'host.list_fs_result'; requestId: string; result: HostFsListResult }
  | { type: 'host.ensure_dir_result'; requestId: string; ok: boolean; path?: string; created?: boolean; detail?: string }
  | OAuthRelayResponse
  | { type: 'turn.event'; requestId: string; event: TurnEvent }
  | { type: 'turn.complete'; requestId: string; result: TurnResult }
  | { type: 'vm.event'; requestId: string; message: string }
  | { type: 'vm.complete'; requestId: string; result: VmActionResult }

export type UiToHub = { type: 'ui.ping' }

export type HubToUi =
  | { type: 'ui.ready' | 'ui.pong' }
  | { type: 'host.updated'; host: HostNode }
  | { type: 'host.removed'; hostId: string }
  | { type: 'account.updated'; account: AgentAccount }
  | { type: 'account.removed'; accountId: string }
  | { type: 'provider.install_event'; hostId: string; provider: ProviderId; requestId: string; message: string }
  | { type: 'provider.install_complete'; hostId: string; provider: ProviderId; requestId: string; result: InstallResult }
  | { type: 'auth.login_event'; accountId: string; requestId: string; event: LoginEvent }
  | { type: 'auth.status'; accountId: string; requestId: string; result: AuthResult }
  | { type: 'room.updated'; room: Room }
  | { type: 'room.removed'; roomId: string }
  | { type: 'room.message' | 'room.message_complete'; message: RoomMessage }
  | { type: 'room.message_delta'; roomId: string; messageId: string; event: TurnEvent }
  | { type: 'worker.updated'; worker: WorkerDispatch }
  | { type: 'worker.delta'; dispatchId: string; turnId: string; event: TurnEvent }
  | { type: 'preset.updated'; preset: PipelinePreset }
  | { type: 'preset.removed'; presetId: string }
  | { type: 'pipeline.updated'; pipeline: PipelineRun }
  | { type: 'pipeline.removed'; pipelineId: string }
  | { type: 'pipeline.step' | 'pipeline.step_complete'; step: PipelineStep }
  | { type: 'pipeline.step_delta'; pipelineId: string; stepId: string; eventIndex: number; event: TurnEvent }
  | { type: 'vm.event'; hostId: string; requestId: string; message: string }
  | { type: 'vm.complete'; hostId: string; requestId: string; result: VmActionResult }

export function websocketUrl(hub: string, path: '/ws/node' | '/ws/ui'): URL {
  const url = new URL(hub)
  if (url.protocol === 'http:') url.protocol = 'ws:'
  if (url.protocol === 'https:') url.protocol = 'wss:'
  if (url.protocol !== 'ws:' && url.protocol !== 'wss:') throw new Error('Invalid Hub URL')
  url.pathname = path
  url.search = ''
  url.hash = ''
  return url
}
export * from './oauth.js'
export * from './browser-url.js'
import type { OAuthRelayRequest, OAuthRelayResponse } from './oauth.js'

