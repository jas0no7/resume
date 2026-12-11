# 后端进程管理：无窗口后台启动、看日志、停止。
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/service.ps1 start
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/service.ps1 status
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/service.ps1 logs     # 跟随
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/service.ps1 tail     # 看最近 60 行
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/service.ps1 stop
#
# 后台进程用 CreateNoWindow 启动，完全脱离当前终端：关掉窗口、最小化都不影响服务。
# 日志由后端写到 data/backend.log（JSONL），logs/tail 会还原成终端里那种一行格式。

param(
  [Parameter(Position = 0)]
  [ValidateSet('start', 'stop', 'restart', 'status', 'logs', 'tail')]
  [string]$Action = 'start',
  [int]$Port = 0
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$dataDir = Join-Path $root 'data'
$logFile = Join-Path $dataDir 'backend.log'
$pidFile = Join-Path $dataDir 'server.pid'

function Get-ConfiguredPort {
  if ($Port -gt 0) { return $Port }
  $envFile = Join-Path $root '.env'
  if (Test-Path $envFile) {
    foreach ($line in Get-Content $envFile -Encoding UTF8) {
      if ($line -match '^\s*PORT\s*=\s*(\d{1,5})\s*$') { return [int]$Matches[1] }
    }
  }
  if ($env:PORT) { return [int]$env:PORT }
  return 8787
}

function Get-ServerProcess {
  if (Test-Path $pidFile) {
    $saved = (Get-Content $pidFile -ErrorAction SilentlyContinue | Select-Object -First 1)
    if ($saved -match '^\d+$') {
      $proc = Get-Process -Id ([int]$saved) -ErrorAction SilentlyContinue
      if ($proc) { return $proc }
    }
  }
  $conn = Get-NetTCPConnection -LocalPort (Get-ConfiguredPort) -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($conn) { return Get-Process -Id $conn.OwningProcess -ErrorAction SilentlyContinue }
  return $null
}

function Test-Health([int]$p, [int]$attempts = 40) {
  for ($i = 0; $i -lt $attempts; $i++) {
    try {
      return Invoke-RestMethod "http://127.0.0.1:$p/healthz" -TimeoutSec 1
    } catch {
      Start-Sleep -Milliseconds 250
    }
  }
  return $null
}

function Format-LogLine([string]$line) {
  try {
    $entry = $line | ConvertFrom-Json
  } catch {
    return @{ Text = $line; Level = 'plain' }
  }
  $parts = @()
  if ($entry.fields) {
    foreach ($prop in $entry.fields.PSObject.Properties) {
      $value = $prop.Value
      if ($null -eq $value -or $value -eq '') { continue }
      if ($value -is [string] -and $value -match '[\s"=]') {
        $parts += ('{0}="{1}"' -f $prop.Name, $value)
      } else {
        $parts += ('{0}={1}' -f $prop.Name, $value)
      }
    }
  }
  $level = ([string]$entry.level).ToUpper().PadRight(5)
  $suffix = ''
  if ($parts.Count -gt 0) { $suffix = ' ' + ($parts -join ' ') }
  return @{
    Text  = ('{0} {1} {2}{3}' -f $entry.clock, $level, $entry.message, $suffix)
    Level = [string]$entry.level
  }
}

function Write-LogLine([string]$line) {
  $formatted = Format-LogLine $line
  $color = 'Gray'
  switch ($formatted.Level) {
    'info' { $color = 'White' }
    'warn' { $color = 'Yellow' }
    'error' { $color = 'Red' }
    'debug' { $color = 'DarkGray' }
  }
  Write-Host $formatted.Text -ForegroundColor $color
}

switch ($Action) {
  'start' {
    $running = Get-ServerProcess
    $p = Get-ConfiguredPort
    if ($running) {
      Write-Host "后端已经在运行（PID $($running.Id)）：http://127.0.0.1:$p" -ForegroundColor Yellow
      Write-Host "看日志：npm.cmd run logs" -ForegroundColor DarkGray
      return
    }
    if (-not (Test-Path $dataDir)) { New-Item -ItemType Directory -Path $dataDir -Force | Out-Null }

    $node = (Get-Command node -ErrorAction SilentlyContinue)
    if (-not $node) { throw '找不到 node，请确认已安装 Node.js 22.9+ 并在 PATH 里' }

    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $node.Source
    $psi.Arguments = '--env-file-if-exists=.env server.js'
    $psi.WorkingDirectory = $root
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.EnvironmentVariables['LOG_FILE'] = $logFile
    if (-not $psi.EnvironmentVariables['LOG_LEVEL']) { $psi.EnvironmentVariables['LOG_LEVEL'] = 'info' }
    if ($Port -gt 0) { $psi.EnvironmentVariables['PORT'] = [string]$Port }

    $proc = [System.Diagnostics.Process]::Start($psi)
    Set-Content -Path $pidFile -Value $proc.Id -Encoding ASCII

    $health = Test-Health $p
    if (-not $health) {
      Write-Host "后端启动失败或超时，看日志：$logFile" -ForegroundColor Red
      if (Test-Path $logFile) { Get-Content $logFile -Tail 20 -Encoding UTF8 | ForEach-Object { Write-LogLine $_ } }
      exit 1
    }

    Write-Host "后端已在后台启动（PID $($proc.Id)，无窗口）" -ForegroundColor Green
    Write-Host "  地址：      http://127.0.0.1:$p"
    Write-Host "  工作台：    http://127.0.0.1:$p/"
    Write-Host "  模型：      $(if ($health.llm.enabled) { $health.llm.model } else { '未启用（本地规则）' })"
    Write-Host "  日志文件：  $logFile" -ForegroundColor DarkGray
    Write-Host "  跟随日志：  npm.cmd run logs" -ForegroundColor DarkGray
    Write-Host "  停止服务：  npm.cmd run stop" -ForegroundColor DarkGray
  }
  'stop' {
    $proc = Get-ServerProcess
    if (-not $proc) {
      Write-Host '后端没有在运行。' -ForegroundColor DarkGray
      if (Test-Path $pidFile) { Remove-Item $pidFile -Force }
      return
    }
    Stop-Process -Id $proc.Id -Force
    if (Test-Path $pidFile) { Remove-Item $pidFile -Force }
    Write-Host "已停止后端（PID $($proc.Id)）。" -ForegroundColor Green
  }
  'restart' {
    & $MyInvocation.MyCommand.Path stop
    Start-Sleep -Milliseconds 500
    & $MyInvocation.MyCommand.Path start
  }
  'status' {
    $proc = Get-ServerProcess
    $p = Get-ConfiguredPort
    if (-not $proc) {
      Write-Host "后端未运行（端口 $p）。" -ForegroundColor Yellow
      return
    }
    $health = $null
    try { $health = Invoke-RestMethod "http://127.0.0.1:$p/healthz" -TimeoutSec 2 } catch {}
    if (-not $health) {
      Write-Host "进程存在（PID $($proc.Id)），但 $p 端口没有响应。" -ForegroundColor Red
      return
    }
    Write-Host "运行中：PID $($proc.Id)  地址 http://127.0.0.1:$p" -ForegroundColor Green
    Write-Host "模型：$(if ($health.llm.enabled) { $health.llm.model } else { '未启用（本地规则）' })"
    Write-Host "数据：$($health.dataFile)"
  }
  'tail' {
    if (-not (Test-Path $logFile)) {
      Write-Host "还没有日志文件：$logFile（先 npm.cmd run start:bg）" -ForegroundColor Yellow
      return
    }
    Get-Content $logFile -Tail 60 -Encoding UTF8 | ForEach-Object { Write-LogLine $_ }
  }
  'logs' {
    if (-not (Test-Path $logFile)) {
      Write-Host "还没有日志文件：$logFile（先 npm.cmd run start:bg）" -ForegroundColor Yellow
      return
    }
    Write-Host "跟随日志：$logFile    （Ctrl+C 退出；关掉这个窗口不影响后端）" -ForegroundColor DarkGray
    Get-Content $logFile -Tail 30 -Wait -Encoding UTF8 | ForEach-Object { Write-LogLine $_ }
  }
}
