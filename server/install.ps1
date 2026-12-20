# eCloset installer for the home server (Windows). Run in an ADMIN PowerShell from the repo folder:
#   powershell -ExecutionPolicy Bypass -File server\install.ps1
# Safe to re-run (updates photo tools, keeps the wardrobe, accounts and household code).
param(
  [string]$Data = 'C:\homelab\ecloset-data',
  [string]$State = 'C:\homelab\ecloset-gate',
  [string]$Backups = 'F:\eCloset-backups',
  [int]$FunnelPort = 10000,
  [int]$GatePort = 6690,
  [switch]$NoGpu
)
$ErrorActionPreference = 'Continue'  # native tools write warnings to stderr; failures are checked via exit codes
$repo = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
function Step($t) { Write-Host "`n== $t" -ForegroundColor Cyan }

Step 'Python 3.13'
$py = $null
try { $py = (& py -3.13 -c "import sys;print(sys.executable)" 2>$null) } catch {}
if (-not $py) {
  Write-Host 'Installing Python 3.13 for all users...'
  winget install -e --id Python.Python.3.13 --scope machine --silent --accept-package-agreements --accept-source-agreements
  $py = (& py -3.13 -c "import sys;print(sys.executable)")
}
if ($py -like '*\AppData\*') { Write-Warning "Python is a per-user install ($py). The SYSTEM task may not be able to run it; reinstall with: winget install -e --id Python.Python.3.13 --scope machine" }
Write-Host "Python: $py"
$node = (Get-Command node -ErrorAction Stop).Source
Write-Host "Node: $node ($(& $node --version))"

Step 'Wardrobe folder'
foreach ($d in $Data, $State, $Backups) { New-Item -ItemType Directory -Force $d | Out-Null }
$env:PYTHONUTF8 = '1'
& $py "$repo\runtime\server.py" --data $Data --prepare-only
if ($LASTEXITCODE) { throw 'Could not create/verify the wardrobe.' }
# The task runs as SYSTEM; keep the server's own user able to run imports in the same folders.
foreach ($d in $Data, $State, $Backups) { icacls $d /grant "${env:USERNAME}:(OI)(CI)F" /T /Q | Out-Null }

Step 'Photo tools + background removal (downloads ~350 MB of models the first time)'
& $py "$repo\tools\setup_photos.py" --data $Data --background
if ($LASTEXITCODE) { throw 'Photo setup failed (see message above). Re-run this script to retry.' }
$tools = Get-Content "$Data\photo-tools.json" -Raw | ConvertFrom-Json
$vpy = $tools.python

$gpuNote = 'CPU only'
if (-not $NoGpu -and (Get-Command nvidia-smi -ErrorAction SilentlyContinue)) {
  Step 'GPU background removal (NVIDIA)'
  & nvidia-smi --query-gpu=name,driver_version,memory.total --format=csv,noheader
  & $vpy -m pip uninstall -y -q onnxruntime
  & $vpy -m pip install -q --disable-pip-version-check "onnxruntime-gpu[cuda,cudnn]>=1.31,<2"
  if ($LASTEXITCODE) {
    Write-Warning 'onnxruntime-gpu would not install; going back to CPU.'
    & $vpy -m pip install -q --disable-pip-version-check "onnxruntime>=1.31,<2"
  } else {
    & $vpy -m pip install -q --disable-pip-version-check --force-reinstall --no-deps "onnxruntime-gpu>=1.31,<2"
  }
  # Time the real worker on a sample photo, GPU vs CPU.
  $env:U2NET_HOME = $tools.models
  $sample = "$repo\app\assets\demo\01-black-tee.jpg"
  $times = @{}
  foreach ($mode in 'gpu', 'cpu') {
    $env:ECLOSET_GPU = $(if ($mode -eq 'cpu') { '0' } else { '1' })
    foreach ($model in 'u2net', 'isnet-general-use') {
      $out = Join-Path $env:TEMP "ecloset-$mode-$model.png"
      $sw = [Diagnostics.Stopwatch]::StartNew()
      & $vpy "$repo\runtime\background_worker.py" $sample $out $model 2>$null
      $ok = ($LASTEXITCODE -eq 0) -and (Test-Path $out)
      $times["$mode $model"] = $(if ($ok) { '{0:N1} s' -f $sw.Elapsed.TotalSeconds } else { 'failed' })
      Remove-Item $out -ErrorAction SilentlyContinue
    }
  }
  Remove-Item Env:ECLOSET_GPU, Env:U2NET_HOME -ErrorAction SilentlyContinue
  $times.GetEnumerator() | Sort-Object Name | ForEach-Object { Write-Host ("  {0,-26} {1}" -f $_.Name, $_.Value) }
  $cuda = & $vpy -c "import onnxruntime as o; getattr(o,'preload_dlls',lambda:None)(); print('CUDAExecutionProvider' in o.get_available_providers())"
  $gpuNote = "CUDA provider available: $cuda (the worker silently falls back to CPU if the GPU fails)"
}

Step 'Public address (Tailscale Funnel)'
$dns = ((& tailscale status --json | ConvertFrom-Json).Self.DNSName).TrimEnd('.')
$origin = "https://${dns}:$FunnelPort"
Write-Host "eCloset address: $origin"

Step 'Settings + startup task'
@"
@echo off
rem Written by server\install.ps1 - machine settings, not in git.
set ECLOSET_DATA=$Data
set ECLOSET_STATE=$State
set ECLOSET_BACKUPS=$Backups
set ECLOSET_ORIGIN=$origin
set ECLOSET_GATE_PORT=$GatePort
set ECLOSET_PYTHON=$py
set ECLOSET_NODE=$node
"@ | Set-Content -Encoding ascii "$State\env.cmd"

$run = Join-Path $repo 'server\run.cmd'
$action = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument "/c `"$run`""
$trigger = New-ScheduledTaskTrigger -AtStartup
$settings = New-ScheduledTaskSettingsSet -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
  -ExecutionTimeLimit ([TimeSpan]::Zero) -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew
$principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
Stop-ScheduledTask -TaskName 'eCloset' -ErrorAction SilentlyContinue
Register-ScheduledTask -TaskName 'eCloset' -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
Start-ScheduledTask -TaskName 'eCloset'
Start-Sleep -Seconds 6
try {
  $r = Invoke-WebRequest "http://127.0.0.1:$GatePort/ecloset/login" -UseBasicParsing
  Write-Host "Gate answering locally: HTTP $($r.StatusCode)"
} catch { Write-Warning "Gate not answering yet - check $State\gate.log" }

& tailscale funnel --bg "--https=$FunnelPort" $GatePort
& tailscale funnel status

$code = (Get-Content "$State\config.json" -Raw | ConvertFrom-Json).householdCode
Write-Host "`n================ eCloset is set up ================" -ForegroundColor Green
Write-Host "Address:        $origin"
Write-Host "Household code: $code   (needed once per new account)"
Write-Host "Background removal: $gpuNote"
Write-Host "Backups:        nightly 04:00 -> $Backups (last 14 kept)"
