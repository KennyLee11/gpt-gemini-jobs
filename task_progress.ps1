# 通用后台任务进度，与 task_progress.py 共用 task_*.json；目录默认为任务目录内的 .progress 子目录。
# 接口：Write-TaskProgress -Name 名称 [-Key 标识] [-Unit 单位] [-Done 已完成] [-Total 总数] [-Stage 描述] [-Phase run|done|failed]
# PowerShell 写入端没有自动心跳，不写 heartbeatMs。长任务可定期调用 Write-TaskProgress 刷新 updatedAt。
# 示例：. .\task_progress.ps1
#       Write-TaskProgress -Name '补渲' -Unit '帧' -Done 60 -Total 60 -Stage '完成' -Phase done
# 独立临时文件、原子发布、释放哈希句柄，记录写入失败。此文件使用 UTF-8 BOM 供 PowerShell 5.1 读取。
$script:TaskProgressStarted = @{}
function Write-TaskProgress {
  param([Parameter(Mandatory)][string]$Name, [string]$Unit = '个', [int]$Done = 0, [int]$Total = 0, [string]$Stage = '', [string]$Phase = 'run', [string]$Key = '', [string]$Directory = '')
  $file = $null
  $tmp = $null
  try {
    $dir = $Directory
    if (-not $dir) {
      $jobs = ([string]$env:TASK_PANEL_JOBS_DIR).Trim()
      if (-not $jobs) { $jobs = 'jobs' }
      if (-not [IO.Path]::IsPathRooted($jobs)) { $jobs = Join-Path $PSScriptRoot $jobs }
      $dir = Join-Path $jobs '.progress'
    }
    $null = [IO.Directory]::CreateDirectory($dir)
    $raw = if ($Key) { $Key.ToLowerInvariant() } else { "$Name|ps".ToLowerInvariant() }
    $md5 = [Security.Cryptography.MD5]::Create()
    try {
      $hex = [BitConverter]::ToString($md5.ComputeHash([Text.Encoding]::UTF8.GetBytes($raw))).Replace('-', '').ToLowerInvariant()
    } finally {
      $md5.Dispose()
    }
    $file = Join-Path $dir ('task_' + $hex.Substring(0, 12) + '.json')
    $now = [DateTimeOffset]::Now.ToUnixTimeMilliseconds()
    if (-not $script:TaskProgressStarted.ContainsKey($file)) { $script:TaskProgressStarted[$file] = $now }
    $st = [ordered]@{ kind = 'task'; name = $Name; unit = $Unit; stage = $Stage; done = $Done; total = $Total; phase = $Phase; pid = $PID; startedAt = $script:TaskProgressStarted[$file]; updatedAt = $now }
    $tmp = "$file.$([Guid]::NewGuid().ToString('N')).tmp"
    [IO.File]::WriteAllText($tmp, ($st | ConvertTo-Json -Compress), [Text.UTF8Encoding]::new($false))
    for ($attempt = 0; $attempt -lt 3; $attempt++) {
      try {
        if ([IO.File]::Exists($file)) { [IO.File]::Replace($tmp, $file, [NullString]::Value) }
        else { [IO.File]::Move($tmp, $file) }
        break
      } catch {
        if ($attempt -eq 2 -or $_.Exception.InnerException -isnot [IO.IOException]) { throw }
        Start-Sleep -Milliseconds 20
      }
    }
  } catch {
    Write-Warning "进度 $Phase 写入 $file 失败：$($_.Exception.Message)"
  } finally {
    if ($tmp) {
      try { [IO.File]::Delete($tmp) }
      catch { Write-Warning "删除进度临时文件 $tmp 失败：$($_.Exception.Message)" }
    }
  }
}
