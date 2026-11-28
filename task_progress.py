"""记录后台任务的状态和心跳。

TaskProgress(name, unit='个', key=None, *, label=None, group=None) 创建任务。
update(done, total, stage='') 上报数量，每秒最多写一次中间进度；done / fail 写入终态。
queued(pos, total, holder=None) 上报排队信息；resume() 恢复之前的运行进度。
运行及排队中的任务每 5 秒刷新一次。PowerShell 入口见 task_progress.ps1。
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import subprocess
import sys
import threading
import time
import uuid
from typing import NamedTuple

_SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
JOBS_DIR = os.path.join(_SCRIPT_DIR, (os.environ.get('TASK_PANEL_JOBS_DIR') or '').strip() or 'jobs', '.progress')
HEARTBEAT_MS = 5000

if os.name == 'nt':
    import ctypes
    from ctypes import wintypes

    _kernel32 = ctypes.WinDLL('kernel32', use_last_error=True)
    _kernel32.OpenProcess.argtypes = (wintypes.DWORD, wintypes.BOOL, wintypes.DWORD)
    _kernel32.OpenProcess.restype = wintypes.HANDLE
    _kernel32.WaitForSingleObject.argtypes = (wintypes.HANDLE, wintypes.DWORD)
    _kernel32.WaitForSingleObject.restype = wintypes.DWORD
    _kernel32.CloseHandle.argtypes = (wintypes.HANDLE,)
    _kernel32.CloseHandle.restype = wintypes.BOOL


def pid_alive(pid: int) -> bool:
    """探测 PID，权限不足时保留记录。Windows 的 os.kill(pid, 0) 会终止进程。"""
    if type(pid) is not int or not 0 < pid <= 0xFFFFFFFF:
        return False
    if pid == os.getpid():
        return True
    if os.name == 'nt':
        handle = _kernel32.OpenProcess(0x00100000, False, pid)  # SYNCHRONIZE
        if not handle:
            return ctypes.get_last_error() != 87  # ERROR_INVALID_PARAMETER
        try:
            return _kernel32.WaitForSingleObject(handle, 0) != 0  # WAIT_OBJECT_0
        finally:
            _kernel32.CloseHandle(handle)
    try:
        os.kill(pid, 0)
    except (ProcessLookupError, OverflowError):
        return False
    except PermissionError:
        pass
    return True


def _stamp(stat: os.stat_result) -> tuple[int, int, int, int]:
    return stat.st_dev, stat.st_ino, stat.st_mtime_ns, stat.st_size


def _is_current(path: str, expected: tuple[int, int, int, int]) -> bool:
    try:
        return _stamp(os.stat(path, follow_symlinks=False)) == expected
    except FileNotFoundError:
        return False


_replace_lock = threading.Lock()


def _write_record(path: str, record: dict, *,
                  expected: tuple[int, int, int, int] | None = None) -> tuple[int, int, int, int] | None:
    candidate = f'{path}.{uuid.uuid4().hex}.tmp'
    tmp = None
    try:
        with open(candidate, 'x', encoding='utf-8') as fh:
            tmp = candidate
            json.dump(record, fh, ensure_ascii=False)
        stamp = _stamp(os.stat(tmp))
        with _replace_lock:
            for delay in (0.01, 0.02, 0.04, 0.08, 0):
                if expected is not None and not _is_current(path, expected):
                    return None
                try:
                    os.replace(tmp, path)
                    tmp = None
                    return stamp
                except PermissionError:
                    if not delay:
                        raise
                    time.sleep(delay)
    finally:
        if tmp is not None:
            try:
                os.unlink(tmp)
            except FileNotFoundError:
                pass


class CleanupResult(NamedTuple):
    deleted: int
    failed: int


def _dead_task(path: str, now_ms: int, mtime: float, living_pids: dict[int, bool]) -> dict | None:
    try:
        with open(path, encoding='utf-8-sig') as fh:
            record = json.load(fh)
    except (ValueError, RecursionError):
        return None
    if not isinstance(record, dict) or record.get('phase') not in ('run', 'queued'):
        return None
    pid = record.get('pid')
    if type(pid) is not int or not 0 < pid <= 0xFFFFFFFF:
        return None
    updated = record.get('updatedAt')
    if type(updated) not in (int, float):
        updated = mtime * 1000
    if not updated < now_ms - 60000:
        return None
    if pid not in living_pids:
        living_pids[pid] = pid_alive(pid)
    if living_pids[pid]:
        return None
    record.update(phase='failed', stage='进程已退出', updatedAt=now_ms)
    record.pop('queue', None)
    return record


def cleanup_stale_records(directory: str | os.PathLike[str]) -> CleanupResult:
    """清理到期文件，把失联的任务置为 failed，并更新时间供面板显示三分钟。"""
    now = time.time()
    now_ms = int(now * 1000)
    deleted = failed = 0
    living_pids: dict[int, bool] = {}
    try:
        with os.scandir(directory) as entries:
            for entry in entries:
                name = entry.name.lower()
                if name.startswith('ffprog_') and name.endswith('.txt'):
                    max_age = 3 * 86400
                elif name.endswith(('.json', '.tmp')):
                    max_age = 86400
                else:
                    continue
                try:
                    if not entry.is_file(follow_symlinks=False):
                        continue
                    stat = os.stat(entry.path, follow_symlinks=False)
                    expected = _stamp(stat)
                    if name.startswith('task_') and name.endswith('.json'):
                        record = _dead_task(entry.path, now_ms, stat.st_mtime, living_pids)
                        if record is not None:
                            if _write_record(entry.path, record, expected=expected) is not None:
                                failed += 1
                            continue
                    if now - stat.st_mtime > max_age:
                        with _replace_lock:
                            if _is_current(entry.path, expected):
                                os.unlink(entry.path)
                                deleted += 1
                except OSError:
                    # 清理期间其他进程也可能在替换或删除同一个文件。
                    continue
    except FileNotFoundError:
        pass
    except OSError as exc:
        print(f'[TaskProgress] 清理 {directory} 失败：{exc}', file=sys.stderr)
    return CleanupResult(deleted, failed)


_cleanup_lock = threading.Lock()
_cleanup_pid = None


def _cleanup_once(directory: str) -> None:
    global _cleanup_pid
    with _cleanup_lock:
        pid = os.getpid()
        if _cleanup_pid == pid:
            return
        deleted, failed = cleanup_stale_records(directory)
        _cleanup_pid = pid
        if deleted or failed:
            print(f'[TaskProgress] 清理旧文件 {deleted} 个，收尾失联任务 {failed} 条', file=sys.stderr)


class TaskProgress:
    def __init__(self, name: str, unit: str = '个', key: str | None = None, *,
                 label: str | None = None, group: str | None = None,
                 directory: str | os.PathLike[str] | None = None) -> None:
        self.name, self.unit = name, unit
        self.label, self.group = label, group
        raw = (key or f'{name}|{os.getpid()}').lower()
        self.file = os.path.join(directory or JOBS_DIR, 'task_' + hashlib.md5(raw.encode('utf-8')).hexdigest()[:12] + '.json')
        self.started = int(time.time() * 1000)
        self._t = float('-inf')
        self.done_n, self.total, self.stage = 0, 0, ''
        self._phase = None
        self._queue = None
        self._queue_stage = ''
        self._lock = threading.Lock()
        self._stop = None
        self._published = None

    def _write(self, *, heartbeat: bool = False) -> None:
        record = {'kind': 'task', 'name': self.name, 'unit': self.unit,
                  'stage': self._queue_stage if self._phase == 'queued' else self.stage,
                  'done': int(self.done_n), 'total': int(self.total), 'phase': self._phase, 'pid': os.getpid(),
                  'startedAt': self.started, 'updatedAt': int(time.time() * 1000), 'heartbeatMs': HEARTBEAT_MS}
        if self.label is not None:
            record['label'] = self.label
        if self.group is not None:
            record['group'] = self.group
        if self._queue is not None:
            record['queue'] = self._queue
        try:
            parent = os.path.dirname(self.file)
            os.makedirs(parent, exist_ok=True)
            if not heartbeat:
                _cleanup_once(parent)
            # 同一个显式 key 被别的任务写入后，旧任务的心跳不能盖过那条记录。
            expected = self._published if heartbeat else None
            if heartbeat and (expected is None or not _is_current(self.file, expected)):
                return
            stamp = _write_record(self.file, record, expected=expected)
            if stamp is not None:
                self._published = stamp
        except OSError as exc:
            print(f'[TaskProgress] {self._phase} 写入 {self.file} 失败：{exc}', file=sys.stderr)

    def _heartbeat(self, stop: threading.Event) -> None:
        while not stop.wait(HEARTBEAT_MS / 1000):
            with self._lock:
                if stop.is_set():
                    return
                self._write(heartbeat=True)

    def _activate(self, phase: str) -> None:
        self._phase = phase
        self._write()
        if self._stop is None:
            self._stop = threading.Event()
            thread = threading.Thread(target=self._heartbeat, args=(self._stop,), name='TaskProgress', daemon=True)
            thread.start()

    def update(self, done: int, total: int, stage: str = '') -> None:
        with self._lock:
            self.done_n, self.total, self.stage = done, total, stage
            now = time.monotonic()
            if self._phase == 'run' and done < total and now - self._t < 1.0:
                return
            self._t = now
            self._queue = None
            self._activate('run')

    def queued(self, pos: int, total: int, holder: str | None = None, stage: str = '排队等渲染锁') -> None:
        queue = {'pos': pos, 'total': total}
        if holder is not None:
            queue['holder'] = holder
        with self._lock:
            if self._phase == 'queued' and self._queue == queue and self._queue_stage == stage:
                return
            self._queue, self._queue_stage = queue, stage
            self._activate('queued')

    def resume(self) -> None:
        with self._lock:
            if self._phase == 'queued':
                self._queue = None
                self._t = float('-inf')
                self._activate('run')

    def _finish(self, phase: str, stage: str) -> None:
        with self._lock:
            if self._stop is not None:
                self._stop.set()
                self._stop = None
            if phase == 'done':
                self.done_n = self.total
            self._phase, self.stage = phase, stage
            self._queue = None
            self._write()

    def done(self, stage: str = '完成') -> None:
        self._finish('done', stage)

    def fail(self, stage: str = '失败') -> None:
        self._finish('failed', stage)

    def __enter__(self) -> 'TaskProgress':
        return self

    def __exit__(self, exc_type: type[BaseException] | None, exc: BaseException | None,
                 traceback: object) -> None:
        if exc_type is None:
            self.done()
        else:
            self.fail(failure_reason(exc) or exc_type.__name__)


_STACK_LINE = re.compile(r'^\s*(at |File "|\{|\}|\[|\]|[a-zA-Z]+: [\'"]?http|Traceback|\+ |~)')


def failure_reason(exc: BaseException, limit: int = 120) -> str:
    """面板失败原因只写一句人话。子进程出错时 str(exc) 是整条命令（几千字），
    改从 stderr 里挑“帧 n：报错”那一行，没有就取最后一行像报错的话；最长 limit 字。"""
    text = ''
    if isinstance(exc, subprocess.CalledProcessError):
        lines = [l.strip() for l in str(exc.stderr or exc.output or '').splitlines() if l.strip()]
        frame = [l.split('：', 1)[1] for l in lines if re.search(r'帧 \d+：', l)]
        named = [l for l in lines if re.match(r'^[\w.]*(Error|Exception)\b', l) and not _STACK_LINE.match(l)]
        plain = [l for l in lines if not _STACK_LINE.match(l)]
        text = (frame or named or plain[-1:] or [f'子进程退出码 {exc.returncode}'])[0]
    else:
        text = (str(exc).strip().splitlines() or [''])[0]
    return text if len(text) <= limit else text[:limit - 1] + '…'


if __name__ == '__main__':
    # 静帧 Node 入口通过管道使用同一个进度协议。
    name, unit, key = sys.argv[1:]
    task = TaskProgress(name, unit, key, label=os.environ.get('TASK_PANEL_TASK_LABEL') or None)
    for line in sys.stdin:
        method, *args = json.loads(line)
        if method == 'update':
            task.update(*args)
        elif method == 'done':
            task.done(*args)
        elif method == 'fail':
            task.fail(*args)
