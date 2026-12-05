param(
  [string[]]$Providers,
  [switch]$LoginCodex,
  [switch]$JoinHub,
  [string]$HubUrl,
  [string]$PairToken
)

$ErrorActionPreference = 'Stop'

Write-Host '============================================================' -ForegroundColor Cyan
Write-Host '  AgentMesh 一键安装 AI CLI 工具 (Windows 11 / PowerShell)' -ForegroundColor Cyan
Write-Host '  支持: Codex / OpenCode / CodeBuddy / Gemini / Qwen / Copilot / Kimi' -ForegroundColor DarkCyan
Write-Host '============================================================' -ForegroundColor Cyan

# 1. 检测 Node.js >= 24
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
$needNode = $true
if ($nodeCmd) {
  try {
    $major = [int]((& node --version).Trim().TrimStart('v').Split('.')[0])
    if ($major -ge 24) {
      Write-Host ("已检测到 Node.js v{0}，环境满足要求。" -f (& node --version).Trim().TrimStart('v')) -ForegroundColor Green
      $needNode = $false
    } else {
      Write-Host ("当前 Node.js 版本为 v{0}，建议升级到 Node.js 24+。" -f $major) -ForegroundColor Yellow
    }
  } catch { }
}

if ($needNode) {
  if (Get-Command winget -ErrorAction SilentlyContinue) {
    $ans = Read-Host '未检测到 Node.js 24+，是否立即通过 winget 安装 Node.js LTS？(Y/n)'
    if ([string]::IsNullOrWhiteSpace($ans) -or $ans -match '^[Yy]') {
      & winget install --id OpenJS.NodeJS.LTS --accept-source-agreements --accept-package-agreements
      Write-Host 'Node.js 安装完成后，请关闭并重新打开终端再运行本脚本。' -ForegroundColor Yellow
      exit 0
    }
  }
  throw '请先安装 Node.js 24+ (https://nodejs.org/) 并确保 node 与 npm 在 PATH 中。'
}

# 2. 选择要安装的 CLI（默认一键装 Codex CLI）
if (-not $Providers -or $Providers.Count -eq 0) {
  Write-Host ''
  Write-Host '请选择要安装的 AI CLI（多个用逗号分隔，直接回车默认安装 Codex CLI）：'
  Write-Host '  1) codex     - OpenAI Codex CLI (@openai/codex) [默认]'
  Write-Host '  2) opencode  - OpenCode CLI (opencode-ai，支持 OpenCode 订阅)'
  Write-Host '  3) gemini    - Google Gemini CLI (@google/gemini-cli)'
  Write-Host '  4) qwen      - 阿里 Qwen Code (@qwen-code/qwen-code)'
  Write-Host '  5) copilot   - GitHub Copilot CLI (@github/copilot)'
  Write-Host '  6) kimi      - Kimi Code CLI (需 uv)'
  Write-Host '  7) codebuddy - WorkBuddy / CodeBuddy CLI (@tencent-ai/codebuddy-code)'
  Write-Host '  all          - 一键安装 Codex + OpenCode + CodeBuddy + Gemini + Qwen + Copilot'
  $choice = Read-Host '输入编号或名称 [默认: codex]'
  if ([string]::IsNullOrWhiteSpace($choice)) {
    $Providers = @('codex')
  } elseif ($choice.Trim().ToLowerInvariant() -eq 'all') {
    $Providers = @('codex', 'opencode', 'codebuddy', 'gemini', 'qwen', 'copilot')
  } else {
    $aliases = @{ '1' = 'codex'; '2' = 'opencode'; '3' = 'gemini'; '4' = 'qwen'; '5' = 'copilot'; '6' = 'kimi'; '7' = 'codebuddy' }
    $Providers = @()
    foreach ($part in ($choice -split '[,\s]+')) {
      $token = $part.Trim().ToLowerInvariant()
      if (-not $token) { continue }
      if ($aliases.ContainsKey($token)) { $Providers += $aliases[$token] } else { $Providers += $token }
    }
  }
}

$npmCatalog = @{
  codex    = @{ pkg = '@openai/codex'; cmd = 'codex'; label = 'OpenAI Codex CLI' }
  opencode = @{ pkg = 'opencode-ai'; cmd = 'opencode'; label = 'OpenCode CLI' }
  codebuddy = @{ pkg = '@tencent-ai/codebuddy-code'; cmd = 'codebuddy'; label = 'WorkBuddy / CodeBuddy CLI' }
  gemini   = @{ pkg = '@google/gemini-cli'; cmd = 'gemini'; label = 'Google Gemini CLI' }
  qwen     = @{ pkg = '@qwen-code/qwen-code'; cmd = 'qwen'; label = '阿里 Qwen Code CLI' }
  copilot  = @{ pkg = '@github/copilot'; cmd = 'copilot'; label = 'GitHub Copilot CLI' }
}

foreach ($entry in $Providers) {
  $key = $entry.Trim().ToLowerInvariant()
  if ($key -eq 'kimi') {
    if (Get-Command uv -ErrorAction SilentlyContinue) {
      Write-Host '正在通过 uv 安装 Kimi Code CLI...' -ForegroundColor Cyan
      & uv tool install --python 3.13 kimi-cli==0.88
    } else {
      Write-Warning '未检测到 uv，跳过 Kimi CLI。可先安装 uv (https://docs.astral.sh/uv/) 后重试。'
    }
    continue
  }
  if (-not $npmCatalog.ContainsKey($key)) {
    Write-Warning ("跳过不支持的 CLI：{0}" -f $entry)
    continue
  }
  $meta = $npmCatalog[$key]
  Write-Host ("正在安装 {0} ({1})..." -f $meta.label, $meta.pkg) -ForegroundColor Cyan
  & npm.cmd install -g $meta.pkg
  if ($LASTEXITCODE -ne 0) {
    throw ("安装 {0} 失败，退出码 {1}" -f $meta.pkg, $LASTEXITCODE)
  }
  $installedCmd = Get-Command $meta.cmd -ErrorAction SilentlyContinue
  if ($installedCmd) {
    $ver = (& $meta.cmd --version 2>&1 | Select-Object -First 1)
    Write-Host ("{0} 安装成功：{1}" -f $meta.label, $ver) -ForegroundColor Green
  } else {
    Write-Host ("{0} 已安装，如命令未生效请重开终端检查 PATH。" -f $meta.label) -ForegroundColor Yellow
  }
}

# 3. 可选：立即登录 Codex Plus 账号
if ($Providers -contains 'codex') {
  $doLogin = $LoginCodex.IsPresent
  if (-not $doLogin) {
    $loginAns = Read-Host '是否现在立即使用设备码登录 Codex Plus 订阅账号？(y/N)'
    if ($loginAns -match '^[Yy]') { $doLogin = $true }
  }
  if ($doLogin) {
    Write-Host '正在启动 codex login --device-auth ...' -ForegroundColor Cyan
    & codex login --device-auth
  }
}

# 4. 可选：直接连入局域网 AgentMesh Hub
if ($JoinHub.IsPresent) {
  $joinScript = Join-Path $PSScriptRoot 'join-node.ps1'
  if (Test-Path -LiteralPath $joinScript) {
    $joinArgs = @{}
    if ($HubUrl) { $joinArgs.HubUrl = $HubUrl }
    if ($PairToken) { $joinArgs.PairToken = $PairToken }
    & $joinScript @joinArgs
  }
}

Write-Host '全部步骤已完成！' -ForegroundColor Green
