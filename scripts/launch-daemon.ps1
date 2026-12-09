param(
  [switch]$NoBrowser,
  [switch]$Restart
)

$ErrorActionPreference = 'Stop'
$ProjectRoot = Split-Path -Parent $PSScriptRoot
Set-Location $ProjectRoot

$EnvFile = Join-Path $ProjectRoot '.env'
$Port = 8787
$UiToken = ''

if (Test-Path $EnvFile) {
  foreach ($line in Get-Content $EnvFile) {
    if ($line -match '^\s*PORT\s*=\s*(\d+)\s*$') {
      $Port = [int]$matches[1]
    }
    elseif ($line -match '^\s*UI_TOKEN\s*=\s*(.+)$') {
      $UiToken = $matches[1].Trim().Trim('"').Trim("'")
    }
  }
}

$LogDir = Join-Path $ProjectRoot 'logs'
if (-not (Test-Path $LogDir)) {
  New-Item -ItemType Directory -Path $LogDir -Force | Out-Null
}

function Test-DaemonListening([int]$TargetPort) {
  try {
    $tcp = New-Object System.Net.Sockets.TcpClient
    $iar = $tcp.BeginConnect('127.0.0.1', $TargetPort, $null, $null)
    $ok = $iar.AsyncWaitHandle.WaitOne(400, $false)
    if ($ok -and $tcp.Connected) {
      $tcp.Close()
      return $true
    }
    $tcp.Close()
    return $false
  } catch {
    return $false
  }
}

$PidFile = Join-Path $ProjectRoot 'data\daemon.pid'
if ($Restart -and (Test-Path $PidFile)) {
  $OldPid = (Get-Content $PidFile -ErrorAction SilentlyContinue | Select-Object -First 1).Trim()
  if ($OldPid -match '^\d+$') {
    & taskkill.exe /PID $OldPid /T /F 2>&1 | Out-Null
    Start-Sleep -Milliseconds 500
  }
  Remove-Item $PidFile -Force -ErrorAction SilentlyContinue
}

if (-not (Test-DaemonListening $Port)) {
  $NodeExe = (Get-Command node -ErrorAction Stop).Source
  $OutLog = Join-Path $LogDir 'daemon.out.log'
  $ErrLog = Join-Path $LogDir 'daemon.err.log'
  $HistoryLog = Join-Path $LogDir 'daemon.history.log'

  # Preserve previous session stdout/stderr before Start-Process overwrites daemon.out.log / daemon.err.log
  foreach ($lf in @($OutLog, $ErrLog)) {
    if ((Test-Path $lf) -and ((Get-Item $lf).Length -gt 0)) {
      Add-Content -Path $HistoryLog -Value ("=== Archived $(Split-Path -Leaf $lf) at $(Get-Date -Format o) ===") -Encoding UTF8 -ErrorAction SilentlyContinue
      Get-Content -Path $lf -ErrorAction SilentlyContinue | Add-Content -Path $HistoryLog -Encoding UTF8 -ErrorAction SilentlyContinue
    }
  }

  Start-Process -FilePath $NodeExe `
    -ArgumentList 'src/server.js' `
    -WorkingDirectory $ProjectRoot `
    -WindowStyle Hidden `
    -RedirectStandardOutput $OutLog `
    -RedirectStandardError $ErrLog | Out-Null

  for ($i = 0; $i -lt 25; $i++) {
    Start-Sleep -Milliseconds 300
    if (Test-DaemonListening $Port) { break }
  }
}

if (-not $NoBrowser) {
  $Url = if ($UiToken) {
    "http://127.0.0.1:$Port/#token=$([uri]::EscapeDataString($UiToken))"
  } else {
    "http://127.0.0.1:$Port/"
  }
  Start-Process $Url
}
