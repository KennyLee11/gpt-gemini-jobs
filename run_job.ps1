# 派发 Gemini 任务，将状态、日志和结果写到任务目录。
# 通过 -Settings 提供 CLI 权限配置。放行 command(...) 时脚本同步放宽提示词，
# 否则代理会因提示词限制而拒绝权限文件已允许的命令。
# -Conversation 使用上一轮元数据的 conversation 继续。通过 -Timeout 控制长任务的时限。
# -Swarm / -Boost / -Goal / -Workflow 使用 CLI 的斜杠指令，每次只选一种。
# 蜂群的 -Queen auto 按模型额度选择协调者，工人继续用 -Model。
param([string]$Name, [string]$Task, [string]$Model = 'gemini-4-neon-xhigh', [string]$Settings = '', [switch]$Cmd, [string]$Conversation = '', [int]$Timeout = 3600, [switch]$Swarm, [switch]$Boost, [switch]$Goal, [switch]$Workflow,
      [string]$Queen = 'auto', [int]$QueenWeekMin = 25, [int]$QueenFiveMin = 30,
      [string]$Cwd = $PSScriptRoot, [string]$JobsDir = '')
if (-not $Name -or -not $Task) {
  Write-Output '用法：.\run_job.ps1 -Name <活名> -Task <任务单> [-Cwd <工作目录>] [-JobsDir <记录目录>] [-Settings <权限文件>]'
  if ($Name -or $Task) { exit 2 }
  exit 0
}
if ($Name -match '[<>:"/\\|?*\x00-\x1f]' -or $Name -in '.', '..') {
  [Console]::Error.WriteLine('-Name 必须是文件名，不能包含目录')
  exit 2
}
if ($Timeout -le 0) {
  [Console]::Error.WriteLine('-Timeout 必须大于 0')
  exit 2
}
try {
  $Task = (Resolve-Path -LiteralPath $Task -ErrorAction Stop).ProviderPath
  $Cwd = (Resolve-Path -LiteralPath $Cwd -ErrorAction Stop).ProviderPath
  if (-not (Test-Path -LiteralPath $Task -PathType Leaf) -or -not (Test-Path -LiteralPath $Cwd -PathType Container)) {
    throw '-Task 必须是任务单文件，-Cwd 必须是工作目录'
  }
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 2
}
$jobs = $JobsDir.Trim()
if (-not $jobs) { $jobs = ([string]$env:TASK_PANEL_JOBS_DIR).Trim() }
if (-not $jobs) { $jobs = 'jobs' }
if (-not [IO.Path]::IsPathRooted($jobs)) { $jobs = Join-Path $PSScriptRoot $jobs }
$jobs = [IO.Path]::GetFullPath($jobs)

$a = "$env:USERPROFILE\.gemini\bin\agy.exe"
if (-not (Test-Path -LiteralPath $a -PathType Leaf)) {
  $cli = Get-Command agy -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  $a = if ($cli) { $cli.Source }
}
$b = $PSScriptRoot
$utf8 = New-Object Text.UTF8Encoding $false
# agy 输出是 UTF-8，PowerShell 默认按控制台代码页（GBK）解码 → 中文乱码偶尔吞掉后面的反斜杠，结果 JSON 解析失败、成功的活被记成 error
try { [Console]::OutputEncoding = $utf8 } catch {}
$OutputEncoding = $utf8
$set = if (-not $Settings) { "$b\agy_settings.json" } elseif ([IO.Path]::IsPathRooted($Settings)) { $Settings } else { Join-Path $b $Settings }
if ($a -and -not (Test-Path -LiteralPath $set -PathType Leaf)) {
  [Console]::Error.WriteLine("找不到权限文件 $set。请按 agy_settings.example.json 创建本地配置，或传入 -Settings。")
  exit 2
}
if ($a -and -not $Cmd -and ((Get-Content -LiteralPath $set -Raw -Encoding UTF8) -match '"command\(')) { $Cmd = [switch]$true; [Console]::Error.WriteLine('权限文件放行了命令，自动按 -Cmd 派') }
$p = if ($Cmd) { "你是 agy，回复用中文。可以读文件、改文件；终端命令只能运行任务单里明确写出来的那几种（照抄格式，只换参数），别的命令一律不跑；不要启动子代理或后台任务，自己直接做完。请读任务单 $Task 并照做，做完在该任务单末尾写「完成记录」。" } else { "你是 agy，回复用中文。不能运行终端命令，只能读文件、改文件；不要启动子代理或后台任务，自己直接做完。请读任务单 $Task 并照做，做完在该任务单末尾写「完成记录」。" }
if ($Swarm) {
  $rule = if ($Cmd) { '终端命令只能运行任务单里明确写出来的那几种（照抄格式，只换参数），别的命令一律不跑' } else { '不能运行终端命令' }
  $p = "/swarm 你是 agy，回复用中文。请读任务单 $Task，按里面的分工拆给工人：一个工人只负责自己那几个文件，两个工人绝不改同一个文件；每两到四个干活的工人配一个验收工人。每个工人的简报里写清它负责的文件、不许碰的文件、任务单路径和「完成」的标准，并原样转达这条规矩：$rule。工人交活时在留言板发 [done] 并附改了什么。全部交齐、你核验过后，由你在任务单末尾写「完成记录」（每个工人做了什么、各自的问题）。"
}
$queenModel = ''; $queenWhy = ''
if ($a -and $Swarm -and $Queen -ne 'none') {
  if ($Queen -eq 'auto') {
    try {
      $u = & $a -p '/usage' 2>$null | Out-String
      $wk = [regex]::Match($u, 'Claude and GPT models\s+Weekly Limit Remaining\s+(\d+)%'); $fh = [regex]::Match($u, 'Claude and GPT models\s+Five Hour Limit Remaining\s+(\d+)%')
      if ($wk.Success -and $fh.Success) {
        $queenWhy = "Claude 周剩 $($wk.Groups[1].Value)% · 5 小时剩 $($fh.Groups[1].Value)%"
        if ([int]$wk.Groups[1].Value -ge $QueenWeekMin -and [int]$fh.Groups[1].Value -ge $QueenFiveMin) { $queenModel = 'claude-opus-5-5-high' } else { $queenWhy += "（不足 $QueenWeekMin / $QueenFiveMin，蜂后用 $Model）" }
      } else { $queenWhy = '读不到 Claude 额度，蜂后用 ' + $Model }
    } catch { $queenWhy = '读额度失败，蜂后用 ' + $Model }
  } else { $queenModel = $Queen; $queenWhy = '指定' }
  if ($queenModel -eq $Model) { $queenModel = '' }
  if ($queenModel) {
    $p += " 你是这个蜂群的蜂后（协调者，模型 $queenModel）：只负责拆活、写简报、核验工人交付、拦问题、写完成记录，不自己写业务代码。用 swarm add 加每一个工人（包括验收工人、工人再加的帮手）时，model 一律填 $Model，不要留空（留空会继承你的模型）。"
  }
  [Console]::Error.WriteLine("蜂后：$(if ($queenModel) { $queenModel } else { $Model })｜$queenWhy")
}
if ($Boost) {
  if ($Swarm) { [Console]::Error.WriteLine('-Boost 和 -Swarm 不能同时用'); exit 2 }
  $p = '/boost ' + $p.Replace('不要启动子代理或后台任务，自己直接做完。', '写代码或排查类的活可以交给专门的子代理（DeepCoder / DeepInvestigator）做，子代理同样只能改任务单允许的文件、只能跑任务单写明的命令；最后由你核对结果并写完成记录。')
}
#   -Goal：/goal 长周期活，持续迭代自检到验收标准全部满足才停（没有轮数上限 → 开场白写死停止条件，-Timeout 兜底）。适合“迭代到验收通过为止”的验收闭环活。
#   -Workflow：/run-workflow，让 agy 写 Python 编排脚本（agent / parallel / pipeline / phase）按任务单分工派子代理，子代理按 schema 交结构化结果。适合流程本身是代码的活（扇出 → 汇总、写 → 审 → 改循环）。
#   四种（-Swarm / -Boost / -Goal / -Workflow）互斥：agy 只认提示词开头一个斜杠指令。
if ((@($Swarm, $Boost, $Goal, $Workflow) | Where-Object { $_ }).Count -gt 1) { [Console]::Error.WriteLine('-Swarm / -Boost / -Goal / -Workflow 只能选一个'); exit 2 }
if ($Goal) {
  $p = '/goal ' + $p.Replace('请读任务单', '目标 = 任务单里写的全部要求和验收标准都满足。请读任务单').Replace('做完在该任务单末尾写「完成记录」。', '做完在该任务单末尾写「完成记录」，然后停止。停止条件：验收标准全部满足；或者同一个问题连续 3 轮改不动、或缺少权限 / 材料，就把卡在哪里、试过什么写进完成记录后停止，不要无限重试。')
}
if ($Workflow) {
  $rule = if ($Cmd) { '终端命令只能运行任务单里明确写出来的那几种（照抄格式，只换参数），别的命令一律不跑' } else { '不能运行终端命令' }
  $p = "/run-workflow 你是 agy，回复用中文。请读任务单 $Task，用 run_workflow 写一个编排脚本完成它：按任务单的分工派子代理（一个子代理只负责自己那几个文件，两个子代理绝不改同一个文件；改代码并行时用 workspace='inherit' 并分好文件），每两到四个干活的子代理后面接一个验收子代理挑错，不过的交回原子代理改（同一个 agent 对象续轮）。子代理看不到脚本和彼此，所以每个子代理的 prompt 要写全：任务单路径、它负责的文件、不许碰的文件、「完成」的标准，以及这条规矩：$rule。每个子代理用 schema 交结构化结果（改了哪些文件、验收结论、问题清单）。脚本里用 phase() 分阶段、log() 记关键进度。全部完成、你核验过后，由你在任务单末尾写「完成记录」（每个子代理做了什么、各自的问题、脚本路径）。"
}
$meta = [ordered]@{
  name = $Name; task = $Task; model = $Model; pid = $PID
  command = "agy.exe -p `"$p`" --settings `"$set`" --model $Model --output-format json --print-timeout $($Timeout)s --disable-slash-commands --log-file `"$jobs\$Name.log`""
  start = (Get-Date).ToString('o'); status = 'running'
}
if ($Swarm) { $meta.swarm = $true; $meta.command = $meta.command.Replace(' --disable-slash-commands', '') }
# meta.model 仍记工人模型（面板按它分同类算 ETA）；蜂后单记 queen / queenWhy
if ($queenModel) { $meta.queen = $queenModel; $meta.command = $meta.command.Replace("--model $Model", "--model $queenModel") }
if ($queenWhy) { $meta.queenWhy = $queenWhy }
if ($Boost) { $meta.boost = $true; $meta.command = $meta.command.Replace(' --disable-slash-commands', '') }
if ($Goal) { $meta.goal = $true; $meta.command = $meta.command.Replace(' --disable-slash-commands', '') }
if ($Workflow) { $meta.workflow = $true; $meta.command = $meta.command.Replace(' --disable-slash-commands', '') }
# 续做的活记下对话 id，Gemini 任务面板据此找到这一轮的逐步活动（原来只按对话开头里的任务单名找，续做的找不到，进度卡在读材料段）
if ($Conversation) { $meta.conversation = $Conversation }
try { $null = [IO.Directory]::CreateDirectory($jobs) }
catch {
  [Console]::Error.WriteLine("无法创建任务记录目录 ${jobs}：$($_.Exception.Message)")
  exit 2
}
$mp = "$jobs\$Name.json"
try {
  $reservation = [IO.File]::Open($mp, 'CreateNew')
} catch [IO.IOException] {
  $code = $_.Exception.HResult -band 0xffff
  if ($code -ne 80 -and $code -ne 183) { throw }
  # Windows 下占位流关闭后才能读取首份元数据。
  $old = $null
  for ($attempt = 0; $attempt -lt 25; $attempt++) {
    try {
      $old = [IO.File]::ReadAllText($mp) | ConvertFrom-Json -ErrorAction Stop
      break
    } catch {
      if ($attempt -eq 24) {
        [Console]::Error.WriteLine("读取已有活的元数据 $mp 失败：$($_.Exception.Message)")
      } else {
        Start-Sleep -Milliseconds 20
      }
    }
  }
  $status = if ($old.status) { $old.status } else { '未知' }
  $start = if ($old.start) { $old.start } else { '未知' }
  [Console]::Error.WriteLine("活名已存在：$Name（状态 $status，$start）。续做请换新活名并用 -Conversation <id>。")
  exit 2
}
try {
  $bytes = $utf8.GetBytes(($meta | ConvertTo-Json))
  $reservation.Write($bytes, 0, $bytes.Length)
} finally {
  $reservation.Dispose()
}

. "$b\task_progress.ps1"
$progress = @{ Name = $Name; Key = "$Name|$PID"; Total = 1; Directory = (Join-Path $jobs '.progress') }
Write-TaskProgress @progress -Stage '运行 Gemini'
$outputPath = "$jobs\$Name.out.txt"
$out = ''
$pushed = $false
try {
  if (-not $a) { throw '找不到 agy，请安装 Antigravity CLI 并加入 PATH。' }
  Push-Location -LiteralPath $Cwd -ErrorAction Stop
  $pushed = $true
  $runModel = if ($queenModel) { $queenModel } else { $Model }
  $cliArgs = @('--settings', $set, '--model', $runModel, '--output-format', 'json', '--print-timeout', "$($Timeout)s",
               '--log-file', "$jobs\$Name.log")
  if (-not ($Swarm -or $Boost -or $Goal -or $Workflow)) { $cliArgs += '--disable-slash-commands' }
  $conv = if ($Conversation) { @('--conversation', $Conversation) } else { @() }
  $out = & $a -p $p @conv @cliArgs 2>&1 | Out-String
  $rc = $LASTEXITCODE
  # 服务器满载 503 后等 60 秒，接着同一对话续做，最多 3 次。
  for ($try = 1; $try -le 3 -and $out -match 'code 503|No capacity available|"retryable":true'; $try++) {
    $cid = ([regex]::Match($out, '"conversation_id":"([0-9a-f-]{36})"')).Groups[1].Value
    if (-not $cid) { break }
    # agy 会重写 .log，把重试过程单独保留。
    Add-Content -LiteralPath "$jobs\$Name.retry.txt" -Value "$(Get-Date -Format 'HH:mm:ss') 503 满载，60 秒后第 $try 次续做（对话 $cid）" -Encoding UTF8 -ErrorAction Stop
    Write-TaskProgress @progress -Stage "等待服务器，第 $try 次续做"
    Start-Sleep -Seconds 60
    $p2 = "刚才服务器满载中断了。请接着做完任务单 $Task（已经写好的文件先读一下现状，不要从头重写），做完在任务单末尾写「完成记录」。"
    $out = & $a -p $p2 --conversation $cid @cliArgs 2>&1 | Out-String
    $rc = $LASTEXITCODE
    $meta.conversation = $cid
  }
  # 蜂后（Claude）额度中途用光 → 同一对话换工人模型当蜂后接着做，只换一次
  if ($queenModel -and $out -match 'exhausted your quota|RESOURCE_EXHAUSTED|quota exceeded|code 429') {
    $cid = ([regex]::Match($out, '"conversation_id":"([0-9a-f-]{36})"')).Groups[1].Value
    if ($cid) {
      Add-Content -LiteralPath "$jobs\$Name.retry.txt" -Value "$(Get-Date -Format 'HH:mm:ss') 蜂后 $queenModel 额度用光，换 $Model 接着做（对话 $cid）" -Encoding UTF8
      Write-TaskProgress @progress -Stage "蜂后额度用光，换 $Model 续做"
      $cliArgs[[array]::IndexOf($cliArgs, '--model') + 1] = $Model
      $p3 = "蜂后的模型额度用光了，现在由你（$Model）接任协调者。请读留言板和任务单 $Task 的现状，接着协调到全部交齐，核验后在任务单末尾写「完成记录」。"
      $out = & $a -p $p3 --conversation $cid @cliArgs 2>&1 | Out-String
      $rc = $LASTEXITCODE
      $meta.conversation = $cid; $meta.queenFallback = (Get-Date).ToString('o')
    }
  }
  [IO.File]::WriteAllText($outputPath, $out, $utf8)
  $last = ($out -split "`n" | Where-Object { $_.Trim().StartsWith('{') } | Select-Object -Last 1)
  if ($last) {
    try { $r = $last | ConvertFrom-Json -ErrorAction Stop }
    catch {
      # 解析失败兜底（乱码坏了转义），按正则取状态和用量，不把成功的活误判成 error
      $r = [pscustomobject]@{
        status          = ([regex]::Match($last, '"status":"([A-Z_]+)"')).Groups[1].Value
        conversation_id = ([regex]::Match($last, '"conversation_id":"([0-9a-f-]{36})"')).Groups[1].Value
        usage           = [pscustomobject]@{ total_tokens = [int]('0' + ([regex]::Match($last, '"total_tokens":(\d+)')).Groups[1].Value) }
        error           = $null
        finished_reason = $null
      }
      if (-not $r.status) { throw }
    }
    if ($r.status -eq 'ERROR' -or $r.finished_reason -eq 'error') {
      $meta.error = if ($r.error) { $r.error } else { 'agy 返回失败状态但未给出原因' }
    } elseif ($rc) {
      $meta.error = "agy 退出码 $rc"
    }
    if ($r.usage) { $meta.tokens = $r.usage.total_tokens }
    if ($r.conversation_id) { $meta.conversation = $r.conversation_id }
  } else {
    $first = $out -split "`n" | Where-Object { $_.Trim() } | Select-Object -First 1
    $detail = ([string]$first -replace '^agy\.exe : ', '').Trim()
    $meta.error = if ($detail) { $detail } else { "agy 未返回结果 JSON（退出码 $rc）" }
  }
} catch {
  $meta.error = "运行 agy 或读取结果 $outputPath 失败：$($_.Exception.Message)"
} finally {
  if ($pushed) { Pop-Location }
}
$meta.end = (Get-Date).ToString('o')
$meta.status = if ($meta.error) { 'error' } else { 'done' }
$final = "$mp.tmp"
try {
  [IO.File]::WriteAllText($final, ($meta | ConvertTo-Json), $utf8)
  for ($attempt = 0; $attempt -lt 3; $attempt++) {
    try {
      [IO.File]::Replace($final, $mp, [NullString]::Value)
      break
    } catch [IO.IOException] {
      $code = $_.Exception.HResult -band 0xffff
      if ($attempt -eq 2 -or $code -notin (32, 33)) { throw }
      Start-Sleep -Milliseconds 20
    }
  }
} finally {
  [IO.File]::Delete($final)
}
$out.Substring([Math]::Max(0, $out.Length - 800))
if ($meta.status -eq 'error') {
  Write-TaskProgress @progress -Stage 'Gemini 失败，详见任务日志' -Phase failed
  [Console]::Error.WriteLine([string]$meta.error)
  exit 1
}
Write-TaskProgress @progress -Done 1 -Stage '完成' -Phase done
