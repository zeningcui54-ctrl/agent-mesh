[CmdletBinding()]
param(
    [string]$HubUrl,
    [string]$PairToken,
    [ValidateLength(1, 250)]
    [string]$Name,
    [ValidateRange(1, 65535)]
    [int]$DiscoveryPort = 3891,
    [string]$InstallDir = (Join-Path $env:LOCALAPPDATA 'AgentMesh\node'),
    [switch]$LocalRepo
)

$ErrorActionPreference = 'Stop'

function Find-AgentMeshHub {
    param([int]$Port)

    $socket = [Net.Sockets.UdpClient]::new(0)
    try {
        $socket.EnableBroadcast = $true
        $probe = [Text.Encoding]::UTF8.GetBytes('agent-mesh:discover:v1')
        $broadcast = [Net.IPEndPoint]::new([Net.IPAddress]::Broadcast, $Port)
        [void]$socket.Send($probe, $probe.Length, $broadcast)

        $timer = [Diagnostics.Stopwatch]::StartNew()
        $seen = [Collections.Generic.HashSet[string]]::new()
        $sender = [Net.IPEndPoint]::new([Net.IPAddress]::Any, 0)
        while (($remaining = 3000 - [int]$timer.ElapsedMilliseconds) -gt 0) {
            $socket.Client.ReceiveTimeout = $remaining
            try {
                $packet = $socket.Receive([ref]$sender)
            } catch [Net.Sockets.SocketException] {
                if ($_.Exception.SocketErrorCode -eq [Net.Sockets.SocketError]::TimedOut) { break }
                throw
            }

            try {
                $advert = [Text.Encoding]::UTF8.GetString($packet) | ConvertFrom-Json
            } catch {
                continue
            }
            if ($advert.type -cne 'agent-mesh:hub' -or $advert.version -ne 1) { continue }
            $hubPort = $advert.port
            if (($hubPort -isnot [int] -and $hubPort -isnot [long]) -or $hubPort -lt 1 -or $hubPort -gt 65535) { continue }

            $address = 'http://{0}:{1}' -f $sender.Address, $hubPort
            if ($seen.Add($address)) { $address }
        }
    } finally {
        $socket.Dispose()
    }
}

function ConvertTo-AgentMeshHubUrl {
    param([string]$Address)

    $value = $Address.Trim()
    if (!$value) { throw '请输入 Hub 的局域网 IP 或 URL。' }
    if ($value -notmatch '://') {
        if ($value -match '^[^:/?#]+$|^\[[^\]]+\]$') { $value += ':3890' }
        $value = 'http://' + $value
    }

    $uri = $null
    if (![Uri]::TryCreate($value, [UriKind]::Absolute, [ref]$uri) -or
        $uri.Scheme -notin @('http', 'https') -or !$uri.Host -or $uri.UserInfo -or
        $uri.AbsolutePath -ne '/' -or $uri.Query -or $uri.Fragment -or $uri.Port -lt 1) {
        throw 'Hub 地址必须是 IP、主机名或 HTTP(S) 根地址，例如 http://192.168.1.20:3890。'
    }
    return $uri.GetLeftPart([UriPartial]::Authority)
}

try {
    $node = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if (!$node) { throw '请安装 Node.js 24 或更新版本，并将 node 加入 PATH。' }
    $version = & $node.Source --version
    if ($LASTEXITCODE -ne 0 -or $version -notmatch '^v(\d+)\.' -or [int]$Matches[1] -lt 24) {
        throw '请安装 Node.js 24 或更新版本。'
    }

    if ([string]::IsNullOrWhiteSpace($HubUrl)) {
        Write-Host "正在通过 UDP $DiscoveryPort 搜索局域网 Hub（等待 3 秒）……"
        $candidates = @()
        try {
            $candidates = @(Find-AgentMeshHub -Port $DiscoveryPort)
        } catch {
            Write-Warning "自动发现失败。$($_.Exception.Message)"
        }

        if ($candidates.Count -eq 0) {
            Write-Host '未发现 Hub，请手动输入主控机地址。'
        } else {
            for ($i = 0; $i -lt $candidates.Count; $i++) {
                Write-Host ('  [{0}] {1}' -f ($i + 1), $candidates[$i])
            }
            do {
                $choice = Read-Host '请核对主控机显示的 Hub 地址，输入可信 Hub 的序号，或直接按 Enter 手动输入'
                if ([string]::IsNullOrWhiteSpace($choice)) { break }
                $index = 0
                if ([int]::TryParse($choice, [ref]$index) -and $index -ge 1 -and $index -le $candidates.Count) {
                    $HubUrl = $candidates[$index - 1]
                    break
                }
                Write-Host '请输入列表中的序号。'
            } while ($true)
        }
        if ([string]::IsNullOrWhiteSpace($HubUrl)) { $HubUrl = Read-Host '请输入 Hub IP 或 URL' }
    }

    $confirmedHubUrl = ConvertTo-AgentMeshHubUrl -Address $HubUrl
    $pingTarget = ([Uri]$confirmedHubUrl).DnsSafeHost
    if (Test-Connection -ComputerName $pingTarget -Count 1 -Quiet -ErrorAction SilentlyContinue) {
        Write-Host "Ping 可达 $pingTarget"
    } else {
        Write-Warning "Ping 未收到 $pingTarget 的响应，继续尝试通过 HTTP(S) 接入。"
    }

    if ([string]::IsNullOrWhiteSpace($PairToken)) {
        $secret = Read-Host '请输入主控机显示的 Pair Token' -AsSecureString
        $PairToken = [Net.NetworkCredential]::new('', $secret).Password
    }
    if ([string]::IsNullOrWhiteSpace($PairToken)) { throw 'Pair Token 不能为空。' }
    if ($PSBoundParameters.ContainsKey('Name') -and [string]::IsNullOrWhiteSpace($Name)) { throw '节点名称不能为空。' }
    $PairToken = $PairToken.Trim()
    $requestedNodeName = $Name.Trim()
    $nodeLabel = if ($requestedNodeName) { $requestedNodeName } else { '（使用本机名）' }
    $installPath = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($InstallDir)

    if ($LocalRepo) {
        $cli = Join-Path $PSScriptRoot '..\packages\node-agent\dist\cli.js'
        if (!(Test-Path -LiteralPath $cli -PathType Leaf)) {
            $cli = Join-Path (Get-Location).Path 'packages\node-agent\dist\cli.js'
        }
        if (!(Test-Path -LiteralPath $cli -PathType Leaf)) {
            throw '未找到本地节点构建产物。请在完整仓库中执行 npm.cmd run build，或直接使用远程接入。'
        }
        Write-Host "正在启动本地节点 $nodeLabel，接入 $confirmedHubUrl"
        $env:AGENT_MESH_PAIR_TOKEN = $PairToken
        $nodeArguments = @($cli, "--hub=$confirmedHubUrl", '--state-dir', (Join-Path $installPath 'state'))
        if ($requestedNodeName) { $nodeArguments += "--name=$requestedNodeName" }
        & $node.Source @nodeArguments
    } else {
        Write-Host "正在从 $confirmedHubUrl 获取接入包，并启动节点 $nodeLabel"
        $request = @{
            Uri = "$confirmedHubUrl/bootstrap/join.ps1"
            Headers = @{ Authorization = "Bearer $PairToken" }
            UseBasicParsing = $true
            MaximumRedirection = 0
            TimeoutSec = 30
        }
        $bootstrap = [string](Invoke-RestMethod @request)

        # The bootstrap exposes InstallDir only. Extend its node launch with the selected endpoint and name.
        $launches = @(([ScriptBlock]::Create($bootstrap)).Ast.FindAll({
            param($ast)
            $ast -is [System.Management.Automation.Language.CommandAst] -and
                $ast.GetCommandName() -eq 'node' -and $ast.CommandElements.Count -ge 4 -and
                $ast.CommandElements[1].Value -eq 'packages/node-agent/dist/cli.js' -and
                $ast.CommandElements[2].Value -eq '--hub'
        }, $true))
        if ($launches.Count -ne 1) { throw '无法识别接入包中的节点启动命令，请确认 Hub 与接入脚本版本一致。' }

        $launch = $launches[0]
        $hubArgument = $launch.CommandElements[3].Extent
        if ($requestedNodeName) {
            $bootstrap = $bootstrap.Insert($launch.Extent.EndOffset, ' "--name=$requestedNodeName"')
        }
        $bootstrap = $bootstrap.Remove($hubArgument.StartOffset, $hubArgument.EndOffset - $hubArgument.StartOffset)
        $bootstrap = $bootstrap.Insert($hubArgument.StartOffset, '$confirmedHubUrl')
        & ([ScriptBlock]::Create($bootstrap)) -InstallDir $installPath
    }

    if ($LASTEXITCODE -ne 0) { throw "节点进程退出，退出码 $LASTEXITCODE。" }
} catch {
    [Console]::Error.WriteLine("AgentMesh 接入失败。$($_.Exception.Message)")
    exit 1
}
