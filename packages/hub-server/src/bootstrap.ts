import { createHash } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const packageRoot = fileURLToPath(new URL('../../', import.meta.url))

export function powershellQuote(text: string) { return `'${text.replaceAll("'", "''")}'` }

function bundlePath(path: string) { return path.replaceAll('\\', '/') }

async function nodeBundle() {
  const files: [path: string, content: Buffer][] = []
  files.push(['package.json', Buffer.from(JSON.stringify({ name: 'agent-mesh-node-install', private: true, workspaces: ['packages/*'], type: 'module' }))])
  for (const name of ['node-agent', 'shared']) {
    const prefix = `packages/${name}`
    const root = join(packageRoot, name)
    files.push([`${prefix}/package.json`, await readFile(join(root, 'package.json'))])
    if (name === 'node-agent') files.push([`${prefix}/amesh-node.mjs`, await readFile(join(root, 'amesh-node.mjs'))])
    for (const path of await readdir(join(root, 'dist'), { recursive: true })) {
      if (path.endsWith('.js')) files.push([`${prefix}/dist/${bundlePath(path)}`, await readFile(join(root, 'dist', path))])
    }
  }
  return JSON.stringify(Object.fromEntries(files.map(([path, content]) => [path, content.toString('base64')]))).replaceAll("'", "''")
}

export function joinCommand(hub: string, pairToken: string) {
  return `$meshJoin = Invoke-RestMethod -Uri ${powershellQuote(`${hub}/bootstrap/join.ps1`)} -Headers @{ Authorization = ${powershellQuote(`Bearer ${pairToken}`)} }; & ([ScriptBlock]::Create($meshJoin))`
}

export function installCliCommand(hub: string, pairToken: string) {
  return `$meshInstall = Invoke-RestMethod -Uri ${powershellQuote(`${hub}/bootstrap/install-cli.ps1`)} -Headers @{ Authorization = ${powershellQuote(`Bearer ${pairToken}`)} }; & ([ScriptBlock]::Create($meshInstall))`
}

/** The WSL pre-install script carries no secrets and may be fetched without a token. */
export function installWslScriptSha256() {
  return createHash('sha256').update(installWslScript(), 'utf8').digest('hex')
}

/** Downloads to a temporary file, verifies the fixed digest, then executes it. */
export function installWslCommand(hub: string) {
  const sha256 = installWslScriptSha256()
  return [
    `$meshWslPath = Join-Path $env:TEMP ('agent-mesh-install-wsl-' + [guid]::NewGuid().ToString('N') + '.ps1');`,
    `try { Invoke-WebRequest -UseBasicParsing -MaximumRedirection 0 -Uri ${powershellQuote(`${hub}/bootstrap/install-wsl.ps1`)} -OutFile $meshWslPath;`,
    `$meshWslHash = (Get-FileHash -LiteralPath $meshWslPath -Algorithm SHA256).Hash.ToLowerInvariant();`,
    `if ($meshWslHash -ne ${powershellQuote(sha256)}) { throw '安装脚本校验失败，已中止执行。' };`,
    `& ([ScriptBlock]::Create((Get-Content -LiteralPath $meshWslPath -Raw))) } finally { Remove-Item -LiteralPath $meshWslPath -Force -ErrorAction SilentlyContinue }`,
  ].join(' ')
}

const shellQuote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`

/**
 * Copied command: the operator exports the pairing token once, so it is never
 * embedded in the command itself. The script is downloaded to a temp file,
 * verified against the served SHA-256, and only then executed.
 */
export function joinLinuxCommand(hub: string, scriptSha256: string) {
  return [
    `export AGENT_MESH_HUB=${shellQuote(hub)};`,
    `if [ -z "\${AGENT_MESH_PAIR_TOKEN:-}" ]; then printf '%s\\n' '请先在当前 Shell 导出 AGENT_MESH_PAIR_TOKEN（主控机页面可查看配对令牌）后再运行本命令。' >&2; exit 1; fi;`,
    `TMP_SCRIPT="$(mktemp)"; trap 'rm -f "$TMP_SCRIPT"' EXIT;`,
    `printf 'header = "Authorization: Bearer %s"\\n' "$AGENT_MESH_PAIR_TOKEN" | curl --proto '=http,https' --max-redirs 0 -fsSL --retry 3 -K - -o "$TMP_SCRIPT" -- ${shellQuote(`${hub}/bootstrap/join-linux.sh`)};`,
    `printf '%s  %s\\n' ${shellQuote(scriptSha256)} "$TMP_SCRIPT" | sha256sum -c - >/dev/null 2>&1 || { printf '%s\\n' '引导脚本校验失败，已中止执行。' >&2; exit 1; };`,
    `bash "$TMP_SCRIPT"`,
  ].join(' ')
}

/** Lightweight WSL2 pre-install for any Windows 10/11 machine. */
export function installWslScript() {
  return [
    "param([string]$Distro = 'Ubuntu')",
    "$ErrorActionPreference = 'Stop'",
    "$allowed = @('Ubuntu','Ubuntu-22.04','Ubuntu-24.04','Debian','kali-linux','openSUSE-Tumbleweed','OracleLinux_9_1')",
    'if ($allowed -notcontains $Distro) { Write-Host "不支持的基础发行版：$Distro" -ForegroundColor Red; exit 2 }',
    'function Find-Distro([string]$Name) {',
    '  $text = ((& wsl.exe --list --verbose 2>$null) -join "`n") -replace "`0", \'\'',
    '  foreach ($line in ($text -split "`r?`n")) {',
    "    if ($line -match '^\\s*\\*?\\s*(.+?)\\s+(Running|Stopped|Installing|Exporting|Converting|Uninstalling)\\s+(\\d+)\\s*$') {",
    '      if ($matches[1].Trim() -eq $Name) { return @{ State = $matches[2]; Version = [int]$matches[3] } }',
    '    }',
    '  }',
    '  return $null',
    '}',
    'Write-Host "=== AgentMesh WSL2 一键预装 ===" -ForegroundColor Cyan',
    '$wsl = Get-Command wsl.exe -ErrorAction SilentlyContinue',
    'if (-not $wsl) {',
    '  Write-Host "未检测到 wsl.exe，正在以管理员权限安装 WSL2（首次安装通常需要重启 Windows）。" -ForegroundColor Yellow',
    '  try {',
    '    $p = Start-Process -FilePath wsl.exe -ArgumentList "--install -d $Distro --no-launch" -Verb RunAs -Wait -PassThru -ErrorAction Stop',
    '  } catch {',
    '    Write-Host "自动提权被取消或失败，请以管理员身份打开 PowerShell 后运行：wsl --install -d $Distro --no-launch" -ForegroundColor Yellow',
    '    exit 1',
    '  }',
    '  if ($p.ExitCode -ne 0) { Write-Host "管理员安装失败（退出码 $($p.ExitCode)）。" -ForegroundColor Red; exit $p.ExitCode }',
    '  Write-Host "安装已提交。若系统提示重启，请重启 Windows 后重新运行本脚本检测。" -ForegroundColor Green',
    '  exit 0',
    '}',
    '$found = Find-Distro $Distro',
    'if ($found) {',
    '  if ($found.Version -ne 2) {',
    '    Write-Host "$Distro 当前为 WSL$($found.Version)，请执行 wsl --set-version $Distro 2 升级后再试。" -ForegroundColor Yellow',
    '    exit 3',
    '  }',
    '  Write-Host "WSL2 与 $Distro 已就绪，无需重复安装。" -ForegroundColor Green',
    '  exit 0',
    '}',
    'Write-Host "正在安装 $Distro（不自动启动）…" -ForegroundColor Cyan',
    '& wsl.exe --install -d $Distro --no-launch',
    '$code = $LASTEXITCODE',
    'if ($code -ne 0) {',
    '  Write-Host "普通权限安装失败（退出码 $code），正在以管理员权限重试…" -ForegroundColor Yellow',
    '  try {',
    '    $p = Start-Process -FilePath wsl.exe -ArgumentList "--install -d $Distro --no-launch" -Verb RunAs -Wait -PassThru -ErrorAction Stop',
    '    $code = $p.ExitCode',
    '  } catch {',
    '    Write-Host "请以管理员身份打开 PowerShell 后运行：wsl --install -d $Distro --no-launch" -ForegroundColor Yellow',
    '    exit 1',
    '  }',
    '  if ($code -ne 0) { Write-Host "管理员安装失败（退出码 $code）。" -ForegroundColor Red; exit $code }',
    '}',
    '$after = Find-Distro $Distro',
    'if (-not $after) { Write-Host "安装命令已完成，但暂未检测到 $Distro。若这是首次安装，请重启 Windows 后重新检测。" -ForegroundColor Yellow; exit 4 }',
    'if ($after.Version -ne 2) {',
    '  Write-Host "$Distro 当前为 WSL$($after.Version)，请执行 wsl --set-version $Distro 2 升级为 WSL2 后再重试。" -ForegroundColor Yellow',
    '  exit 5',
    '}',
    'Write-Host "安装完成：$Distro（WSL2）。若系统要求重启，请重启 Windows 后回到虚拟主机页面重新检测。" -ForegroundColor Green',
    '',
  ].join('\r\n')
}

export function installCliScript() {
  return [
    'param([string[]]$Providers = @("codex"), [switch]$LoginAfter)',
    "$ErrorActionPreference = 'Stop'",
    'Write-Host "=== AgentMesh 一键安装 AI CLI（支持 Codex / OpenCode / CodeBuddy / Gemini / Qwen / Copilot / Kimi） ===" -ForegroundColor Cyan',
    '$nodeCmd = Get-Command node -ErrorAction SilentlyContinue',
    'if (-not $nodeCmd) {',
    '  Write-Host "未检测到 Node.js，正在尝试通过 winget 安装 Node.js LTS..." -ForegroundColor Yellow',
    '  if (Get-Command winget -ErrorAction SilentlyContinue) {',
    '    winget install --id OpenJS.NodeJS.LTS --accept-source-agreements --accept-package-agreements',
    '    Write-Host "Node.js 安装完成后请重新打开 PowerShell 再运行本脚本。" -ForegroundColor Green',
    '    return',
    '  }',
    '  throw "未检测到 Node.js 24+，请先安装 Node.js：https://nodejs.org/"',
    '}',
    '$map = @{',
    '  codex    = @{ pkg = "@openai/codex"; cmd = "codex" }',
    '  opencode = @{ pkg = "opencode-ai"; cmd = "opencode" }',
    '  codebuddy = @{ pkg = "@tencent-ai/codebuddy-code"; cmd = "codebuddy" }',
    '  gemini   = @{ pkg = "@google/gemini-cli"; cmd = "gemini" }',
    '  qwen     = @{ pkg = "@qwen-code/qwen-code"; cmd = "qwen" }',
    '  copilot  = @{ pkg = "@github/copilot"; cmd = "copilot" }',
    '}',
    'foreach ($p in $Providers) {',
    '  $key = $p.ToLowerInvariant()',
    '  if ($key -eq "kimi") {',
    '    if (Get-Command uv -ErrorAction SilentlyContinue) { & uv tool install --python 3.13 kimi-cli==0.88 } else { Write-Warning "安装 Kimi CLI 需要先安装 uv (https://docs.astral.sh/uv/)" }',
    '    continue',
    '  }',
    '  if (-not $map.ContainsKey($key)) { Write-Warning "跳过不支持的厂商：$p"; continue }',
    '  $item = $map[$key]',
    '  Write-Host ("正在安装 {0} ({1})..." -f $key, $item.pkg) -ForegroundColor Cyan',
    '  & npm.cmd install -g $item.pkg',
    '  if ($LASTEXITCODE -ne 0) { throw ("安装 {0} 失败" -f $item.pkg) }',
    '  & $item.cmd --version',
    '}',
    'Write-Host "CLI 安装完成！" -ForegroundColor Green',
    'if ($LoginAfter -and ($Providers -contains "codex")) {',
    '  Write-Host "正在启动 Codex 设备码登录..." -ForegroundColor Cyan',
    '  & codex login --device-auth',
    '}',
    '',
  ].join('\r\n')
}

export async function joinScript(hub: string, pairToken: string) {
  return [
    'param([string]$InstallDir = (Join-Path $env:LOCALAPPDATA "AgentMesh\\node"))',
    "$ErrorActionPreference = 'Stop'",
    'if ([int]((& node --version).TrimStart("v").Split(".")[0]) -lt 24) { throw "Node.js 24 or newer is required" }',
    `$meshFiles = '${await nodeBundle()}' | ConvertFrom-Json`,
    'New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null',
    'foreach ($meshFile in $meshFiles.PSObject.Properties) {',
    '    $meshPath = Join-Path $InstallDir $meshFile.Name',
    '    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $meshPath) | Out-Null',
    '    [IO.File]::WriteAllBytes($meshPath, [Convert]::FromBase64String($meshFile.Value))',
    '}',
    'Push-Location -LiteralPath $InstallDir',
    'try {',
    '    & npm.cmd install --omit=dev --ignore-scripts --no-audit --no-fund',
    '    if ($LASTEXITCODE -ne 0) { throw "AgentMesh node installation failed" }',
    `    $env:AGENT_MESH_PAIR_TOKEN = ${powershellQuote(pairToken)}`,
    `    & node 'packages/node-agent/dist/cli.js' --hub ${powershellQuote(hub)} --state-dir (Join-Path $InstallDir 'state')`,
    '} finally { Pop-Location }',
    '',
  ].join('\r\n')
}

/**
 * POSIX bootstrap for any headless Linux guest: prepares Node 24, unpacks the
 * same node bundle used by `join.ps1`, installs the selected declarative packs
 * and restarts the AgentMesh node in the background with an idempotent PID file.
 * The Hub URL and one-time token arrive through environment variables only.
 */
export async function joinLinuxScript() {
  return [
    '#!/usr/bin/env bash',
    '# AgentMesh Linux 节点一键接入：适用于 WSL2 虚拟主机与独立 Linux 虚拟机。',
    'set -euo pipefail',
    'HUB_URL="${AGENT_MESH_HUB:-}"',
    'if [ -z "$HUB_URL" ]; then',
    '  printf "缺少 AGENT_MESH_HUB 环境变量，无法确定 Hub 地址。\\n" >&2',
    '  exit 1',
    'fi',
    'if [ -z "${AGENT_MESH_PAIR_TOKEN:-}" ]; then',
    '  printf "缺少 AGENT_MESH_PAIR_TOKEN 环境变量，无法接入 Hub。\\n" >&2',
    '  exit 1',
    'fi',
    'PAIR_TOKEN="$AGENT_MESH_PAIR_TOKEN"',
    'VM_NAME="${AMESH_VM_NAME:-$(hostname)}"',
    'VM_TAGS="${AMESH_VM_TAGS:-虚拟主机,Linux}"',
    'VM_PACKS="${AMESH_VM_PACKS:-}"',
    'if [ "$(id -u)" -eq 0 ]; then',
    '  INSTALL_DIR="${AMESH_INSTALL_DIR:-/opt/agent-mesh-node}"',
    '  NODE_HOME="${AMESH_NODE_HOME:-/usr/local/agent-mesh-node}"',
    '  STATE_DIR="${AMESH_STATE_DIR:-/var/lib/agent-mesh}"',
    '  LOG_FILE="${AMESH_LOG_FILE:-/var/log/agent-mesh-node.log}"',
    '  PID_FILE="${AMESH_PID_FILE:-/run/agent-mesh-node.pid}"',
    '  LOCK_FILE="${AMESH_LOCK_FILE:-/run/agent-mesh-bootstrap.lock}"',
    'else',
    '  INSTALL_DIR="${AMESH_INSTALL_DIR:-$HOME/agent-mesh-node}"',
    '  NODE_HOME="${AMESH_NODE_HOME:-$HOME/.local/agent-mesh-node}"',
    '  STATE_DIR="${AMESH_STATE_DIR:-$HOME/.agent-mesh}"',
    '  LOG_FILE="${AMESH_LOG_FILE:-$HOME/agent-mesh-node.log}"',
    '  PID_FILE="${AMESH_PID_FILE:-$HOME/agent-mesh-node.pid}"',
    '  LOCK_FILE="${AMESH_LOCK_FILE:-$HOME/.agent-mesh-bootstrap.lock}"',
    'fi',
    'say() { printf "[AgentMesh] %s\\n" "$*"; }',
    'fail() { printf "[AgentMesh] %s\\n" "$*" >&2; exit 1; }',
    'mkdir -p "$(dirname "$LOCK_FILE")" 2>/dev/null || true',
    'if command -v flock >/dev/null 2>&1; then',
    '  exec 9>"$LOCK_FILE"',
    '  flock -w 600 9 || fail "等待引导锁超时，请确认没有其他安装进程。"',
    'fi',
    'WORK_DIR="$(mktemp -d)"',
    'trap \'rm -rf "$WORK_DIR"\' EXIT',
    'if ! command -v curl >/dev/null 2>&1; then',
    '  say "正在安装 curl…"',
    '  if command -v apt-get >/dev/null 2>&1; then',
    '    DEBIAN_FRONTEND=noninteractive apt-get update -qq || true',
    '    DEBIAN_FRONTEND=noninteractive apt-get install -y -qq curl || fail "安装 curl 失败。"',
    '  else',
    '    fail "系统缺少 curl，请先安装 curl 后重试。"',
    '  fi',
    'fi',
    '# Strip Windows WSL interop (/mnt/*) from PATH so Linux node/codex are never shadowed by Windows binaries.',
    'LINUX_PATH="$(printf \'%s\' "${PATH:-}" | tr \':\' \'\\n\' | grep -v \'^/mnt/\' | paste -sd: - || true)"',
    'PATH="${LINUX_PATH:-/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin}"',
    'PATH="$NODE_HOME/bin:$PATH"',
    'export PATH',
    'node_major() {',
    '  if command -v node >/dev/null 2>&1; then node -p \'process.versions.node.split(".")[0]\' 2>/dev/null || echo 0; else echo 0; fi',
    '}',
    'MAJOR="$(node_major)"',
    'if [ "${MAJOR:-0}" -lt 24 ]; then',
    '  case "$(uname -m)" in',
    '    x86_64|amd64) NODE_ARCH=linux-x64 ;;',
    '    aarch64|arm64) NODE_ARCH=linux-arm64 ;;',
    '    *) fail "不支持的 CPU 架构：$(uname -m)" ;;',
    '  esac',
    '  say "正在准备 Node.js 24（${NODE_ARCH}）…"',
    '  NODE_BASE=""',
    '  SHASUMS=""',
    '  for MIRROR in "https://nodejs.org/dist/latest-v24.x" "https://npmmirror.com/mirrors/node/latest-v24.x"; do',
    '    if SHASUMS="$(curl --proto \'=https\' -fsSL --connect-timeout 12 --max-time 45 --retry 2 "${MIRROR}/SHASUMS256.txt" 2>/dev/null)"; then',
    '      NODE_BASE="$MIRROR"',
    '      break',
    '    fi',
    '  done',
    '  [ -n "${NODE_BASE:-}" ] && [ -n "${SHASUMS:-}" ] || fail "无法访问 Node.js 下载站与镜像站。"',
    `  ARCHIVE="$(printf '%s\\n' "$SHASUMS" | awk -v suffix="\${NODE_ARCH}.tar.gz" '{ if (substr($2, length($2) - length(suffix) + 1) == suffix) { print $2; exit } }')"`,
    '  [ -n "${ARCHIVE:-}" ] || fail "未能定位 Node.js 24 预编译包。"',
    '  say "正在下载 ${ARCHIVE}（来源：${NODE_BASE}）…"',
    '  curl --proto \'=https\' -fsSL --connect-timeout 15 --max-time 300 --retry 2 "${NODE_BASE}/${ARCHIVE}" -o "$WORK_DIR/node.tar.gz" || fail "下载 Node.js 失败。"',
    '  EXPECTED="$(printf \'%s\\n\' "$SHASUMS" | awk -v name="$ARCHIVE" \'{ if ($2 == name) { print $1; exit } }\')"',
    '  ACTUAL="$(sha256sum "$WORK_DIR/node.tar.gz" | awk \'{ print $1 }\')"',
    '  [ -n "${EXPECTED:-}" ] || fail "未能获取 Node.js 校验值。"',
    '  [ "$EXPECTED" = "$ACTUAL" ] || fail "Node.js 安装包校验失败。"',
    '  mkdir -p "$NODE_HOME"',
    '  tar -xzf "$WORK_DIR/node.tar.gz" -C "$NODE_HOME" --strip-components=1',
    '  PATH="$NODE_HOME/bin:$PATH"',
    '  export PATH',
    'fi',
    'NODE_BIN="$(command -v node || true)"',
    '[ -n "$NODE_BIN" ] || fail "Node.js 24 准备失败。"',
    '[ "${MAJOR:-0}" -ge 24 ] || [ "$("$NODE_BIN" -p \'process.versions.node.split(".")[0]\')" -ge 24 ] || fail "Node.js 版本低于 24。"',
    'NPM_BIN="$(command -v npm || true)"',
    'say "Node.js $("$NODE_BIN" -v) 已就绪。"',
    'say "正在解包 AgentMesh 节点到 ${INSTALL_DIR} …"',
    'mkdir -p "$INSTALL_DIR"',
    `printf '%s' ${shellQuote(await nodeBundle())} > "$WORK_DIR/bundle.json"`,
    `"$NODE_BIN" -e 'const fs=require("node:fs"),path=require("node:path");const dir=process.argv[1];const bundle=JSON.parse(fs.readFileSync(process.argv[2],"utf8"));for(const [name,data] of Object.entries(bundle)){const target=path.join(dir,name);fs.mkdirSync(path.dirname(target),{recursive:true});fs.writeFileSync(target,Buffer.from(data,"base64"));}' "$INSTALL_DIR" "$WORK_DIR/bundle.json"`,
    'if [ ! -d "$INSTALL_DIR/node_modules/ws" ]; then',
    '  [ -n "$NPM_BIN" ] || fail "未找到 npm，无法安装节点依赖。"',
    '  say "正在安装节点依赖（仅生产依赖）…"',
    '  ( cd "$INSTALL_DIR" && ("$NPM_BIN" install --omit=dev --ignore-scripts --no-audit --no-fund || "$NPM_BIN" install --omit=dev --ignore-scripts --no-audit --no-fund --registry=https://registry.npmmirror.com) )',
    'fi',
    'has_pack() { printf ",%s," "$VM_PACKS" | grep -q ",$1,"; }',
    'if has_pack codex; then',
    '  if command -v codex >/dev/null 2>&1; then',
    '    say "已检测到 Linux Codex CLI（$(command -v codex)），跳过安装。"',
    '  else',
    '    say "正在安装 Linux Codex CLI…"',
    '    [ -n "$NPM_BIN" ] || fail "未找到 npm，无法安装 Codex CLI。"',
    '    ("$NPM_BIN" install -g @openai/codex --no-audit --no-fund || "$NPM_BIN" install -g @openai/codex --no-audit --no-fund --registry=https://registry.npmmirror.com) || fail "Codex CLI 安装失败，请在虚拟机内手动重试。"',
    '  fi',
    'fi',
    'if has_pack lvs-haproxy; then',
    '  command -v apt-get >/dev/null 2>&1 || fail "当前系统缺少 apt-get，无法安装 LVS / HAProxy 运维套件。"',
    '  say "正在安装 LVS / HAProxy / Nginx 运维套件…"',
    '  DEBIAN_FRONTEND=noninteractive apt-get update -qq || true',
    '  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq ipvsadm haproxy nginx curl iproute2 || fail "运维套件安装失败，请在虚拟机内手动重试。"',
    'fi',
    'if [ "$(id -u)" -eq 0 ]; then',
    '  mkdir -p /usr/local/bin /etc/profile.d',
    '  if [ ! -L /usr/local/bin ] && [ -d /usr/local/bin ]; then',
    '    for tool in node npm npx codex; do',
    '      target="/usr/local/bin/$tool"',
    '      if [ -x "$NODE_HOME/bin/$tool" ] && { [ -L "$target" ] || [ ! -d "$target" ]; }; then',
    '        ln -sfn "$NODE_HOME/bin/$tool" "$target"',
    '      fi',
    '    done',
    '  fi',
    '  if [ ! -L /etc/profile.d ] && [ -d /etc/profile.d ] && { [ -L /etc/profile.d/agent-mesh-node.sh ] || [ ! -d /etc/profile.d/agent-mesh-node.sh ]; }; then',
    '    PROFILE_TMP="$(mktemp /etc/profile.d/.agent-mesh-node.sh.XXXXXX)"',
    '    if printf \'%s\\n\' \'export PATH="/usr/local/agent-mesh-node/bin:/usr/local/bin:$PATH"\' > "$PROFILE_TMP" && chmod 644 "$PROFILE_TMP"; then',
    '      mv -fT "$PROFILE_TMP" /etc/profile.d/agent-mesh-node.sh || rm -f "$PROFILE_TMP"',
    '    else',
    '      rm -f "$PROFILE_TMP"',
    '    fi',
    '  fi',
    'fi',
    'ARGS=(packages/node-agent/dist/cli.js --hub "$HUB_URL" --name "$VM_NAME" --state-dir "$STATE_DIR")',
    'RAW_TAGS=()',
    'IFS="," read -r -a RAW_TAGS <<< "$VM_TAGS" || true',
    'for tag in "${RAW_TAGS[@]}"; do',
    `  trimmed="$(printf '%s' "$tag" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"`,
    '  if [ -n "$trimmed" ]; then ARGS+=(--tag "$trimmed"); fi',
    'done',
    'mkdir -p "$STATE_DIR" "$(dirname "$LOG_FILE")" "$(dirname "$PID_FILE")"',
    'touch "$LOG_FILE"',
    'is_amesh_pid() {',
    '  [ -n "$1" ] && grep -aq "packages/node-agent/dist/cli.js" "/proc/$1/cmdline" 2>/dev/null',
    '}',
    'if [ -f "$PID_FILE" ]; then',
    '  OLD_PID="$(cat "$PID_FILE" 2>/dev/null || true)"',
    '  if [ -n "$OLD_PID" ] && kill -0 "$OLD_PID" 2>/dev/null; then',
    '    if is_amesh_pid "$OLD_PID"; then',
    '      say "正在平滑停止旧节点进程 ${OLD_PID}…"',
    '      kill "$OLD_PID" 2>/dev/null || true',
    '      i=0',
    '      while [ "$i" -lt 20 ] && kill -0 "$OLD_PID" 2>/dev/null; do sleep 0.3; i=$((i + 1)); done',
    '      if kill -0 "$OLD_PID" 2>/dev/null && is_amesh_pid "$OLD_PID"; then kill -9 "$OLD_PID" 2>/dev/null || true; fi',
    '    else',
    '      say "PID 文件指向的进程不是 AgentMesh 节点，已忽略。"',
    '    fi',
    '  fi',
    '  rm -f "$PID_FILE"',
    'fi',
    'cd "$INSTALL_DIR"',
    'export AGENT_MESH_PAIR_TOKEN="$PAIR_TOKEN"',
    'if [ "$(id -u)" -eq 0 ] && [ "$(cat /proc/1/comm 2>/dev/null || true)" = "systemd" ] && command -v systemctl >/dev/null 2>&1; then',
    '  mkdir -p /etc/agent-mesh',
    '  chmod 700 /etc/agent-mesh',
    '  {',
    '    printf "PATH=%s\\n" "$PATH"',
    '    printf "AGENT_MESH_PAIR_TOKEN=%s\\n" "$PAIR_TOKEN"',
    '    if [ -n "${HTTP_PROXY:-}" ]; then printf "HTTP_PROXY=%s\\nhttp_proxy=%s\\n" "$HTTP_PROXY" "$HTTP_PROXY"; fi',
    '    if [ -n "${HTTPS_PROXY:-}" ]; then printf "HTTPS_PROXY=%s\\nhttps_proxy=%s\\n" "$HTTPS_PROXY" "$HTTPS_PROXY"; fi',
    '    if [ -n "${ALL_PROXY:-}" ]; then printf "ALL_PROXY=%s\\nall_proxy=%s\\n" "$ALL_PROXY" "$ALL_PROXY"; fi',
    '    if [ -n "${NO_PROXY:-}" ]; then printf "NO_PROXY=%s\\nno_proxy=%s\\n" "$NO_PROXY" "$NO_PROXY"; fi',
    '  } > /etc/agent-mesh/node.env',
    '  chmod 600 /etc/agent-mesh/node.env',
    '  printf \'#!/usr/bin/env bash\\nset -eu\\nexec \' > /etc/agent-mesh/start-node.sh',
    '  printf \'%q \' "$NODE_BIN" "${ARGS[@]}" >> /etc/agent-mesh/start-node.sh',
    '  printf \'\\n\' >> /etc/agent-mesh/start-node.sh',
    '  chmod 700 /etc/agent-mesh/start-node.sh',
    '  cat > /etc/systemd/system/agent-mesh-node.service <<UNIT',
    '[Unit]',
    'Description=AgentMesh Guest Node Agent',
    'After=network-online.target',
    '',
    '[Service]',
    'Type=simple',
    'WorkingDirectory=${INSTALL_DIR}',
    'EnvironmentFile=-/etc/agent-mesh/node.env',
    'ExecStart=/usr/bin/env bash /etc/agent-mesh/start-node.sh',
    'Restart=always',
    'RestartSec=3',
    'StandardOutput=append:${LOG_FILE}',
    'StandardError=append:${LOG_FILE}',
    '',
    '[Install]',
    'WantedBy=multi-user.target',
    'UNIT',
    '  systemctl daemon-reload >/dev/null 2>&1 || true',
    '  systemctl enable agent-mesh-node.service >/dev/null 2>&1 || true',
    '  systemctl restart agent-mesh-node.service',
    '  sleep 1',
    '  systemctl is-active --quiet agent-mesh-node.service || fail "systemd 启动 AgentMesh 节点服务失败，请查看 ${LOG_FILE}。"',
    '  NEW_PID="$(systemctl show -p MainPID --value agent-mesh-node.service 2>/dev/null || true)"',
    '  if [ -n "$NEW_PID" ] && [ "$NEW_PID" != "0" ]; then printf "%s\\n" "$NEW_PID" > "$PID_FILE"; fi',
    '  say "节点已通过 systemd 启动（PID ${NEW_PID:-active}），日志：${LOG_FILE}"',
    'else',
    '  nohup "$NODE_BIN" "${ARGS[@]}" </dev/null >>"$LOG_FILE" 2>&1 9>&- &',
    '  NEW_PID=$!',
    '  printf "%s\\n" "$NEW_PID" > "$PID_FILE"',
    '  say "节点已在后台启动（PID ${NEW_PID}），日志：${LOG_FILE}"',
    'fi',
    '',
  ].join('\n')
}

let linuxScriptSha: Promise<string> | undefined

/** Stable digest of the exact bytes served by `GET /bootstrap/join-linux.sh`. */
export function joinLinuxScriptSha256() {
  linuxScriptSha ??= joinLinuxScript().then(script => createHash('sha256').update(script, 'utf8').digest('hex'))
  return linuxScriptSha
}
