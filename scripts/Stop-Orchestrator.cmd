@echo off
setlocal
set "ROOT=%~dp0.."
set "PIDFILE=%ROOT%\data\daemon.pid"

if not exist "%PIDFILE%" (
  echo AI Control Plane daemon is not running ^(no daemon.pid found^).
  exit /b 0
)

set /p DAEMON_PID=<"%PIDFILE%"
if "%DAEMON_PID%"=="" (
  del /q "%PIDFILE%" 2>nul
  exit /b 0
)

echo Stopping AI Control Plane ^(PID %DAEMON_PID%^)...
taskkill /PID %DAEMON_PID% /T /F >nul 2>&1
del /q "%PIDFILE%" 2>nul
echo Stopped.
