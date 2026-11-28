"""用 codex exec --json 派活，把活动和状态写到 GPT/Gemini 任务面板读取的 jobs 目录。

用法：python run_codex_job.py --name 活名 --task 任务单.md [--cwd 工作目录]
      [--model gpt-6.2-sol] [--effort high] [--write 目录 ...] [--timeout 10800]
      [--resume 上一轮的 thread_id] [--net] [--search] [--tier fast]

同一任务单续做时使用新的 --name 和上一轮 .json 中的 thread_id。
测试可用 RUN_CODEX_JOB_CODEX_BIN、TASK_PANEL_JOBS_DIR 指定替身和独立记录目录。
记录 JSONL 原始事件、可读日志和实时统计，支持续做。
原子占位拒绝同名活，按事件识别空跑和沙箱初始化失败。
"""
from __future__ import annotations

import argparse
from collections import deque
import datetime as dt
import json
import os
from pathlib import Path
from queue import Empty, Queue
import re
import shutil
import subprocess
import sys
from threading import Thread
import time
from typing import BinaryIO, TextIO

from task_progress import TaskProgress


SCRIPT_DIR = Path(__file__).resolve().parent
STATS_INTERVAL = 5
SANDBOX_MARKER = 'setup refresh had errors'
SANDBOX_ERROR = f'Codex Windows 沙箱初始化失败（{SANDBOX_MARKER}），没有执行任何命令'
EMPTY_ERROR = '没有执行任何命令，也没有改动文件'
TOKEN_FIELDS = {
    'tokensIn': 'input_tokens',
    'tokensCached': 'cached_input_tokens',
    'tokensOut': 'output_tokens',
    'tokensReasoning': 'reasoning_output_tokens',
}


def iso() -> str:
    return dt.datetime.now().astimezone().isoformat()


def codex_executable() -> Path:
    override = os.environ.get('RUN_CODEX_JOB_CODEX_BIN')
    if override:
        return Path(override)
    executable = shutil.which('codex')
    if executable:
        return Path(executable)
    if os.name == 'nt':
        extensions = Path.home() / '.vscode' / 'extensions'
        candidates = {}
        for candidate in extensions.glob('openai.chatgpt-*/bin/windows-x86_64/codex.exe'):
            match = re.match(r'openai\.chatgpt-(\d+(?:\.\d+)*)', candidate.parents[2].name)
            if match:
                candidates[candidate] = tuple(map(int, match[1].split('.')))
        if candidates:
            return max(candidates, key=candidates.__getitem__)
    raise FileNotFoundError('找不到 codex，请安装 Codex CLI 并加入 PATH。')


def claim_metadata(file: Path, record: dict) -> bool:
    try:
        fd = os.open(file, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
    except FileExistsError:
        # 同名的启动者可能还在写首份元数据，短暂等待读到状态。
        deadline = time.monotonic() + 0.5
        while True:
            try:
                previous = json.loads(file.read_text(encoding='utf-8-sig'))
                if not isinstance(previous, dict):
                    print(f'{file} 的元数据不是 JSON 对象', file=sys.stderr)
                    previous = {}
                break
            except (OSError, UnicodeError, json.JSONDecodeError) as error:
                if time.monotonic() >= deadline:
                    print(f'读取已有活的元数据 {file} 失败：{error}', file=sys.stderr)
                    previous = {}
                    break
                time.sleep(0.02)
        status, start = previous.get('status', '未知'), previous.get('start', '未知')
        print(f'活名已存在：{record["name"]}（状态 {status}，{start}）。'
              '续做请换新活名并用 --resume <thread_id>。', file=sys.stderr)
        return False

    with os.fdopen(fd, 'w', encoding='utf-8') as stream:
        json.dump(record, stream, ensure_ascii=False, indent=2)
    return True


def save_metadata(file: Path, record: dict) -> None:
    temp = file.with_suffix('.json.tmp')
    try:
        temp.write_text(json.dumps(record, ensure_ascii=False, indent=2), encoding='utf-8')
        # Windows 读取方短暂占用元数据时，替换可能被拒绝。
        for attempt in range(3):
            try:
                temp.replace(file)
                break
            except PermissionError:
                if os.name != 'nt' or attempt == 2:
                    raise
                time.sleep(0.02)
    finally:
        temp.unlink(missing_ok=True)


def pipe_lines(pipe: BinaryIO, channel: str, queue: Queue) -> None:
    try:
        with pipe:
            for line in pipe:
                queue.put((channel, line))
    except OSError as error:
        queue.put((channel, error))
    finally:
        queue.put((channel, None))


class JobLog:
    """把 CLI 事件汇总成面板数据，同时保留原始流和可读尾部。"""

    def __init__(self, record: dict, log: TextIO, events: BinaryIO):
        self.record = record
        self.log = log
        self.events = events
        self.out = deque(maxlen=200)
        self.files: dict[str, str] = {}
        self.commands: set[str] = set()
        self.successful_commands: set[str] = set()
        self.sandbox_marker_seen = False
        self.error_event = ''
        self.stderr = ''
        self.stats = record['stats'] = {
            'turns': 0, 'commands': 0, 'commandsFailed': 0, 'filesChanged': [], 'filesChangedCount': 0,
            'tokensIn': None, 'tokensCached': None, 'tokensOut': None, 'tokensReasoning': None,
            'lastEventAt': None, 'lastCommand': '', 'lastMessage': '',
        }
        record['activity'] = []

    def write(self, text: str) -> None:
        stamp = time.strftime('%H:%M:%S')
        for line in text.splitlines():
            self.log.write(f'{stamp} {line}\n')
            self.out.append(line)
        self.log.flush()

    def activity(self, at: str, kind: str, text: str) -> None:
        recent = self.record['activity']
        recent.append({'at': at, 'kind': kind, 'text': text})
        del recent[:-5]

    def consume(self, channel: str, raw: bytes) -> None:
        if channel == 'stderr':
            text = raw.decode('utf-8', errors='replace').rstrip()
            if text:
                self.stderr = text
                self.write(text)
            return

        self.events.write(raw)
        self.events.flush()
        try:
            event = json.loads(raw)
        except (UnicodeError, json.JSONDecodeError) as error:
            raise ValueError(f'解析 {self.events.name} 的 Codex stdout 失败：{raw[:200]!r}') from error
        if SANDBOX_MARKER.encode('ascii') in raw:
            self.sandbox_marker_seen = True

        now = self.stats['lastEventAt'] = iso()
        typ = event['type']
        if typ == 'thread.started':
            self.record['thread_id'] = event['thread_id']
        elif typ == 'turn.started':
            self.stats['turns'] += 1
        elif typ == 'turn.completed':
            usage = event['usage']
            for key, field in TOKEN_FIELDS.items():
                count = usage.get(field)
                if count is not None:
                    self.stats[key] = (self.stats[key] or 0) + count
        elif typ == 'turn.failed':
            self.error_event = event['error']['message']
            self.write(self.error_event)
        elif typ == 'error':
            self.error_event = event['message']
            self.write(self.error_event)
        elif typ in ('item.started', 'item.completed'):
            self.consume_item(typ, event['item'], now)

    def consume_item(self, event_type: str, item: dict, now: str) -> None:
        typ = item['type']
        completed = event_type == 'item.completed'
        if typ == 'command_execution':
            command = item['command']
            if item['id'] not in self.commands:
                self.commands.add(item['id'])
                self.stats['commands'] += 1
                self.stats['lastCommand'] = command
                preview = re.sub(r'''^.*?\b(?:powershell|pwsh)\.exe["']?\s+-Command\s+["']?''', '', command, flags=re.I)
                self.activity(now, 'command', preview[:80])
                self.write(f'命令：{command}')
            if completed:
                code = item.get('exit_code')
                failed = item['status'] == 'failed' or (code is not None and code != 0)
                self.stats['commandsFailed'] += int(failed)
                if item['status'] == 'completed' and code == 0:
                    self.successful_commands.add(item['id'])
                self.write(f'命令退出码 {code}（{item["status"]}）：{command}')
        elif completed and typ == 'file_change':
            if item['status'] != 'completed':
                self.write(f'文件改动失败：{item["changes"]}')
                return
            for change in item['changes']:
                file = change['path']
                key = file.replace('\\', '/').casefold()
                self.files.pop(key, None)
                self.files[key] = file
                self.activity(now, 'file', file)
                self.write(f'文件改动（{change["kind"]}）：{file}')
            self.stats['filesChanged'] = list(self.files.values())[-20:]
            self.stats['filesChangedCount'] = len(self.files)
        elif completed and typ == 'agent_message':
            message = item['text']
            self.stats['lastMessage'] = message[:200]
            self.activity(now, 'message', message[:80])
            self.write(message)
        elif completed and typ == 'error':
            self.error_event = item['message']
            self.write(self.error_event)


def run_process(cmd: list[str], cwd: str, prompt: str, timeout: int, meta: Path, job: JobLog) -> int:
    deadline = time.monotonic() + timeout
    next_save = time.monotonic() + STATS_INTERVAL
    queue: Queue = Queue()
    with subprocess.Popen(cmd, cwd=cwd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as proc:
        for channel, pipe in (('stdout', proc.stdout), ('stderr', proc.stderr)):
            Thread(target=pipe_lines, args=(pipe, channel, queue), daemon=True).start()
        try:
            try:
                with proc.stdin:
                    proc.stdin.write(prompt.encode('utf-8'))
            except BrokenPipeError as error:
                job.write(f'写入 Codex 提示失败：{error}')
            open_pipes = 2
            dirty = False
            while open_pipes:
                now = time.monotonic()
                if now >= deadline:
                    raise subprocess.TimeoutExpired(cmd, timeout)
                if dirty and now >= next_save:
                    save_metadata(meta, job.record)
                    next_save = time.monotonic() + STATS_INTERVAL
                    dirty = False
                wake = min(next_save, deadline) if dirty else deadline
                try:
                    channel, raw = queue.get(timeout=max(0, wake - time.monotonic()))
                except Empty:
                    continue
                if raw is None:
                    open_pipes -= 1
                elif isinstance(raw, OSError):
                    raise OSError(f'读取 Codex {channel} 失败：{raw}') from raw
                else:
                    job.consume(channel, raw)
                    dirty = dirty or channel == 'stdout'
            return proc.wait(timeout=max(0, deadline - time.monotonic()))
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait()


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument('--name', required=True)
    ap.add_argument('--task', required=True)
    ap.add_argument('--cwd', default=str(SCRIPT_DIR), help='CLI 工作目录，默认是脚本所在目录')
    ap.add_argument('--jobs-dir', help='任务记录目录，覆盖 TASK_PANEL_JOBS_DIR')
    ap.add_argument('--model', default='gpt-6.2-sol')
    ap.add_argument('--effort', default='medium')
    ap.add_argument('--write', nargs='*', default=[])
    ap.add_argument('--timeout', type=int, default=10800)
    ap.add_argument('--net', action='store_true')
    # 事实核查类的活打开 OpenAI 服务器端联网搜索（不受本机代理影响）
    ap.add_argument('--search', action='store_true')
    ap.add_argument('--resume', metavar='ID', help='接着上一轮 .json 里的 thread_id 续做')
    ap.add_argument('--tier', choices=['standard', 'fast', 'ultrafast'], default='standard')
    args = ap.parse_args()
    if args.timeout <= 0:
        ap.error('--timeout 必须大于 0')
    if re.search(r'[<>:"/\\|?*\x00-\x1f]', args.name) or args.name in ('', '.', '..'):
        ap.error('--name 必须是文件名，不能包含目录')

    args.task = str(Path(args.task).resolve())
    if not Path(args.task).is_file():
        ap.error('--task 必须指向现有任务单文件')
    if not Path(args.cwd).is_dir():
        ap.error('--cwd 必须指向现有目录')
    try:
        return run_job(args)
    except OSError as error:
        print(f'{args.name}：读写任务记录失败：{error}', file=sys.stderr)
        return 1


def run_job(args: argparse.Namespace, previous: dict | None = None) -> int:
    configured = (args.jobs_dir or '').strip() or os.environ.get('TASK_PANEL_JOBS_DIR', '').strip()
    jobs_dir = (SCRIPT_DIR / (configured or 'jobs')).resolve()
    jobs_dir.mkdir(parents=True, exist_ok=True)
    meta, log, out, events = (jobs_dir / (args.name + ext) for ext in ('.json', '.log', '.out.txt', '.events.jsonl'))
    cwd = str(Path(args.cwd).resolve())
    prompt = (f'你是 Codex，回复用中文。请读任务单 {args.task} 并照做；'
              '做的过程中把任务单里「进度」的勾选框逐项勾上，做完在该任务单末尾写「完成记录」。'
              '只改任务单允许的文件。')
    workspace = ['--skip-git-repo-check', '-C', cwd, '--sandbox', 'workspace-write']
    for directory in args.write:
        workspace.extend(['--add-dir', directory])
    settings = ['--json', '-m', args.model, '-c', f'model_reasoning_effort="{args.effort}"', '-c', f'service_tier="{args.tier}"']
    if args.net:
        settings.extend(['-c', 'sandbox_workspace_write.network_access=true'])
    cli_args = [*(['--search'] if args.search else []), 'exec', *workspace]
    if args.resume:
        cli_args.extend(['resume', *settings, args.resume, '-'])
    else:
        cli_args.extend([*settings, '-'])

    record = {
        'name': args.name, 'kind': 'codex', 'task': args.task, 'model': f'{args.model} · {args.effort} · {args.tier}',
        'pid': os.getpid(), 'command': subprocess.list2cmdline(cli_args), 'start': iso(),
        'status': 'running',
    }
    if args.resume:
        record['thread_id'] = args.resume
    if previous is not None:
        record['retryOf'] = previous['name']
    if not claim_metadata(meta, record):
        return 2
    if previous is not None:
        previous['retriedBy'] = args.name
        save_metadata(jobs_dir / (previous['name'] + '.json'), previous)

    progress = TaskProgress(args.name, directory=jobs_dir / '.progress')
    progress.update(0, 1, '运行 Codex')
    sandbox_failed = False
    out.unlink(missing_ok=True)
    with log.open('w', encoding='utf-8') as log_file, events.open('wb') as events_file:
        job = JobLog(record, log_file, events_file)
        save_metadata(meta, record)
        try:
            cmd = [str(codex_executable()), *cli_args]
            rc = run_process(cmd, cwd, prompt, args.timeout, meta, job)
            no_work = not job.successful_commands and not job.files
            sandbox_failed = job.sandbox_marker_seen and no_work
            if sandbox_failed:
                rc = rc or 1
                record['error'] = SANDBOX_ERROR
            elif rc:
                detail = job.error_event or job.stderr
                record['error'] = f'codex 退出码 {rc}' + (f'：{detail}' if detail else '')
            elif no_work:
                rc = 1
                record['error'] = EMPTY_ERROR
        except subprocess.TimeoutExpired:
            rc = 124
            record['error'] = f'codex 超时（{args.timeout} 秒）' + (f'：{job.error_event}' if job.error_event else '')
        except (OSError, ValueError, KeyError, TypeError) as error:
            rc = 1
            record['error'] = f'{args.name}：运行 Codex 失败：{error}'
        if rc:
            job.write(record['error'])

    record.update(status='error' if rc else 'done', end=iso())
    save_metadata(meta, record)
    out.write_text('\n'.join(job.out), encoding='utf-8')
    print(record.get('error') or record['status'])
    if rc:
        progress.fail(record['error'])
    else:
        progress.done()

    if sandbox_failed and previous is None:
        time.sleep(10)
        retry = argparse.Namespace(**vars(args))
        retry.name += '_重试'
        retry.resume = None
        return run_job(retry, previous=record)
    return rc


if __name__ == '__main__':
    raise SystemExit(main())
