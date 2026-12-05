@echo off
setlocal
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0join-node.ps1" %*
set "joinExit=%ERRORLEVEL%"
if "%joinExit%"=="0" exit /b 0
echo AgentMesh node exited with code %joinExit%. Check the error above.
pause
exit /b %joinExit%
