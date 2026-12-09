param(
  [switch]$EnableStartupOnBoot,
  [switch]$InstallWatchdog
)

$ErrorActionPreference = 'Stop'
$WshShell = New-Object -ComObject WScript.Shell
$VbsPath = Join-Path $PSScriptRoot 'Start-Orchestrator-Silent.vbs'
$PsPath = Join-Path $PSScriptRoot 'launch-daemon.ps1'
$WatchdogPath = Join-Path $PSScriptRoot 'watchdog.ps1'

$DesktopDir = [Environment]::GetFolderPath('Desktop')
$DesktopLnk = Join-Path $DesktopDir 'AI Control Plane.lnk'
$Sc1 = $WshShell.CreateShortcut($DesktopLnk)
$Sc1.TargetPath = 'wscript.exe'
$Sc1.Arguments = "`"$VbsPath`""
$Sc1.WorkingDirectory = (Split-Path -Parent $PSScriptRoot)
$Sc1.Description = 'Open AI Control Plane Dashboard & Start Background Daemon'
$Sc1.Save()
Write-Host "Created Desktop shortcut: $DesktopLnk"

if ($EnableStartupOnBoot) {
  $StartupDir = [Environment]::GetFolderPath('Startup')
  $StartupLnk = Join-Path $StartupDir 'AI-Control-Plane-Daemon.lnk'
  $Sc2 = $WshShell.CreateShortcut($StartupLnk)
  $Sc2.TargetPath = 'powershell.exe'
  $Sc2.Arguments = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$PsPath`" -NoBrowser"
  $Sc2.WorkingDirectory = (Split-Path -Parent $PSScriptRoot)
  $Sc2.WindowStyle = 7
  $Sc2.Description = 'Auto-start AI Control Plane Daemon silently on Windows login'
  $Sc2.Save()
  Write-Host "Created Windows Startup auto-boot shortcut: $StartupLnk"
}

if ($InstallWatchdog) {
  $TaskName = 'AIControlPlaneWatchdog'
  $TrCmd = "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$WatchdogPath`""
  & schtasks.exe /Create /SC MINUTE /MO 5 /TN $TaskName /TR $TrCmd /F | Out-Null
  Write-Host "Registered 5-minute Windows Watchdog Scheduled Task: $TaskName"
}
