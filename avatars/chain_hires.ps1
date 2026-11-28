# 精细版头像流水线——等精细版出完 → 先切进面板（静态先换上）→ 照精细版画第 2 帧 → 再切一次（两帧动画上线）
param(
  [Parameter(Mandatory)][string]$ImageGenerator,
  [string]$SourceJob = 'avatar-hires',
  [string]$OutputJob = 'avatar-second-frame',
  [string]$JobsDir = '',
  [ValidateRange(1,86400)][int]$WaitSeconds = 3600
)
$ErrorActionPreference = 'Stop'
$a = $PSScriptRoot
$jobs = $JobsDir.Trim()
if (-not $jobs) { $jobs = ([string]$env:TASK_PANEL_JOBS_DIR).Trim() }
if (-not $jobs) { $jobs = 'jobs' }
if (-not [IO.Path]::IsPathRooted($jobs)) { $jobs = Join-Path (Split-Path $PSScriptRoot -Parent) $jobs }
function Wait-Job2([string]$name) {
  $deadline = (Get-Date).AddSeconds($WaitSeconds)
  while ((Get-Date) -lt $deadline) {
    $f = Join-Path $jobs "$name.json"
    if (Test-Path $f) {
      $s = (Get-Content $f -Raw -Encoding utf8 | ConvertFrom-Json).status
      if ($s -eq 'done') { return $s }
      if ($s -eq 'error') { throw "任务 $name 失败，请查看日志。" }
    }
    Start-Sleep 5
  }
  throw "等待任务 $name 超时。"
}
"[1] 等精细版：" + (Wait-Job2 $SourceJob)
python -I "$a\cut_sheets.py" --src raw_hi --src-b raw_hi_b --sizes 88,64,44,32
if ($LASTEXITCODE) { throw "Python 命令退出码 $LASTEXITCODE" }
"[2] 精细版静态已切进 avatars.json"
python -I "$a\gen_frames.py" --hi
if ($LASTEXITCODE) { throw "Python 命令退出码 $LASTEXITCODE" }
New-Item -ItemType Directory -Force "$a\raw_hi_b" | Out-Null
python $ImageGenerator "$a\raw_hi_b" "$a\frames_hi_b.tsv" --par 2 --ratio 4:3 --name $OutputJob --title '面板头像·精细第2帧'
if ($LASTEXITCODE) { throw "Python 命令退出码 $LASTEXITCODE" }
"[3] 第 2 帧：" + (Wait-Job2 $OutputJob)
python -I "$a\cut_sheets.py" --src raw_hi --src-b raw_hi_b --sizes 88,64,44,32
if ($LASTEXITCODE) { throw "Python 命令退出码 $LASTEXITCODE" }
"[4] 两帧都已切进 avatars.json"
