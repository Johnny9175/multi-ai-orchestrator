# Self-Healing Watchdog: checks if AI Control Plane is listening on PORT; revives silently if down.
$ErrorActionPreference = 'SilentlyContinue'
$ProjectRoot = Split-Path -Parent $PSScriptRoot
$EnvFile = Join-Path $ProjectRoot '.env'
$Port = 8787

if (Test-Path $EnvFile) {
  foreach ($line in Get-Content $EnvFile) {
    if ($line -match '^\s*PORT\s*=\s*(\d+)\s*$') {
      $Port = [int]$matches[1]
    }
  }
}

$Listening = $false
try {
  $tcp = New-Object System.Net.Sockets.TcpClient
  $iar = $tcp.BeginConnect('127.0.0.1', $Port, $null, $null)
  $ok = $iar.AsyncWaitHandle.WaitOne(500, $false)
  if ($ok -and $tcp.Connected) {
    $Listening = $true
  }
  $tcp.Close()
} catch {}

if (-not $Listening) {
  $LaunchScript = Join-Path $PSScriptRoot 'launch-daemon.ps1'
  & powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File $LaunchScript -NoBrowser
}
