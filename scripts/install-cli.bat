@echo off
setlocal
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install-cli.ps1" %*
set "installExit=%ERRORLEVEL%"
if "%installExit%"=="0" (
  pause
  exit /b 0
)
echo AgentMesh CLI installer exited with code %installExit%.
pause
exit /b %installExit%
