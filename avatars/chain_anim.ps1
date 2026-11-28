# 精细版头像 + 4 帧动画流水线。等精细版 → 切进面板（静态先换上）→ 照精细版生成第 2～4 帧（30 张表）→ 再切（4 帧动画上线）
# 注意：本文件必须存成带 BOM 的 UTF-8（PS 5.1 否则把中文路径读成乱码）
param(
  [Parameter(Mandatory)][string]$ImageGenerator,
  [string]$SourceJob = 'avatar-hires',
  [string]$OutputJob = 'avatar-animation',
  [string]$JobsDir = '',
  [ValidateRange(1,86400)][int]$WaitSeconds = 3600
)
$ErrorActionPreference = 'Stop'
$a = $PSScriptRoot
$jobs = $JobsDir.Trim()
if (-not $jobs) { $jobs = ([string]$env:TASK_PANEL_JOBS_DIR).Trim() }
if (-not $jobs) { $jobs = 'jobs' }
if (-not [IO.Path]::IsPathRooted($jobs)) { $jobs = Join-Path (Split-Path $PSScriptRoot -Parent) $jobs }
function Wait-JobDone([string]$name) {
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
"[1] 精细版：" + (Wait-JobDone $SourceJob)
python -I "$a\cut_sheets.py" --src raw_hi --sizes 88,64,44,32
if ($LASTEXITCODE) { throw "Python 命令退出码 $LASTEXITCODE" }
"[2] 精细版静态已切进 avatars.json"
New-Item -ItemType Directory -Force "$a\ref_a_hi" | Out-Null
python -I -c "import glob,os;from PIL import Image;[Image.open(f).convert('RGB').resize((1448,1086)).save(os.path.join(r'$a\ref_a_hi',os.path.basename(f))) for f in glob.glob(r'$a\raw_hi\*.png')]"
if ($LASTEXITCODE) { throw "Python 命令退出码 $LASTEXITCODE" }
python -I "$a\gen_anim.py"
if ($LASTEXITCODE) { throw "Python 命令退出码 $LASTEXITCODE" }
python $ImageGenerator "$a\raw_hi_f" "$a\anim.tsv" --par 2 --ratio 4:3 --name $OutputJob --title '面板头像·动画帧'
if ($LASTEXITCODE) { throw "Python 命令退出码 $LASTEXITCODE" }
"[3] 动画帧：" + (Wait-JobDone $OutputJob)
python -I "$a\cut_sheets.py" --src raw_hi --anim-dir raw_hi_f --sizes 88,64,44,32
if ($LASTEXITCODE) { throw "Python 命令退出码 $LASTEXITCODE" }
"[4] 4 帧动画已切进 avatars.json"
