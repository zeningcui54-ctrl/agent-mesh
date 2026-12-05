@echo off
setlocal
pushd "%~dp0.." || goto folder_error

node -e "if (Number(process.versions.node.split('.')[0]) < 24) process.exit(1)"
if errorlevel 1 goto node_error

if not exist "packages\hub-server\dist\main.js" goto build
if exist "packages\web-ui\dist\index.html" goto launch

:build
echo Building AgentMesh Hub and web UI...
call npm.cmd run build
if errorlevel 1 goto build_error
if not exist "packages\hub-server\dist\main.js" goto build_error
if not exist "packages\web-ui\dist\index.html" goto build_error

:launch
powershell -NoProfile -Command ^
    "$url = 'http://127.0.0.1:3890'; if ($env:PORT) { $url = 'http://127.0.0.1:' + $env:PORT };" ^
    "$hub = Start-Process -FilePath 'node.exe' -ArgumentList 'packages\hub-server\dist\main.js' -NoNewWindow -PassThru -ErrorAction Stop; [void]$hub.Handle;" ^
    "Start-Sleep -Seconds 2; if (!$hub.HasExited) { Start-Process $url };" ^
    "$pairInfoShown = $false; $nodeStatus = @{};" ^
    "while (!$hub.HasExited) {" ^
    "  try {" ^
    "    if (!$pairInfoShown) {" ^
    "      $info = Invoke-RestMethod -Uri ($url + '/api/network/info') -UseBasicParsing -TimeoutSec 2 -ErrorAction Stop;" ^
    "      Write-Host ('LAN Hub URL  ' + $info.hubUrl);" ^
    "      Write-Host ('LAN IPv4     ' + ($info.ips -join ', '));" ^
    "      Write-Host ('Pair Token   ' + $info.pairToken);" ^
    "      $pairInfoShown = $true;" ^
    "    }" ^
    "    $nodes = Invoke-RestMethod -Uri ($url + '/api/hosts') -UseBasicParsing -TimeoutSec 2 -ErrorAction Stop;" ^
    "    foreach ($meshNode in $nodes) {" ^
    "      if ($nodeStatus[$meshNode.id] -ne $meshNode.status) {" ^
    "        Write-Host ('Node {0} [{1}] {2}' -f $meshNode.name, $meshNode.id, $meshNode.status);" ^
    "        $nodeStatus[$meshNode.id] = $meshNode.status;" ^
    "      }" ^
    "    }" ^
    "  } catch { }" ^
    "  Start-Sleep -Seconds 2;" ^
    "}" ^
    "$hub.WaitForExit(); exit $hub.ExitCode"
set "hubExit=%ERRORLEVEL%"
if not "%hubExit%"=="0" echo Hub exited with code %hubExit%.
popd
pause
exit /b %hubExit%

:build_error
echo Build failed or Hub and web UI output is missing. Check npm install and the build log.
goto failed

:node_error
echo Node.js 24 or newer is required. Install it and make sure node is on PATH.
goto failed

:folder_error
echo Could not open the AgentMesh project directory.
pause
exit /b 1

:failed
popd
pause
exit /b 1
