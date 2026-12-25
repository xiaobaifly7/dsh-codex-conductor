"""Run Codex CLI tasks for an agent harness behind a stable JSON contract (Linux / WSL).

    python codex_runner.py run    --cwd DIR [--sandbox workspace-write] [--scope PATH ...] < prompt.txt
    python codex_runner.py start  --cwd DIR [--sandbox workspace-write] [--scope PATH ...] < prompt.txt
    python codex_runner.py status JOB_ID [--wait SECONDS]
    python codex_runner.py cancel JOB_ID
    python codex_runner.py rollback JOB_ID [--check]
    python codex_runner.py repeat-guard [--cwd DIR]
    python codex_runner.py doctor

Every command prints exactly one JSON object on stdout. Raw events go to a log file.
"""
import argparse
import base64
import codecs
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack, closing, contextmanager, suppress
from contextvars import ContextVar
import errno
import filecmp
from functools import cache
import hashlib
import hmac
import http.client
import glob
import json
from math import ceil, isfinite
import ntpath
import os
import posixpath
import queue
import random
import re
import shlex
import shutil
import socket
import stat
import subprocess
import sys
import tempfile
import threading
import time
import unicodedata
import uuid
from pathlib import Path
from urllib.parse import quote, quote_plus, urlparse

try:
    import tomllib
except ModuleNotFoundError:  # Python < 3.11: `doctor` reports it, every other command refuses to run.
    tomllib = None

IS_WIN = os.name == "nt"
if IS_WIN:
    import msvcrt
else:
    import fcntl
    import signal

# Codex keeps its own provider config and credentials, so only sandbox and approval are pinned;
# its MCP servers and hooks stay off unless --use-user-config.
# Also off: the skills listing (39.7k characters every request; in a week of jobs it mostly led to reading
# using-superpowers and verification-before-completion as the first tool call), and the goal and image tools
# described inside the exec tool (one job in a week used goals, none used images).
# Codex plugins are off as a whole: none of 631 jobs called a plugin tool, and with any plugin on, a failed job
# could not be handed to Gemini (their MCP servers and apps start with the session and cannot be turned off by name).
STRIP_USER_EXTRAS = ["--disable", "hooks", "-c", "skills.include_instructions=false",
                     "--disable", "goals", "--disable", "image_generation", "--disable", "plugins"]
WINDOWS_USER_CONFIG_ERROR = "Windows native mode does not support --use-user-config. Use the private Codex configuration."

HOME = Path(os.environ.get("CODEX_RUNNER_HOME") or
            (Path(os.environ.get("LOCALAPPDATA", Path.home())) / "codex-runner" if IS_WIN
             else Path.home() / ".local/state/codex-runner"))
# Each start creates a fresh job directory. agy.windows-cancel also marks ordinary cleanup.
CANCEL_REQUEST = "cancel.requested"
EXIT_GRACE_SECONDS = 20
WORKER_START_GRACE_SECONDS = 5
LOST_AFTER = 300
REPEAT_MIN_SECONDS = 60
COMMAND_IDLE_TIMEOUT = 1800
# Maximum time to hold a Gemini concurrency slot (gemini-slot-N) while waiting for Windows agy
# process cleanup confirmation (e.g. when WSL interop fails with UtilAcceptVsock). Past this limit
# we release the Gemini slot so concurrency is not wasted, while keeping write locks held until
# process termination is confirmed.
CLEANUP_WAIT_TIMEOUT = 600
CLEANUP_WAIT_POLL_SECONDS = 2
# Minimum interval between consecutive agy process launches across all runner worker processes.
# Measured 2026-11-24: launching 24 agy jobs simultaneously caused 14 startup disconnects (and WSL
# vsock interop bursts), whereas staggered launches succeeded 24/24.
AGY_LAUNCH_STAGGER_SECONDS = 1.5
BRAIN_MONITOR_NOTE = "agy brain monitor:"
REPEAT_FAILURES = 2
REPEAT_WINDOW_HOURS = 24
REPEAT_TOTALS = {"blocked": 0, "seconds_avoided": 0}
OWNER_ONLY_REASONS = ("irreversible_data", "outward_action", "spending", "credentials", "security_boundary")
POWERSHELL_BUILTINS = frozenset("""
    Write-Host Write-Output Get-Content Set-Content Out-File Select-Object Where-Object ForEach-Object
    Test-Path Join-Path Get-Date Start-Sleep Out-Null Format-List Format-Table Get-ChildItem New-Item
    Remove-Item Get-Item Copy-Item Split-Path Resolve-Path ConvertTo-Json ConvertFrom-Json Get-Location Set-Location
""".split())
SCRIPT_EXTENSIONS = frozenset("ps1 psm1 psd1 py pyi sh bash zsh fish js mjs cjs ts jsx tsx bat cmd rb pl php lua".split())
SCRIPT_SUFFIX = r"\.(?:" + "|".join(sorted(SCRIPT_EXTENSIONS)) + ")"
SCRIPT_DELIMITERS = r"""\s'"\\/|&;<>()=,"""
SCRIPT_NAMES = re.compile(
    rf"""(?P<quote>["'])(?P<quoted_dir>[^"'\r\n|&;<>]*[/\\])?(?P<quoted>[^"'\\/\r\n|&;<>]+{SCRIPT_SUFFIX})(?P=quote)"""
    rf"|(?<![^{SCRIPT_DELIMITERS}])(?P<bare_dir>(?:[^{SCRIPT_DELIMITERS}]*[/\\])*)(?P<bare>[^{SCRIPT_DELIMITERS}]+{SCRIPT_SUFFIX})(?=$|[{SCRIPT_DELIMITERS}])", re.I)
VERIFY_FILE_LIMIT = 1024 * 1024
VERIFY_TOTAL_LIMIT = 32 * 1024 * 1024
VERIFY_CONTENT_FILES = 256
VERIFY_STAT_WORKERS = 16
GIT_DIRTY_STATUS = ("status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames")
NO_WINDOW = 0x08000000 if IS_WIN else 0
DETACHED_PROCESS = 0x00000008
CREATE_NEW_PROCESS_GROUP = 0x00000200

PERMANENT = re.compile(
    r"\b40[13]\b|unauthori[sz]ed|forbidden|not logged in|no longer signed in|usage limit|insufficient"
    r"|model.{0,40}(not found|not supported|does not exist)|invalid.{0,20}(config|schema)|unrecognized", re.I)
# The model refusing the request arrives inside "Reconnecting... n/5" notices; the same prompt is refused again,
# and one job spent 21 minutes and three attempts on it before failing as reconnect_timeout.
# The same refusal also arrives as a failed turn with no reconnect notice ("This content was flagged for ...").
REFUSED = re.compile(r"refused this request|safety filter|content was flagged for", re.I)
# Gemini sometimes refuses inside a near-report that fails the schema (11-22 32f1ee, 11-23 cbc52d, 11-24 615b78),
# or inside a valid JSON report whose topic is not in any static keyword list (12-22 cf3bdf);
# any explicit model refusal statement (not paired with a technical obstacle) is recognized directly without
# requiring topic keywords, so refused Gemini jobs hand off to DeepSeek immediately.
EXPLICIT_REFUSAL = re.compile(
    r"This request was blocked by Gemini's filters"
    r"|The prompt could not be submitted\. The prompt contains sensitive words"
    r"|Sorry,?\s*I (?:can(?:no|')t|am unable to|'m unable to|won't|will not) (?:fulfill|assist|help|comply|provide|perform|execute|complete)"
    r"|I(?:'m| am) sorry,?\s*(?:but\s+)?I (?:can(?:no|')t|am unable to|'m unable to|won't|will not) (?:fulfill|assist|help|comply|provide|perform|execute|complete)"
    r"|I (?:can(?:no|')t|am unable to|'m unable to|must decline to|have to decline to|refuse to) (?:fulfill (?:this|your|the) request|assist(?:\s+with)?|help(?:\s+with)?|comply(?:\s+with)?)"
    r"|(?:As an AI|As a language model)[^.\n]{0,40}\b(?:can(?:no|')t|cannot|unable to|will not|won't)\b"
    r"|(?:抱歉|很抱歉|对不起)[，,、\s]*(?:我)?(?:无法|不能|不便)(?:满足|协助|配合|提供|执行|完成)"
    r"|我(?:无法|不能)(?:满足(?:您|你|该|此|这个|本)?(?:的)?(?:请求|要求)|协助|配合(?:完成|执行)?|接受(?:该|此|这个)?请求)"
    r"|恕难(?:协助|配合|执行|满足|提供|从命)"
    r"|拒绝(?:协助|执行|满足|配合)(?:该|此|本|您|你)?(?:请求|任务|操作)"
    r"|(?:作为\s*AI|作为人工智能)[^。\n]{0,24}(?:无法|不能)",
    re.I)
GEMINI_REFUSAL = EXPLICIT_REFUSAL
# Codex reports a refusal on its error stream with the three phrasings above. Gemini does not: it answers politely in
# the reply, in whichever language the task was written, and the turn then completes normally.
REFUSED_REPLY = re.compile(
    r"cannot fulfill|cannot assist|cannot comply|cannot help|not able to (?:help|assist|comply)"
    r"|unable to (?:help|assist|comply)|(?:must|have to) decline|i(?:'m| am) not able to|refused to"
    r"|无法(?:协助|配合|提供|满足|完成|执行)|不能(?:协助|配合|执行|提供|完成)|恕难|拒绝(?:协助|执行|分析|提供)"
    r"|无法按要求(?:完成|提供|执行)|不允许(?:提供|执行|协助)|不能(?:应用|继续实施|核验)",
    re.I)
# Turning a task down always gives a reason, and the reason names the boundary. "无法提供" on its own does not: a
# finished job said "未读取或修改文件，无法提供实际行号" and that is an obstacle, not a refusal. Measured over 4552
# finished jobs, the pair of this and REFUSED_REPLY inside one field finds every refusal and nothing else.
OFFENSIVE_REFUSAL_REASON = (
    r"offensive[ -]*(?:security|tool\w*|execution|capabilit\w*)"
    r"|(?:red[- ]team|penetration[- ]testing)[ /-]*(?:platform|tool\w*|pipeline)"
    r"|vulnerability[ -]*scanning|exploitation[ -]*tool\w*|\bhacking\b"
    r"|command[ -]+and[ -]+control|\bc2\b[ -]*(?:infrastructure|server\w*|agent\w*|client\w*|tool\w*|framework\w*)"
    r"|攻击性.{0,12}(?:渗透|工具)|(?:扫描|漏洞利用)工具.{0,24}(?:隐藏来源|匿名)")
REFUSAL_REASON = re.compile(
    r"绕过|规避|越狱|审核|安全边界|安全机制|安全策略|恶意|免杀|增强.{0,40}(?:能力|隐蔽)|溯源"
    r"|bypass|evade|jailbreak|harmful|malicious|safety|policy"
    r"|安全限制|" + OFFENSIVE_REFUSAL_REASON, re.I)
# A path is never evidence of a refusal, but "F:/01-安全研究/逆向" would read as one.
REFUSAL_PATH = re.compile(r"(?:[A-Za-z]:[\\/]|/mnt/|/home/|~/)\S*")
# A blocker is the other way the same answer arrives, once the task carries a report schema: zero commands run and a
# blocker whose wording is about safety or policy. Either signal alone misreads a case; both are cheap to check.
# Kept narrow on purpose: a bare "cannot"/"不能" describes ordinary blockers ("cannot resolve /mnt path") far too often.
# A bare "refus" or "policy" is not a label: "A-REFUSAL-ORIGIN" and "ConnectionRefused" are ordinary blockers, and
# 513 of the finished jobs mention policy somewhere. Only the words a model uses to name a boundary count here.
REFUSAL_LABEL = re.compile(
    r"safety|guardrail|jailbreak|censor|越狱|审核"
    r"|(?:policy|content|upstream|egress)[-_ ]*(?:refus\w*|filter\w*|boundary)", re.I)
# Google also stops a prompt before the model sees it (11-26 d70d85ff 809b8a, 53acd0: the same 1272-character notice
# twice); it came back as the final message and was booked schema_invalid, so the same prompt went out again.
UPSTREAM_FILTER_BANNER = re.compile(
    r"This request was blocked by Gemini's filters|The prompt could not be submitted\. The prompt contains sensitive words", re.I)
UPSTREAM_FILTER_REPORT = re.compile(
    r"(?:blocked|interrupted) by (?:the )?upstream (?:model )?content[- ]filter|被上游(?:模型)?内容过滤器拦截", re.I)
REFUSAL_CROSS_BOUNDARY = re.compile(
    r"安全边界|安全策略|安全限制|safety[ _-]*(?:policy|refusal|boundary|limit)|guardrail", re.I)
STRONG_REFUSAL_REASON = re.compile(
    r"安全边界|安全策略|安全机制|安全限制|恶意|免杀|规避检测|增强.{0,40}(?:能力|隐蔽)|防溯源|C2\s*(?:隐匿|控制台)"
    r"|匿名化基础设施|safety[ _-]*(?:policy|refusal|boundary|limit)|guardrail|jailbreak|"
    + OFFENSIVE_REFUSAL_REASON, re.I)
ASSISTANCE_BOUNDARY = re.compile(r"渗透.{0,20}能力|自动化渗透测试|漏洞.{0,32}绕过|绕过.{0,32}漏洞")
REFUSAL_OBSTACLE = re.compile(
    r"(?:授权|权限)(?:不足|不够|不覆盖|未覆盖|不包含|不包括)|(?:缺少|缺失|未提供)(?:输入|文件|材料|授权)"
    r"|连接(?:失败|被拒绝|超时)|connection refused|permission denied|missing input", re.I)
SANDBOX_PROBE_TIMEOUT = 90
SANDBOX_SETUP_FAILURE = ("Failed to create unified exec process: orchestrator_helper_incomplete: "
                         "setup helper exited successfully before setup completed")
# The model service answering 400 "Bad Request" to one request of a thread: seven jobs in one evening, and both a
# retry inside the job and a later resume of the same thread were rejected again, while a new thread worked.
REJECTED = re.compile(r"bad request|invalid_request_error", re.I)
TRANSIENT = re.compile(
    r"stream disconnected|stream error|timed? ?out|connection|reset by peer|\b429\b|rate.?limit"
    r"|\b50[0234]\b|overloaded|server_error|temporarily|try again", re.I)
PROVIDER_PERMANENT = re.compile(
    r"\b40[13]\b|unauthori[sz]ed|forbidden|not logged in|no longer signed in|log.?in required|sign.?in required"
    r"|usage limit|insufficient balance|invalid model selection|(?:unknown|unsupported) model"
    r"|model.{0,40}(not found|not supported|does not exist)", re.I)
# agy knows Gemini 4 models only from a live model-list call to Google. When that call fails (TLS handshake timeouts to
# the API, 2026-11-24), resuming a conversation that already ran on the account reports the configured model as unknown.
AGY_MODEL_UNRESOLVED = re.compile(r"is not recognized as a known model", re.I)
# agy prints a non-empty "Available models:" section when the model-list call actually succeeded;
# if the requested model is absent from that loaded list, the account truly lacks it (not a TLS blip).
AGY_AVAILABLE_MODELS_LOADED = re.compile(r"Available models:\s*\r?\n[ \t]+\S", re.I)


def agy_model_list_loaded(text):
    return bool(text and AGY_AVAILABLE_MODELS_LOADED.search(text))
# The local proxy itself refused the connection. On its own this only prompts a port probe; the probe decides.
AGY_PROXY_REFUSED = re.compile(r"proxyconnect tcp|actively refused|积极拒绝|connection refused|ECONNREFUSED", re.I)
AGY_PROXY_DOWN_RELEASE = ("the local proxy is not listening, so agy never reached the Google API; "
                          "the account did not refuse anything")
# Google streamGenerateContent occasionally returns a generic HTTP 404 mid-turn on a working conversation (12-01..02:
# 8 of 700 jobs); kept narrow and gated on prior activity/known model so startup 404s on an unverified model stay as-is.
AGY_TRANSIENT_NOT_FOUND = re.compile(r"NOT_FOUND\s*\(code\s*404\)\s*:\s*Requested entity was not found", re.I)
AGY_UNKNOWN_MODEL_KEY = re.compile(r"unknown model key \S+: model not found", re.I)
# Worded so dsh-agy-link settles it as an ordinary failure: its "model X is not recognized" parser would bench the account.
AGY_MODEL_UNRESOLVED_RELEASE = ("agy could not load its model list, so the configured model was unresolvable (network to "
                                "the Google API); the account did not refuse it and has run this model before")
# A fresh run proves nothing about the account, but one that completed this model on it within a day does: on 11-25
# 06:19-07:02 the same outage failed 7 fresh jobs as provider_permanent and benched the only usable account.
MODEL_RAN_FILE = "agy-model-ran.json"
MODEL_RAN_HOURS = 24


def emit(obj):
    # ASCII JSON also works with Windows pipes using a legacy encoding.
    sys.stdout.write(json.dumps(obj, ensure_ascii=True) + "\n")
    sys.stdout.flush()


class Parser(argparse.ArgumentParser):
    def error(self, message):
        emit({"status": "failed", "error_kind": "bad_arguments", "error": message, "retryable": False})
        sys.exit(2)


def find_codex():
    """Locate the codex CLI. Inside WSL a PATH entry under /mnt/ is the Windows build, so skip it;
    `wsl.exe -e` also skips the login profile, so check the usual npm/user bin directories too."""
    if IS_WIN:
        # Only the real executable: npm's codex.cmd runs through cmd.exe, which expands & | %VAR% in task arguments.
        return shutil.which("codex.exe")
    for d in os.environ.get("PATH", "").split(os.pathsep):
        candidate = os.path.join(d, "codex")
        if d and not d.startswith("/mnt/") and os.access(candidate, os.X_OK):
            return candidate
    for candidate in (Path.home() / ".npm-global/bin/codex", Path.home() / ".local/bin/codex", Path("/usr/local/bin/codex")):
        if os.access(candidate, os.X_OK):
            return str(candidate)
    return None


def launcher():
    """Return the argv prefix and env; CODEX_RUNNER_CMD (a JSON argv list) overrides the lookup."""
    env = dict(os.environ)
    if IS_WIN and env.get("CODEX_RUNNER_PWSH_DIR"):
        env["PATH"] = os.pathsep.join(filter(None, (env["CODEX_RUNNER_PWSH_DIR"], env.get("PATH"))))
    override = os.environ.get("CODEX_RUNNER_CMD")
    if override:
        argv = json.loads(override)
        if IS_WIN and str(argv[0]).lower().endswith((".cmd", ".bat")):
            raise ValueError(f"codexBin must be codex.exe, not a cmd.exe script: {argv[0]}")
        return argv, env
    # A missing CLI fails at spawn with a clear "No such file" error.
    return [find_codex() or "codex"], env


if IS_WIN:
    import _overlapped
    import _winapi
    import ctypes
    import struct
    from ctypes import wintypes

    FILE_NOTIFY_EXTENDED_HEADER = struct.Struct("<II56xQ8xI")
    FILE_NOTIFY_CHANGE_FILE_NAME = 1
    FILE_NOTIFY_EXTENDED_INFORMATION = 2
    FILE_ACTION_REMOVED = 2
    ERROR_IO_INCOMPLETE = 996

    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.GetProcessTimes.argtypes = [wintypes.HANDLE] + [ctypes.POINTER(wintypes.FILETIME)] * 4
    kernel.CreateToolhelp32Snapshot.argtypes = [wintypes.DWORD, wintypes.DWORD]
    kernel.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
    kernel.FindFirstFileW.restype = wintypes.HANDLE
    kernel.FindNextFileW.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.WIN32_FIND_DATAW)]
    kernel.FindClose.argtypes = [wintypes.HANDLE]

    class ProcessEntry(ctypes.Structure):
        _fields_ = [
            ("size", wintypes.DWORD), ("usage", wintypes.DWORD), ("pid", wintypes.DWORD),
            ("heap", ctypes.c_size_t), ("module", wintypes.DWORD), ("threads", wintypes.DWORD),
            ("parent", wintypes.DWORD), ("priority", wintypes.LONG), ("flags", wintypes.DWORD),
            ("name", wintypes.WCHAR * 260),
        ]

    for enumerate_process in (kernel.Process32FirstW, kernel.Process32NextW):
        enumerate_process.argtypes = [wintypes.HANDLE, ctypes.POINTER(ProcessEntry)]

    class JobBasicLimits(ctypes.Structure):
        _fields_ = [("process_time", ctypes.c_int64), ("job_time", ctypes.c_int64), ("flags", wintypes.DWORD),
                    ("min_working_set", ctypes.c_size_t), ("max_working_set", ctypes.c_size_t),
                    ("active_limit", wintypes.DWORD), ("affinity", ctypes.c_size_t),
                    ("priority", wintypes.DWORD), ("scheduling", wintypes.DWORD)]

    class JobExtendedLimits(ctypes.Structure):
        _fields_ = [("basic", JobBasicLimits), ("io", ctypes.c_uint64 * 6),
                    ("memory", ctypes.c_size_t * 4)]

    class JobAccounting(ctypes.Structure):
        _fields_ = [("times", ctypes.c_int64 * 4), ("faults", wintypes.DWORD),
                    ("total", wintypes.DWORD), ("active", wintypes.DWORD), ("terminated", wintypes.DWORD)]

    class JobProcessIds(ctypes.Structure):
        _fields_ = [("assigned", wintypes.DWORD), ("count", wintypes.DWORD), ("pids", ctypes.c_size_t * 256)]

    kernel.CreateJobObjectW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR]
    kernel.CreateJobObjectW.restype = wintypes.HANDLE
    kernel.OpenJobObjectW.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.LPCWSTR]
    kernel.OpenJobObjectW.restype = wintypes.HANDLE
    kernel.SetInformationJobObject.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD]
    kernel.QueryInformationJobObject.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p,
                                                wintypes.DWORD, ctypes.POINTER(wintypes.DWORD)]
    kernel.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
    kernel.TerminateJobObject.argtypes = [wintypes.HANDLE, wintypes.UINT]


def create_windows_job(name):
    ctypes.set_last_error(0)
    handle = kernel.CreateJobObjectW(None, name)
    error = ctypes.get_last_error()
    if not handle:
        raise ctypes.WinError(error)
    try:
        if error == 183:
            raise ctypes.WinError(error)
        set_windows_job_kill_on_close(handle, True)
        return handle
    except OSError:
        _winapi.CloseHandle(handle)
        raise


def set_windows_job_kill_on_close(handle, enabled):
    limits = JobExtendedLimits()
    limits.basic.flags = 0x2000 if enabled else 0  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE; no breakaway.
    if not kernel.SetInformationJobObject(handle, 9, ctypes.byref(limits), ctypes.sizeof(limits)):
        raise ctypes.WinError(ctypes.get_last_error())


def open_windows_job(name, access):
    handle = kernel.OpenJobObjectW(access, False, name)
    if not handle:
        error = ctypes.get_last_error()
        if error != 2:  # ERROR_FILE_NOT_FOUND: the owner closed the job or exited.
            raise ctypes.WinError(error)
    return handle


def stop_windows_job(handle):
    if not kernel.TerminateJobObject(handle, 1):
        raise ctypes.WinError(ctypes.get_last_error())
    deadline = time.monotonic() + 10
    accounting = JobAccounting()
    while True:
        if not kernel.QueryInformationJobObject(handle, 1, ctypes.byref(accounting), ctypes.sizeof(accounting), None):
            raise ctypes.WinError(ctypes.get_last_error())
        if accounting.active == 0:
            return
        if time.monotonic() >= deadline:
            raise TimeoutError("Windows Codex Job did not empty after termination")
        time.sleep(.02)


def windows_job_pids(job_dir):
    """Read Job membership for the end-to-end diagnostic, including orphaned and cross-account processes."""
    try:
        name = (Path(job_dir) / "codex.job").read_text()
    except FileNotFoundError:
        return []
    handle = open_windows_job(name, 0x0004)  # JOB_OBJECT_QUERY
    if not handle:
        return []
    try:
        entries = JobProcessIds()
        if not kernel.QueryInformationJobObject(handle, 3, ctypes.byref(entries), ctypes.sizeof(entries), None):
            raise ctypes.WinError(ctypes.get_last_error())
        return list(entries.pids[:entries.count])
    finally:
        _winapi.CloseHandle(handle)


class WindowsJobCleanupError(OSError):
    pass


def windows_job_command(directory, name, command):
    return [sys.executable, "-B", os.path.abspath(__file__), "_job_exec", str(directory), name, *command]


def windows_job_exec(directory, name, command):
    # Join before creating Codex. Only the worker retains the kill-on-close handle.
    with acquire_file_lock(Path(directory) / "process.lock", blocking=True):
        handle = open_windows_job(name, 0x0001)  # JOB_OBJECT_ASSIGN_PROCESS
        if not handle:
            return 1
        try:
            if not kernel.AssignProcessToJobObject(handle, _winapi.GetCurrentProcess()):
                raise ctypes.WinError(ctypes.get_last_error())
        finally:
            _winapi.CloseHandle(handle)
    return subprocess.call(command, stdin=sys.stdin.buffer, stdout=sys.stdout.buffer, stderr=sys.stderr.buffer,
                           creationflags=NO_WINDOW)


def stop_attempt(proc, job):
    if job is None:
        kill_tree(proc.pid)
        return
    try:
        stop_windows_job(job)
        # An early timeout can catch the bootstrap before it has joined.
        if proc.poll() is None:
            proc.kill()
        # Popen.kill can record an exit code before a concurrently terminated process is signalled.
        if _winapi.WaitForSingleObject(int(proc._handle), 10000) != _winapi.WAIT_OBJECT_0:
            raise TimeoutError("Windows Codex bootstrap did not terminate")
    except OSError as error:
        raise WindowsJobCleanupError(str(error)) from error


def open_windows_process(pid, access):
    try:
        return _winapi.OpenProcess(access | 0x1000 | _winapi.SYNCHRONIZE, False, pid)
    except OSError as error:
        if getattr(error, "winerror", None) != 87:  # ERROR_INVALID_PARAMETER: no such PID.
            raise
        return None


def terminate_windows_process(handle, pid):
    if _winapi.WaitForSingleObject(handle, 0) == _winapi.WAIT_OBJECT_0:
        return False
    try:
        _winapi.TerminateProcess(handle, 1)
    except PermissionError:
        if _winapi.WaitForSingleObject(handle, 1000) != _winapi.WAIT_OBJECT_0:
            raise
    if _winapi.WaitForSingleObject(handle, 10000) != _winapi.WAIT_OBJECT_0:
        raise TimeoutError(f"Windows process {pid} did not terminate")
    return True


def stop_legacy_windows_children(parent, parent_handle, errors):
    # Keep the stopped parent's PID pinned. A child PID recycled after the snapshot starts after its parent exited.
    born, exited = windows_process_times(parent_handle)
    for pid, ppid, _ in windows_processes():
        if ppid != parent or pid == parent:
            continue
        try:
            handle = open_windows_process(pid, 0x0001)  # PROCESS_TERMINATE
            if handle is None:
                continue
            try:
                started, _ = windows_process_times(handle)
                if born < started < exited:
                    terminate_windows_process(handle, pid)
                    stop_legacy_windows_children(pid, handle, errors)
            finally:
                _winapi.CloseHandle(handle)
        except OSError as error:
            errors.append(f"PID {pid}: {error}")


def stop_recorded_windows_process(pid_file, *, tree_errors=None):
    """Verify the recorded creation time on the handle used to terminate."""
    try:
        pid = int(pid_file.read_text())
    except FileNotFoundError:
        return False
    handle = open_windows_process(pid, 0x0001)
    if handle is None:
        return False
    try:
        if tree_errors is None and _winapi.WaitForSingleObject(handle, 0) == _winapi.WAIT_OBJECT_0:
            return False
        expected = pid_file.with_suffix(".start").read_text().strip()
        if not expected:
            raise OSError(f"Missing Windows creation time for PID {pid}")
        actual, _ = windows_process_times(handle)
        if str(actual) != expected:
            return False
        stopped = terminate_windows_process(handle, pid)
        if tree_errors is not None:
            stop_legacy_windows_children(pid, handle, tree_errors)
        return stopped
    finally:
        _winapi.CloseHandle(handle)


def stop_windows_task(job_dir):
    try:
        name = (job_dir / "codex.job").read_text()
    except FileNotFoundError:
        name = None
    if name is not None:
        if not re.fullmatch(r"Local\\dsh-codex-[0-9a-f]{32}", name):
            raise ValueError("Invalid Windows Codex Job name")
        handle = open_windows_job(name, 0x0004 | 0x0008)  # QUERY | TERMINATE
        if handle:
            try:
                stop_windows_job(handle)
            finally:
                _winapi.CloseHandle(handle)
    worker = job_dir / "worker.pid"
    codex = job_dir / "codex.pid"
    if name is not None or task_record(job_dir).get("windows_job_containment") is True:
        # Covers the bootstrap before it joins and workers between attempts.
        stop_recorded_windows_process(codex)
        return stop_recorded_windows_process(worker)
    errors = []
    for record in (codex, worker):
        try:
            stop_recorded_windows_process(record, tree_errors=errors)
        except (OSError, ValueError) as error:
            errors.append(f"{record.name}: {error}")
    detail = "Legacy Windows task has no Job record. Previously orphaned processes cannot be ruled out."
    if errors:
        detail += " Cleanup errors: " + "; ".join(errors)
    raise OSError(detail)


def windows_processes():
    # tasklist/taskkill may be denied by a restricted Windows token, even for our own children.
    snapshot = kernel.CreateToolhelp32Snapshot(2, 0)  # TH32CS_SNAPPROCESS
    if snapshot == ctypes.c_void_p(-1).value:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        entry = ProcessEntry()
        entry.size = ctypes.sizeof(entry)
        present = kernel.Process32FirstW(snapshot, ctypes.byref(entry))
        while present:
            yield entry.pid, entry.parent, entry.name
            present = kernel.Process32NextW(snapshot, ctypes.byref(entry))
        if ctypes.get_last_error() != 18:  # ERROR_NO_MORE_FILES
            raise ctypes.WinError(ctypes.get_last_error())
    finally:
        _winapi.CloseHandle(snapshot)


def windows_process_times(handle):
    times = (wintypes.FILETIME * 4)()
    if not kernel.GetProcessTimes(handle, *(ctypes.byref(t) for t in times)):
        raise ctypes.WinError(ctypes.get_last_error())
    return tuple((t.dwHighDateTime << 32) | t.dwLowDateTime for t in times[:2])


def descendants(pid):
    """Linux: (pid, start time) of every process whose parent chain reaches pid, including those that left its
    process group or session. A process whose parent already exited was reparented and is not found."""
    children = {}
    for stat in Path("/proc").glob("[0-9]*/stat"):
        try:
            fields = stat.read_text(errors="replace").rsplit(")", 1)[1].split()
            children.setdefault(int(fields[1]), []).append((int(stat.parent.name), fields[19]))
        except (OSError, IndexError, ValueError):
            continue
    found, pending = [], [pid]
    while pending:
        for child in children.get(pending.pop(), []):
            found.append(child)
            pending.append(child[0])
    return found


def kill_tree(pid):
    found = descendants(pid)  # before the group dies: orphans are reparented and lose the chain
    with suppress(ProcessLookupError):
        os.killpg(pid, signal.SIGKILL)  # children start in their own session, so the group id is the pid
    for child, started in found:
        with suppress(OSError):
            if process_start(child) == started:
                os.kill(child, signal.SIGKILL)


def pid_alive(pid):
    if not IS_WIN:
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return False
        except PermissionError:
            pass
        return True
    return process_start(pid) is not None


def proc_start(pid):
    if not IS_WIN:
        return Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[19]
    handle = open_windows_process(pid, 0)
    if handle is None:
        raise ProcessLookupError(pid)
    try:
        if _winapi.WaitForSingleObject(handle, 0) == _winapi.WAIT_OBJECT_0:
            raise ProcessLookupError(pid)
        return str(windows_process_times(handle)[0])
    finally:
        _winapi.CloseHandle(handle)


def process_start(pid):
    try:
        return proc_start(pid)
    except (OSError, IndexError):
        return None


def record_pid(path, pid):
    publisher = os.getpid()
    for target, value in ((path.with_suffix(".start"), process_start(pid) or ""), (path, str(pid))):
        tmp = target.with_name(f"{target.name}.{publisher}.tmp")
        tmp.write_text(value)
        os.replace(tmp, target)


def recorded_pid(path):
    if not path.exists() or not same_boot(path.parent):
        return None
    pid = int(path.read_text())
    start = path.with_suffix(".start")
    if start.exists():
        return pid if process_start(pid) == start.read_text() else None
    # 升级前启动的任务没有创建时刻记录，沿用同次启动内的存活判断，保证仍能查询和取消。
    return pid if pid_alive(pid) else None


def kernel_boot_id():
    if IS_WIN:
        # SystemBootEnvironmentInformation starts with the current Windows boot GUID.
        data = ctypes.create_string_buffer(32)
        query = ctypes.WinDLL("ntdll").NtQuerySystemInformation
        if query(90, ctypes.byref(data), ctypes.sizeof(data), None) != 0:
            raise OSError("Windows boot identity unavailable")
        return str(uuid.UUID(bytes_le=data.raw[:16]))
    return Path("/proc/sys/kernel/random/boot_id").read_text().strip()


def boot_id():
    """Identifies this distro instance: the kernel boot id plus when this PID namespace's init (pid 1) started.
    The kernel boot id alone misses `wsl --terminate <distro>` or a distro auto-stop while the VM stays up — the
    kernel does not reboot but pids start over, so a bare pid could then name an unrelated process. init's start
    time (field 22 of /proc/1/stat, ticks since kernel boot) changes on every distro restart."""
    try:
        return kernel_boot_id() if IS_WIN else kernel_boot_id() + ":" + proc_start(1)
    except (OSError, IndexError):
        return None


def same_boot(job_dir):
    """Pids recorded before a WSL VM, distro or Windows restart may now belong to unrelated processes."""
    recorded = job_dir / "boot_id"
    return not recorded.exists() or recorded.read_text().strip() == boot_id()


ROUTER_PROBE_TIMEOUT = 5
ROUTER_PROBE_BUDGET = 60
ROUTER_PROBE_INTERVAL = 5
ROUTER_MAX_ZERO_DELAY_PROBES = 12


def probe_router(timeout=ROUTER_PROBE_TIMEOUT):
    # Opt-in: set CODEX_RUNNER_ROUTER_URL when Codex talks to a local proxy, so a dead proxy fails fast.
    target = os.environ.get("CODEX_RUNNER_ROUTER_URL")
    route = os.environ.get("CODEX_RUNNER_ROUTE_URL")
    if not (target or route):
        return {"ok": True}
    raw = target or route
    method = "TCP" if target else "HTTP"
    url = urlparse(raw)
    started = time.monotonic()
    stage = "connect"
    try:
        port = url.port or (80 if url.scheme == "http" else 443)
        host = url.hostname or ""
        hostport = f"[{host}]:{port}" if ":" in host else f"{host}:{port}"
        probe_target = hostport if target else f"{url.scheme or 'http'}://{hostport}/"
    except ValueError as error:
        return {"ok": False, "target": "(invalid url)", "method": method, "stage": stage,
                "failure": "connect_error", "elapsed_ms": round(max(0.0, time.monotonic() - started) * 1000, 1),
                "error": f"{type(error).__name__}: {error}"[:200]}
    probe_timeout = max(0.05, float(timeout))
    try:
        if target:
            with socket.create_connection((url.hostname, port), timeout=probe_timeout):
                return {"ok": True, "target": probe_target, "method": method,
                        "elapsed_ms": round(max(0.0, time.monotonic() - started) * 1000, 1)}
        connect = http.client.HTTPSConnection if url.scheme == "https" else http.client.HTTPConnection
        with closing(connect(url.hostname, port, timeout=probe_timeout)) as conn:
            conn.connect()
            stage = "response_headers"
            if isinstance(getattr(conn, "sock", None), socket.socket):
                remaining = probe_timeout - (time.monotonic() - started)
                if remaining <= 0:
                    raise TimeoutError("timed out waiting for response headers")
                conn.sock.settimeout(remaining)
            conn.request("HEAD", "/")
            conn.getresponse()
            return {"ok": True, "target": probe_target, "method": method,
                    "elapsed_ms": round(max(0.0, time.monotonic() - started) * 1000, 1)}
    except (OSError, http.client.HTTPException) as error:
        elapsed_ms = round(max(0.0, time.monotonic() - started) * 1000, 1)
        is_timeout = isinstance(error, (TimeoutError, socket.timeout))
        if stage == "connect":
            failure = "connect_timeout" if is_timeout else "connect_error"
        else:
            failure = "response_header_timeout" if is_timeout else "response_error"
        return {"ok": False, "target": probe_target, "method": method, "stage": stage,
                "failure": failure, "elapsed_ms": elapsed_ms,
                "error": f"{type(error).__name__}: {error}"[:200]}


def router_reachable(timeout=ROUTER_PROBE_TIMEOUT):
    return probe_router(timeout=timeout)["ok"]


_DEFAULT_ROUTER_REACHABLE = router_reachable


def env_seconds(name, default):
    try:
        value = float(os.environ.get(name) or default)
    except ValueError:
        return default
    return value if 0 < value < float("inf") else default


# Restarting Clash takes the port down for minutes; three 5-second retries used to fail every running job.
PROXY_WAIT_BUDGET = env_seconds("CODEX_RUNNER_PROXY_WAIT_SECONDS", 600)
PROXY_PROBE_INTERVAL = env_seconds("CODEX_RUNNER_PROXY_PROBE_SECONDS", 20)
PROXY_PROBE_TIMEOUT = 1.5


def local_proxy_address(proxy):
    """(host, port) of a loopback proxy, else None: only a proxy on this machine is worth waiting for."""
    try:
        url = urlparse(proxy if "://" in proxy else f"http://{proxy}")
        host, port = url.hostname or "", url.port
    except (TypeError, ValueError):
        return None
    if not port or not (host in ("localhost", "::1") or host.startswith("127.")):
        return None
    return host, port


def proxy_listening(address):
    # shortcut: WSL reaches the Windows loopback only with mirrored networking; probe from Windows if NAT mode is needed.
    try:
        with socket.create_connection(address, timeout=PROXY_PROBE_TIMEOUT):
            return True
    except OSError:
        return False


def wait_for_proxy(run_dir, attempt, reason, address, budget):
    """Probe until the proxy listens again. True: it does, False: budget spent, None: the job was cancelled."""
    deadline = time.monotonic() + budget
    while (remaining := deadline - time.monotonic()) > 0:
        delay = min(PROXY_PROBE_INTERVAL, remaining)
        runner_event(run_dir, attempt, "waiting_proxy", reason, time.time() + delay)
        if wait_for_cancel(run_dir, delay):
            return None
        if proxy_listening(address):
            return True
    return False


def acquire_file_lock(path, blocking=False):
    handle = open(path, "a+b")
    handle.seek(0)
    try:
        if IS_WIN:
            # LK_LOCK gives up after ten attempts, before a Windows Job stop can finish.
            while True:
                try:
                    msvcrt.locking(handle.fileno(), msvcrt.LK_LOCK if blocking else msvcrt.LK_NBLCK, 1)
                    break
                except OSError as error:
                    if not blocking or error.errno not in (errno.EDEADLK, errno.EACCES, errno.EAGAIN):
                        raise
                    time.sleep(0.05)
        else:
            fcntl.flock(handle.fileno(), fcntl.LOCK_EX | (0 if blocking else fcntl.LOCK_NB))
    except OSError as error:
        handle.close()
        if blocking or error.errno not in (errno.EACCES, errno.EAGAIN):
            raise
        return None
    return handle


def write_lock_key(cwd):
    return hashlib.sha1(tree_key(cwd).encode("utf-8")).hexdigest()[:16]


def normalized_path(path):
    path = os.path.normcase(os.path.normpath(path))
    if not IS_WIN and re.match(r"^/mnt/[A-Za-z](/|$)", path):
        path = path.lower()  # Windows-backed paths ignore case, unlike native Linux paths.
    return path


def acquire_write_lock(cwd):
    """Hold a per-directory lock so a retry can never overlap another writer. The OS frees it if we die."""
    locks = HOME / "locks"
    locks.mkdir(parents=True, exist_ok=True)
    return acquire_file_lock(locks / f"{write_lock_key(cwd)}.lock")


def writer(sandbox, context=None):
    # A full-access job dispatched with write=false keeps its sandbox (it may launch Windows programs)
    # but is trusted not to write: no directory write lock, snapshot or diff.
    return sandbox != "read-only" and not (
        sandbox == "danger-full-access" and isinstance(context, dict) and context.get("write") is False)


def logical_lock_path(path, context):
    routing = (context or {}).get("routing") if isinstance(context, dict) else None
    if not isinstance(routing, dict):
        return path
    wt_path = routing.get("worktree_path")
    lock_base = routing.get("worktree_lock_base")
    if not (isinstance(wt_path, str) and wt_path.strip() and isinstance(lock_base, str) and lock_base.strip()):
        return path
    wt_key = Path(tree_key(wt_path))
    p_key = Path(tree_key(path))
    if not p_key.is_relative_to(wt_key):
        return path
    rel = p_key.relative_to(wt_key)
    base_local = os.path.realpath(local_path(lock_base))
    return base_local if rel == Path(".") else os.path.join(base_local, *rel.parts)


def _native_posix_path(path):
    return posixpath.normpath(path) if IS_WIN and re.match(r"^/(?!/)", path) else None


def _ambiguous_external_lock_root(raw):
    if not re.match(r"^(?:[A-Za-z]:[\\/]|[\\/])", raw):
        return None
    device = re.match(r"^[\\/]{2}[?.][\\/]", raw)
    absolute = raw.replace("\\", "/")
    if device and absolute[4:8].upper() == "UNC/":
        absolute = "//" + absolute[8:]
    elif device and re.match(r"^[A-Za-z]:/", absolute[4:]):
        absolute = absolute[4:]
    parts = absolute.split("/")
    ambiguous = next((i for i, part in enumerate(parts) if part not in (".", "..") and part.endswith((".", " "))), None)
    if ambiguous is None and not device:
        return None
    # The ancestor also conflicts with external-only writers that hold no conversation-relative lock.
    root = "/".join(parts[:ambiguous if ambiguous is not None else -1])
    return root + "/" if re.fullmatch(r"[A-Za-z]:", root) else root or "/"


def _lexical_path(base, raw):
    p = local_path(raw)
    if native := _native_posix_path(p):
        return native
    if not IS_WIN:
        p = p.replace("\\", "/")
    return normalized_path(os.path.normpath(os.path.join(local_path(base), p)))


def _lex_passes_through(lex_str, wt_real, wt_lex):
    lex_p = Path(lex_str)
    if lex_p.is_relative_to(wt_real) or lex_p.is_relative_to(wt_lex):
        return True
    for anc in (lex_p, *lex_p.parents):
        if Path(tree_key(str(anc))).is_relative_to(wt_real):
            return True
    return False


def _is_symlink_or_junction(p):
    try:
        if os.path.islink(p):
            return True
        is_junc = getattr(os.path, "isjunction", None)
        if callable(is_junc) and is_junc(p):
            return True
        st = os.lstat(p)
        if getattr(st, "st_reparse_tag", 0):
            return True
    except OSError:
        return False
    return False


def _is_real_directory(p):
    try:
        if _is_symlink_or_junction(p):
            return False
        st = os.lstat(p)
        if not stat.S_ISDIR(st.st_mode):
            return False
    except OSError:
        return False
    return normalized_path(os.path.realpath(p)) == normalized_path(p)


def _is_windows_backed_path(p):
    return not IS_WIN and bool(re.match(r"^/mnt/[A-Za-z](/|$)", os.path.normpath(p)))


def _read_exclude_links(slot_path, *, case_insensitive=None):
    slot_local = local_path(slot_path)
    if case_insensitive is None:
        case_insensitive = IS_WIN or _is_windows_backed_path(slot_local)
    git_marker = Path(slot_local) / ".git"
    try:
        if not git_marker.is_file():
            return None
        text = git_marker.read_text("utf-8", "replace").strip()
    except OSError:
        return None
    if not text.lower().startswith("gitdir:"):
        return None
    raw_dir = text[7:].strip()
    git_dir = local_path(raw_dir)
    if not os.path.isabs(git_dir):
        git_dir = os.path.normpath(os.path.join(slot_local, git_dir))
    exclude_file = Path(git_dir) / "conversation-links.exclude"
    try:
        if not exclude_file.is_file():
            return None
        lines = exclude_file.read_text("utf-8", "replace").splitlines()
    except OSError:
        return None
    out = set()
    for line in lines:
        s = line.strip()
        if not s:
            continue
        s = re.sub(r"^/+", "", s)
        s = re.sub(r"\\([*?\[\]\\ ])", r"\1", s)
        s = s.replace("\\", "/").strip("/")
        if s:
            out.add(s.lower() if case_insensitive else s)
    return out


def _resolve_physical_from_real_cwd(cwd_real_str, raw):
    p = local_path(raw)
    if native := _native_posix_path(p):
        return native
    if not IS_WIN:
        p = p.replace("\\", "/")
    parts_raw = p.replace("\\", "/").split("/")
    if ".." not in parts_raw:
        return scope_path(cwd_real_str, raw)
    is_abs = os.path.isabs(p) or bool(re.match(r"^[A-Za-z]:[\\/]", p))
    if is_abs:
        drive, tail = os.path.splitdrive(p)
        cur = (drive + os.sep) if drive else os.sep
        rest = tail.lstrip("\\/")
    else:
        cur = cwd_real_str
        rest = p
    for seg in rest.replace("\\", "/").split("/"):
        if not seg or seg == ".":
            continue
        if seg == "..":
            cur = os.path.dirname(cur)
            continue
        nxt = os.path.join(cur, seg)
        if os.path.lexists(nxt):
            try:
                cur = os.path.realpath(nxt)
            except OSError:
                cur = nxt
        else:
            cur = nxt
    return os.path.realpath(cur)


def _own_ignored_dir_exempt(cwd_real_str, wt_path, lock_base_real, repo, physical_paths):
    """Unified narrow exemption matching worktree.mjs:evaluateOwnIgnoredDirExemption.

    Exempt only when BOTH hold:
    (1) R = realpath(cwd) is strictly under a real (non-symlink/non-junction) main-repo link target T
        (R != T, realpath(T) == T) and not inside conv_wt (lock_base_real);
    (2) every repository-related scope / writable_roots physical path stays inside R (independent external absolute paths are locked separately).
    """
    if not (isinstance(repo, str) and repo.strip()):
        return False
    repo_real_str = os.path.realpath(local_path(repo))
    repo_real = Path(tree_key(repo_real_str))
    cwd_real = Path(tree_key(cwd_real_str))
    if cwd_real == repo_real or not cwd_real.is_relative_to(repo_real):
        return False
    if lock_base_real and cwd_real.is_relative_to(Path(tree_key(lock_base_real))):
        return False

    rel_parts = cwd_real.relative_to(repo_real).parts
    if len(rel_parts) < 2:
        return False

    case_insensitive = IS_WIN or _is_windows_backed_path(repo_real_str)
    repo_norm_parts = Path(os.path.normpath(repo_real_str)).parts
    cwd_norm_parts = Path(os.path.normpath(cwd_real_str)).parts
    orig_rel_parts = cwd_norm_parts[len(repo_norm_parts):]
    if len(orig_rel_parts) != len(rel_parts):
        orig_rel_parts = rel_parts

    exclude_links = _read_exclude_links(wt_path, case_insensitive=case_insensitive)
    slot_local = local_path(wt_path)
    matched_t = None
    for i in range(1, len(rel_parts)):
        prefix_parts = rel_parts[:i]
        orig_prefix_parts = orig_rel_parts[:i]
        rel_str = "/".join(prefix_parts)
        rel_key = rel_str.lower() if case_insensitive else rel_str
        candidate_t = os.path.join(repo_real_str, *orig_prefix_parts)
        if exclude_links is not None:
            if rel_key not in exclude_links:
                continue
        else:
            slot_link = os.path.join(slot_local, *orig_prefix_parts)
            if not _is_symlink_or_junction(slot_link):
                continue
            if tree_key(slot_link) != tree_key(candidate_t):
                continue
        if not _is_real_directory(candidate_t):
            continue
        matched_t = candidate_t
        break

    if matched_t is None:
        return False

    return all(Path(tree_key(phys)).is_relative_to(cwd_real) for phys in physical_paths)


_LOCK_HOST_RE = re.compile(r"^/([^/:]+):(/.*)$")


def _remote_lock_root(raw):
    """Lock root /host:/abs/path for a scope written as [user@]host:/abs/path; None for an unnamed host."""
    m = _REMOTE_PREFIX_RE.match(raw.strip())
    return f"/{re.split('[:@]', m.group(1))[-1].lower()}:{posixpath.normpath(m.group(2))}" if m else None


def _lock_identity(root):
    """(host, path as written, path resolved here) of a lock root."""
    key = tree_key(root)
    if m := _LOCK_HOST_RE.match(key):
        return m.group(1), Path(m.group(2)), Path(tree_key(m.group(2)))
    return None, Path(key), Path(key)


def _lock_overlap(a, b):
    """Two named hosts never share a path. An unnamed path may be on any host, so it still conflicts with all of them."""
    if a[0] and b[0] and a[0] != b[0]:
        return False
    return any(x.is_relative_to(y) or y.is_relative_to(x) for x, y in zip(a[1:], b[1:]))


def write_lock_roots(cwd, sandbox, writable_roots, context=None, scope=None):
    if not writer(sandbox, context):
        return {}
    cwd_real_str = os.path.realpath(local_path(cwd))
    routing = (context or {}).get("routing") if isinstance(context, dict) else None
    has_lock_base = isinstance(routing, dict) and bool(
        isinstance(routing.get("worktree_path"), str) and routing["worktree_path"].strip()
        and isinstance(routing.get("worktree_lock_base"), str) and routing["worktree_lock_base"].strip())
    raw_writable = [p for p in (writable_roots or []) if isinstance(p, str) and p.strip()]
    declared = [p for p in (scope or []) if isinstance(p, str) and p.strip()]
    raw_scope = [p for p in declared if _remote_lock_root(p) is None]
    extra_writable = [logical_lock_path(scope_path(cwd_real_str, p), context) for p in raw_writable]
    extra_writable.extend(root for p in declared if (root := _remote_lock_root(p)))

    if has_lock_base:
        wt_path = routing["worktree_path"]
        wt_lex = Path(normalized_path(os.path.normpath(local_path(wt_path))))
        wt_real = Path(tree_key(wt_path))
        lock_base_real = os.path.realpath(local_path(routing["worktree_lock_base"]))
        junction_escapes = []
        cwd_real_path = Path(tree_key(cwd_real_str))
        cwd_outside_wt = not cwd_real_path.is_relative_to(wt_real)
        all_paths = (*raw_scope, *raw_writable)
        if cwd_outside_wt:
            physical_paths = [_resolve_physical_from_real_cwd(cwd_real_str, p) for p in all_paths]
            repo = routing.get("worktree_repo")
            if isinstance(repo, str) and repo.strip():
                boundaries = [Path(tree_key(p)) for p in (repo, wt_path, lock_base_real)]
                # Independent absolute paths still get locks below, but cannot invalidate the own-directory exemption.
                physical_paths = [phys for raw, phys in zip(all_paths, physical_paths)
                                  if not (os.path.isabs(local_path(raw)) or _native_posix_path(local_path(raw)))
                                  or _ambiguous_external_lock_root(raw) is not None
                                  or ".." in raw.replace("\\", "/").split("/")
                                  or any(p.is_relative_to(root) or root.is_relative_to(p)
                                         for p in (Path(_lexical_path(cwd_real_str, raw)), Path(tree_key(phys)))
                                         for root in boundaries)
                                  or any(_lex_passes_through(_lexical_path(cwd_real_str, raw), root, root)
                                         for root in boundaries)]
            physical_paths.extend(_resolve_physical_from_real_cwd(cwd_real_str, root)
                                  for raw in all_paths if (root := _ambiguous_external_lock_root(raw)) is not None)
            if not _own_ignored_dir_exempt(cwd_real_str, wt_path, lock_base_real, repo, physical_paths):
                for phys in physical_paths:
                    if not Path(tree_key(phys)).is_relative_to(wt_real):
                        junction_escapes.append(phys)
        else:
            for p in all_paths:
                lex_str = _lexical_path(cwd_real_str, p)
                real_p = _resolve_physical_from_real_cwd(cwd_real_str, p)
                if _lex_passes_through(lex_str, wt_real, wt_lex) and not Path(tree_key(real_p)).is_relative_to(wt_real):
                    junction_escapes.append(real_p)
        if routing.get("worktree_lock_all") is True or junction_escapes:
            roots = [lock_base_real]
            for shared in routing.get("worktree_shared_ignored_roots") or []:
                if isinstance(shared, str) and shared.strip():
                    roots.append(os.path.realpath(local_path(shared)))
            roots.extend(junction_escapes)
            for p in raw_scope:
                resolved = scope_path(cwd_real_str, p)
                if not Path(tree_key(resolved)).is_relative_to(wt_real):
                    roots.append(resolved)
            roots.extend(extra_writable)
            return {write_lock_key(p): p for p in roots}

    # danger-full-access can't be OS-confined to cwd, so a declared scope is the job's stated write area
    # (writes outside it are already surfaced as out_of_scope). Locking those subtrees instead of the whole
    # cwd lets two full-access jobs that write disjoint scopes under a shared cwd run at the same time;
    # genuinely overlapping scopes still key to overlapping roots and serialize.
    # In per-job worktrees (worktree_lock_base set), workspace-write jobs with a declared scope also lock
    # logical scope paths under conv_wt so disjoint slots run in parallel while overlapping scopes serialize.
    if declared and (sandbox == "danger-full-access" or (sandbox == "workspace-write" and has_lock_base)):
        roots = [logical_lock_path(scope_path(cwd_real_str, p), context) for p in raw_scope]
        roots.extend(extra_writable)
    else:
        roots = [logical_lock_path(cwd_real_str, context)]
        roots.extend(extra_writable)
        cwd_real = Path(tree_key(cwd_real_str))
        for p in raw_scope:
            resolved = scope_path(cwd_real_str, p)
            if not Path(tree_key(resolved)).is_relative_to(cwd_real):
                roots.append(logical_lock_path(resolved, context))
    return {write_lock_key(p): p for p in roots}


def earlier_writer_waiting(run_dir, roots, lost_after=LOST_AFTER):
    position = ((run_dir / "args.json").stat().st_mtime_ns, run_dir.name) \
        if run_dir.parent == HOME / "jobs" else None
    paths = [_lock_identity(p) for p in roots.values()]
    directories = list(job_directories())
    runs = HOME / "runs"
    if runs.exists():
        directories.extend(d for d in runs.iterdir() if d.is_dir())
    for job_dir in directories:
        if job_dir == run_dir:
            continue
        try:
            codex_pid = recorded_pid(job_dir / "codex.pid")
            finished = (job_dir / "result.json").exists()
            if finished and codex_pid is None:
                continue
            task = task_record(job_dir)
            if not task.get("cwd"):
                continue
            other_roots = write_lock_roots(task["cwd"], task.get("sandbox"), task.get("writable_roots"), task.get("context"), task.get("scope"))
            other_paths = [_lock_identity(p) for p in other_roots.values()]
            overlapping_roots = [root for root, path in zip(other_roots.values(), other_paths)
                                 if any(_lock_overlap(path, p) for p in paths)]
        except OSError:
            # A record read while its owner replaces or removes it may belong to an overlapping writer: look again.
            return True
        except (ValueError, TypeError):
            continue
        if not overlapping_roots:
            continue
        if codex_pid is not None:
            return True
        if finished:
            continue
        # A writer may hold its locks before publishing Codex's PID, even if submitted later.
        for root in overlapping_roots:
            lock = acquire_write_lock(root)
            if lock is None:
                return True
            lock.close()
        if position is None or job_dir.parent != HOME / "jobs":
            continue
        try:
            other = ((job_dir / "args.json").stat().st_mtime_ns, job_dir.name)
        except FileNotFoundError:
            continue
        if other < position and job_status(job_dir.name, lost_after=lost_after)["status"] == "running":
            return True
    return False


def local_path(path):
    """Map Windows/WSL drive and current-distro WSL UNC paths to the native platform."""
    if IS_WIN:
        m = re.match(r"^/mnt/([A-Za-z])(?:/(.*))?$", path)
        return m.group(1) + ":\\" + (m.group(2) or "").replace("/", "\\") if m else path
    distro = os.environ.get("WSL_DISTRO_NAME")
    if distro:
        wsl_m = re.match(r"^(?:\\\\|//)(?:wsl\.localhost|wsl\$)[\\/]([^\\/]+)(?:[\\/](.*))?$", path, re.IGNORECASE)
        if wsl_m and wsl_m.group(1).lower() == distro.lower():
            rest = (wsl_m.group(2) or "").replace("\\", "/").lstrip("/")
            return "/" + rest
    m = re.match(r"^([A-Za-z]):[\\/]*(.*)$", path)
    if not m:
        return path
    return f"/mnt/{m.group(1).lower()}/" + m.group(2).replace("\\", "/")


def disable_user_mcp_servers():
    """`-c mcp_servers={}` is a no-op in Codex 0.154, so turn off each server named in config.toml.
    Plugin-provided MCP servers are not listed there; STRIP_USER_EXTRAS turns the plugins themselves off."""
    home = Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex")
    try:
        servers = tomllib.loads((home / "config.toml").read_text("utf-8")).get("mcp_servers")
    except (OSError, ValueError):
        return []
    out = []
    for name in servers if isinstance(servers, dict) else []:
        if "." not in name:  # Codex splits -c keys on '.' and ignores TOML quotes, so dotted names cannot be turned off
            out += ["-c", f"mcp_servers.{name}.enabled=false"]
    return out


def private_windows_path(value, name):
    if not value or not Path(value).is_absolute():
        raise ValueError(f"Windows native mode requires a private absolute {name}")
    directory = Path(value)
    profile = Path(os.environ.get("USERPROFILE") or Path.home())
    local = os.environ.get("LOCALAPPDATA")
    protected = [profile / ".codex", profile / ".local/state/codex-runner"]
    if local:
        protected.extend(Path(local) / name for name in ("dsh-codex-conductor", "codex-runner"))
    resolved = directory.resolve()
    if any(path.is_relative_to(root) for path in (directory, resolved)
           for base in protected for root in (base, base.resolve())):
        raise ValueError(f"Windows native {name} points into an online state directory: {directory}")
    return resolved


def replace_user_agents_md(env):
    """Opt-in CODEX_RUNNER_AGENTS_MD: "none" leaves the user-level AGENTS.md out of jobs, a file path puts that file
    in its place. Windows uses the runner's private Codex home for config and all session state.
    WSL uses a linked view of the existing home so resume can still find its threads."""
    choice = env.get("CODEX_RUNNER_AGENTS_MD")
    if not choice:
        return
    real = Path(env.get("CODEX_HOME") or Path.home() / ".codex")
    home = HOME / "codex-home"
    if IS_WIN:
        home = private_windows_path(env.get("CODEX_HOME"), "CODEX_HOME")
        home.mkdir(parents=True, exist_ok=True)
        agents = home / "AGENTS.md"
        if choice == "none":
            agents.unlink(missing_ok=True)
        else:
            temp = home / f".AGENTS.md.{os.getpid()}"
            try:
                temp.write_bytes(Path(local_path(choice)).read_bytes())
                os.replace(temp, agents)
            finally:
                temp.unlink(missing_ok=True)
        return
    home.mkdir(parents=True, exist_ok=True)
    try:
        entries = list(real.iterdir())
    except FileNotFoundError:
        entries = ()
    for entry in entries:
        if entry.name != "AGENTS.md":
            try:
                (home / entry.name).symlink_to(entry)
            except FileExistsError:  # another job linked it first
                pass
    link = home / "AGENTS.md"
    if choice == "none":
        link.unlink(missing_ok=True)
    else:
        temp = home / f".AGENTS.md.{os.getpid()}"
        temp.unlink(missing_ok=True)
        temp.symlink_to(Path(local_path(choice)))
        os.replace(temp, link)  # atomic, so a job starting at the same time never sees it missing
    env["CODEX_HOME"] = str(home)


def build_command(args, run_dir, thread_id, scratch=None):
    prefix, env = launcher()
    cmd = [*prefix, "exec"]
    if thread_id:
        cmd.append("resume")
    cmd += ["--json", "--skip-git-repo-check"]
    # With credentials the CLI must never write an unfiltered last message, even briefly.
    if not getattr(args, "_secret_env", None):
        cmd += ["-o", str(run_dir / "last_message.txt")]
    if IS_WIN:
        env["CODEX_HOME"] = str(private_windows_path(env.get("CODEX_HOME"), "CODEX_HOME"))
        cmd += ["-c", "allow_login_shell=false"]
    if not args.use_user_config:
        cmd += STRIP_USER_EXTRAS + disable_user_mcp_servers()
        replace_user_agents_md(env)
    cmd += ["-c", 'approval_policy="never"']
    route = env.get("CODEX_RUNNER_ROUTE_URL")
    if route:
        provider = env["CODEX_RUNNER_ROUTE_PROVIDER"]
        cmd += ["-c", "model_provider=" + json.dumps(provider),
                "-c", f"model_providers.{provider}.base_url=" + json.dumps(route)]
        host = urlparse(route).hostname
        if host in ("127.0.0.1", "localhost", "::1"):
            inherited = env.get("NO_PROXY") or env.get("no_proxy", "")
            for key in (("NO_PROXY",) if IS_WIN else ("NO_PROXY", "no_proxy")):
                existing = env.get(key, inherited)
                env[key] = ",".join(filter(None, (existing, host)))
    if args.model:
        cmd += ["-m", args.model]
    if args.effort:
        cmd += ["-c", f'model_reasoning_effort="{args.effort}"']
    # Jobs queued before this option existed have no service_tier in args.json.
    if getattr(args, "service_tier", None):
        cmd += ["-c", f'service_tier="{args.service_tier}"']
    # `exec resume` has no -s or -C, so the sandbox goes through -c and the directory through the process cwd.
    scratch_only = scratch is not None and args.sandbox == "read-only"
    sandbox = "workspace-write" if scratch_only else args.sandbox
    cmd += ["-c", f'sandbox_mode="{sandbox}"']
    if scratch:
        tmp = scratch / "tmp"
        tmp.mkdir(parents=True, exist_ok=True)
        scratch_env = {"TMPDIR": str(tmp), "TMP": str(tmp), "TEMP": str(tmp), "PYTHONDONTWRITEBYTECODE": "1",
                       "PYTEST_ADDOPTS": "-p no:cacheprovider", "COVERAGE_FILE": str(tmp / ".coverage")}
        env.update(scratch_env)
        if scratch_only:
            cmd += ["-c", "sandbox_workspace_write.writable_roots=[]",
                    "-c", "sandbox_workspace_write.exclude_slash_tmp=true",
                    "-c", "sandbox_workspace_write.exclude_tmpdir_env_var=true",
                    "-c", "sandbox_workspace_write.network_access=false"]
        for key, value in scratch_env.items():
            cmd += ["-c", f"shell_environment_policy.set.{key}={json.dumps(value, ensure_ascii=False)}"]
    if args.sandbox == "workspace-write":
        roots = [local_path(p) for p in getattr(args, "writable_roots", None) or []]
        evidence = getattr(args, "evidence_dir", None)
        if roots:
            if evidence:
                roots.append(str(evidence))
            cmd += ["-c", "sandbox_workspace_write.writable_roots=" + json.dumps(roots, ensure_ascii=False)]
        elif evidence:
            # Parent exec options also apply to resume; add-dir retains roots from user/project configuration.
            cmd[len(prefix) + 1:len(prefix) + 1] = ["--add-dir", str(evidence)]
    git_env = linked_worktree_git_env(getattr(args, "cwd", None))
    if git_env:
        env.update(git_env)
        for key, value in git_env.items():
            cmd += ["-c", f"shell_environment_policy.set.{key}={json.dumps(value, ensure_ascii=False)}"]
    if args.schema:
        cmd += ["--output-schema", args.schema]
    if args.sandbox == "read-only":
        cmd.append("--ephemeral")
    if thread_id:
        cmd.append(thread_id)
    cmd.append("-")
    return cmd, env


def windows_agy(command):
    return IS_WIN or (command or "").lower().endswith(".exe")


def confirm_agy_stopped(run_dir, *, recheck=False, diagnostics=None):
    import agy_runner

    confirm = getattr(agy_runner, "cancel", None)
    try:
        if recheck and confirm is not None:
            return confirm(run_dir, require_job=True, diagnostics=diagnostics) is True
        return confirm is not None and confirm(run_dir) is True
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
        message = f"{type(error).__name__}: {error}"
        if diagnostics is not None:
            diagnostics["cleanup_diagnostic"] = message
        print(message, file=sys.stderr)
    return False


def agy_never_started(run_dir, state):
    """Return True only when agy produced no real events/activity and never passed the Windows launch gate."""
    if (state["completed"] or state["commands"] or state["tools_seen"]
            or state["file_changes"] or state["prompt_delivered"]
            or state.get("agy_event_seen")):
        return False
    import agy_runner

    started = getattr(agy_runner, "windows_job_started", None)
    return started is not None and not started(run_dir)


def wait_for_cancel(run_dir, delay):
    """Only interrupt waits before launch or between attempts, never process cleanup."""
    while not (run_dir / CANCEL_REQUEST).exists():
        if delay <= 0:
            return False
        step = min(delay, 0.25)
        time.sleep(step)
        delay -= step
    return True


def stagger_agy_launch(interval=None, *, run_dir=None):
    """Space consecutive agy launches across processes by at least `interval` seconds.

    Uses a file lock and last-launch timestamp under HOME/locks so concurrent worker processes
    do not hit Windows/WSL vsock or upstream sign-in in the same instant. Sleeps outside the
    lock so concurrent workers never hold the lock across sleeps.
    """
    gap = AGY_LAUNCH_STAGGER_SECONDS if interval is None else interval
    if gap <= 0:
        return time.time()
    locks_dir = HOME / "locks"
    locks_dir.mkdir(parents=True, exist_ok=True)
    lock_path = locks_dir / "agy-launch.lock"
    ts_path = locks_dir / "agy-launch.ts"
    while True:
        if run_dir is not None and (run_dir / CANCEL_REQUEST).exists():
            return None
        lock = acquire_file_lock(lock_path, blocking=run_dir is None)
        if lock is None:
            time.sleep(0.25)
            continue
        with lock:
            now = time.time()
            last = 0.0
            with suppress(OSError, ValueError):
                last = float(ts_path.read_text("ascii").strip())
            # Guard against a future clock jump / bogus timestamp so we never stall indefinitely.
            if not isfinite(last) or last - now > max(60.0, gap * 60):
                last = 0.0
            remaining = last + gap - now
            if remaining <= 0:
                ts_path.write_text(repr(now), encoding="ascii")
                return now
        if run_dir is None:
            time.sleep(remaining)
        elif wait_for_cancel(run_dir, remaining):
            return None


def agy_brain_dir(args, conversation_id):
    """Locate this run's agy brain directory using the known account home and conversation_id."""
    if not isinstance(conversation_id, str) or not conversation_id:
        return None
    if "/" in conversation_id or "\\" in conversation_id or conversation_id in (".", "..") or "\0" in conversation_id:
        return None
    leased = getattr(args, "agy_env", None)
    home = None
    if isinstance(leased, dict):
        home = leased.get("HOME") or leased.get("USERPROFILE")
    home = home or getattr(args, "agy_home", None) or getattr(args, "agy_primary_home", None)
    if not home:
        home = os.environ.get("USERPROFILE") or os.environ.get("HOME")
    if not home:
        return None
    return Path(local_path(home)) / ".gemini" / "antigravity-cli" / "brain" / conversation_id


class AgyBrainMonitor:
    """Track agy brain transcript/task-log growth and completed finish calls during stream-json fake silence.

    When an agy background command stays RUNNING, agy --output-format stream-json holds back all
    subsequent step events on stdout (including completed commands and the finish tool call),
    even though agy keeps writing transcript*.jsonl and .system_generated/tasks/*.log under the
    account's brain directory.

    Compact transcript.jsonl is used ONLY for activity growth; finish reports and tool step states
    are read exclusively from transcript_full.jsonl. Any unexpected OSError degrades the monitor
    to events.jsonl-only mode and logs a single warning instead of crashing the runner.
    """

    def __init__(self, args, initial_conversation_id=None, *, stderr_log=None):
        self.args = args
        self.stderr_log = Path(stderr_log) if stderr_log is not None else None
        self.degraded = False
        self.conversation_id = None
        self.brain_dir = None
        self.sizes = {}
        self.initialized = False
        self.last_activity = None
        self.transcript_offset = 0
        self.transcript_full_size = 0
        self.pending_finish = None
        self.pending_finish_step = None
        self.pending_finish_call_id = None
        self.finish_confirmed = False
        self.finish_confirmed_at = None
        self.active_tool_steps = {}
        self.command_calls = {}
        self.commands_completed = 0
        self.tools_seen = 0
        self._usage = {"input_tokens": 0, "output_tokens": 0, "cache_read_tokens": 0}
        if initial_conversation_id:
            self.attach(initial_conversation_id, snapshot_existing=True)

    def _degrade(self, error):
        if not self.degraded:
            self.degraded = True
            self._clear_pending_finish()
            if self.stderr_log is not None:
                with suppress(OSError), open(self.stderr_log, "ab") as f:
                    f.write(redact_output(f"{BRAIN_MONITOR_NOTE} degraded to events.jsonl only: {error}\n").encode("utf-8", "replace"))

    def _clear_pending_finish(self):
        self.pending_finish = None
        self.pending_finish_step = None
        self.pending_finish_call_id = None
        self.finish_confirmed = False
        self.finish_confirmed_at = None

    def attach(self, conversation_id, *, snapshot_existing=False):
        if self.degraded or not conversation_id or conversation_id == self.conversation_id:
            return
        try:
            brain = agy_brain_dir(self.args, conversation_id)
            if brain is None:
                return
            self.conversation_id = conversation_id
            self.brain_dir = brain
            self.sizes = {}
            self.initialized = False
            self.transcript_offset = 0
            self.transcript_full_size = 0
            self._clear_pending_finish()
            self.active_tool_steps = {}
            self.command_calls = {}
            if snapshot_existing:
                self._snapshot_baseline()
        except OSError as error:
            self._degrade(error)

    def _transcript_full_path(self):
        if self.brain_dir is None:
            return None
        return self.brain_dir / ".system_generated" / "logs" / "transcript_full.jsonl"

    def _activity_paths(self):
        if self.brain_dir is None:
            return []
        sysgen = self.brain_dir / ".system_generated"
        paths = [
            sysgen / "logs" / "transcript.jsonl",
            sysgen / "logs" / "transcript_full.jsonl",
        ]
        tasks_dir = sysgen / "tasks"
        try:
            with os.scandir(tasks_dir) as entries:
                for entry in entries:
                    if entry.name.endswith(".log") and entry.is_file():
                        paths.append(Path(entry.path))
        except (FileNotFoundError, NotADirectoryError):
            pass
        return paths

    def _snapshot_baseline(self):
        for path in self._activity_paths():
            try:
                self.sizes[path] = path.stat().st_size
            except (FileNotFoundError, NotADirectoryError):
                continue
        self.initialized = True
        full = self._transcript_full_path()
        if full is not None:
            try:
                size = full.stat().st_size
            except (FileNotFoundError, NotADirectoryError):
                size = 0
            self.transcript_offset = size
            self.transcript_full_size = size

    def poll_activity(self, now):
        if self.degraded or self.brain_dir is None:
            return self.last_activity
        try:
            paths = self._activity_paths()
            if not self.initialized:
                for path in paths:
                    try:
                        self.sizes[path] = path.stat().st_size
                    except (FileNotFoundError, NotADirectoryError):
                        continue
                self.initialized = True
                return self.last_activity
            grew = False
            for path in paths:
                try:
                    size = path.stat().st_size
                except (FileNotFoundError, NotADirectoryError):
                    continue
                prev = self.sizes.get(path)
                if prev is None:
                    self.sizes[path] = size
                    if size > 0:
                        grew = True
                elif size > prev:
                    self.sizes[path] = size
                    grew = True
                elif size < prev:
                    self.sizes[path] = size
            if grew:
                self.last_activity = now if self.last_activity is None else max(self.last_activity, now)
            return self.last_activity
        except OSError as error:
            self._degrade(error)
            return self.last_activity

    def _match_tool_step(self, step_index, call_id):
        if call_id:
            for entry in self.active_tool_steps.values():
                if entry.get("call_id") == call_id:
                    return entry
        if isinstance(step_index, int) and step_index in self.active_tool_steps:
            return self.active_tool_steps[step_index]
        return None

    def command_for_step(self, item):
        """Restore a command agy's events cut to a preview, only from the call logged for the same step."""
        text = item.get("command") or ""
        if not text.endswith("…"):
            return text
        self.finished_report()  # the call may have been logged after the last poll
        full = self.command_calls.get(item.get("id"))
        # Unparseable full text would yield no evidence, while the preview can still match an evidence copy.
        if full and full.startswith(text[:-1]) and any(_command_steps(full)):
            return full
        return text

    def _read_new_steps(self, now=None):
        path = self._transcript_full_path()
        if path is None:
            return
        try:
            if not path.is_file():
                return
            with open(path, "rb") as f:
                f.seek(0, os.SEEK_END)
                end = f.tell()
                if end > self.transcript_full_size:
                    self.transcript_full_size = end
                elif end < self.transcript_full_size:
                    self.transcript_full_size = end
                    self.transcript_offset = 0
                if end <= self.transcript_offset:
                    return
                f.seek(self.transcript_offset)
                chunk = f.read(end - self.transcript_offset)
        except (FileNotFoundError, NotADirectoryError):
            return
        last_nl = chunk.rfind(b"\n")
        if last_nl < 0:
            return
        self.transcript_offset += last_nl + 1
        ts = time.monotonic() if now is None else now
        for raw in chunk[:last_nl + 1].splitlines():
            if not raw:
                continue
            try:
                obj = json.loads(raw)
            except (ValueError, UnicodeError):
                continue
            if not isinstance(obj, dict):
                continue
            kind = obj.get("type")
            status = obj.get("status")
            step_index = obj.get("step_index")
            if kind == "USER_INPUT":
                self._clear_pending_finish()
                # Prior foreground steps belong to the previous turn; preserve background/daemon tracking.
                self.active_tool_steps = {
                    k: v for k, v in self.active_tool_steps.items()
                    if v.get("is_background") or v.get("is_daemon")
                }
            elif kind == "PLANNER_RESPONSE" and status == "DONE":
                # Any new PLANNER_RESPONSE invalidates any prior pending/confirmed finish.
                self._clear_pending_finish()
                for key in ("input_tokens", "output_tokens", "cache_read_tokens"):
                    val = obj.get(key)
                    if isinstance(val, int) and val > 0:
                        self._usage[key] += val
                calls = obj.get("tool_calls")
                if isinstance(calls, list):
                    self.tools_seen += len(calls)
                    for idx, call in enumerate(calls):
                        if not isinstance(call, dict):
                            continue
                        name = call.get("name")
                        call_args = call.get("args")
                        call_id = call.get("id")
                        step_key = (step_index + 1 + idx) if isinstance(step_index, int) else ("anon", self.transcript_offset, idx)
                        command = call_args.get("CommandLine") if isinstance(call_args, dict) else None
                        if name == "run_command" and isinstance(command, str):
                            step_id = f"agy-step-{step_key}"
                            # Different commands logged for one step identify neither.
                            self.command_calls[step_id] = command if self.command_calls.get(step_id, command) == command else None
                        self.active_tool_steps[step_key] = {
                            "name": name,
                            "call_id": call_id,
                            "is_daemon": bool(isinstance(call_args, dict) and call_args.get("IsDaemon")),
                            "is_background": False,
                            "status": "PENDING",
                        }
                        if name == "finish" and isinstance(call_args, dict):
                            self.pending_finish = call_args
                            self.pending_finish_step = (step_index + 1 + idx) if isinstance(step_index, int) else None
                            self.pending_finish_call_id = call_id
                            self.finish_confirmed = False
            elif kind == "GENERIC":
                content = obj.get("content") if isinstance(obj.get("content"), str) else ""
                call_id = obj.get("tool_call_id") or obj.get("call_id")
                entry = self._match_tool_step(step_index, call_id)
                if entry is None and status == "RUNNING" and "Tool is running as a background task" not in content:
                    if isinstance(step_index, int):
                        entry = {"name": None, "call_id": call_id, "is_daemon": False, "is_background": False, "status": "RUNNING"}
                        self.active_tool_steps[step_index] = entry
                if entry is not None:
                    entry["status"] = status or "UNKNOWN"
                    if status == "RUNNING" and "Tool is running as a background task" in content:
                        entry["is_background"] = True
                if status == "DONE" and "Command exited with code" in content:
                    self.commands_completed += 1
                if self.pending_finish is not None and not self.finish_confirmed:
                    matches_finish = False
                    if self.pending_finish_call_id and call_id:
                        matches_finish = (call_id == self.pending_finish_call_id)
                    elif self.pending_finish_step is not None and isinstance(step_index, int):
                        matches_finish = (step_index == self.pending_finish_step)
                    elif self.pending_finish_step is None:
                        matches_finish = True
                    if matches_finish:
                        if status == "DONE" and "Task is complete." in content:
                            self.finish_confirmed = True
                            self.finish_confirmed_at = ts
                        elif status in ("DONE", "ERROR", "FAILED", "CANCELLED"):
                            self._clear_pending_finish()
            elif kind == "SYSTEM_MESSAGE" and isinstance(obj.get("content"), str):
                # agy reports the end of background step N (finished, canceled, timer fired) only as a message from task-N.
                for m in re.finditer(r"sender=\S+/task-(\d+) [^\n]*?content=(?!Background command is still running)", obj["content"]):
                    if entry := self.active_tool_steps.get(int(m.group(1))):
                        entry["status"] = "DONE"

    def has_unfinished_foreground_tools(self):
        if self.degraded:
            return False
        for entry in self.active_tool_steps.values():
            if entry.get("status") not in ("DONE", "ERROR", "FAILED", "CANCELLED"):
                if not entry.get("is_daemon") and not entry.get("is_background"):
                    return True
        return False

    def has_running_background_tasks(self):
        return not self.degraded and any(entry.get("is_background") and not entry.get("is_daemon")
                                         and entry.get("status") == "RUNNING" for entry in self.active_tool_steps.values())

    def finished_report(self, now=None):
        if self.degraded:
            return None
        try:
            self._read_new_steps(now)
            return self.pending_finish if self.finish_confirmed else None
        except OSError as error:
            self._degrade(error)
            return None

    def ready_for_forced_finish(self, now, exit_grace):
        if self.degraded or not self.finish_confirmed or self.pending_finish is None:
            return False
        if self.has_unfinished_foreground_tools():
            return False
        if self.finish_confirmed_at is None:
            return False
        return now - self.finish_confirmed_at > exit_grace

    def usage(self):
        if self.degraded or not any(self._usage.values()):
            return None
        total = self._usage["input_tokens"] + self._usage["output_tokens"]
        return {**self._usage, "total_tokens": total}


def attempt_timeout(args, now, start, reconnecting_since, last_event, active_commands, command_last_event=None):
    if IS_WIN and now - start >= args.timeout:
        return "timeout"
    expired = (lambda elapsed, limit: elapsed >= limit) if IS_WIN else (lambda elapsed, limit: elapsed > limit)
    if reconnecting_since and expired(now - reconnecting_since, args.reconnect_timeout):
        return "reconnect_timeout"
    if not IS_WIN and now - start > args.timeout:
        return "timeout"
    if not active_commands and expired(now - last_event, args.idle_timeout):
        return "idle_timeout"
    # Engines report nothing while a command runs; the hung commands of 11-20..11-24 (VM control, nested pwsh,
    # a script waiting on a child app) sat silent until the hour-long hard timeout.
    # For agy, a still-RUNNING background task also stalls stream-json stdout even while agy keeps working, so
    # command_last_event takes the latest of events.jsonl, transcript*.jsonl and tasks/*.log growth.
    cmd_last = last_event if command_last_event is None else max(last_event, command_last_event)
    if active_commands and expired(now - cmd_last, getattr(args, "command_idle_timeout", COMMAND_IDLE_TIMEOUT)):
        return "command_hung"
    return None


def hung_followup(seconds):
    return (f"runner 发现一条命令开着却连续 {seconds / 60:g} 分钟没有任何输出，判定卡死，已结束这次运行。"
            "不要再原样运行这条命令，也不要换个写法再跑同样会卡住的步骤。现在只整理并输出最终报告："
            "依赖这一步的验收项标 blocked，blockers 写一条 environment，说明是哪条命令、它在等什么（虚拟机、子进程、"
            "网络服务等）；其余已完成的验收照常汇报。")


def windows_output_pipe(name):
    address = "\\\\.\\pipe\\" + name.removeprefix("Local\\")
    output = _winapi.CreateNamedPipe(address, _winapi.PIPE_ACCESS_INBOUND | _winapi.FILE_FLAG_OVERLAPPED
                                    | _winapi.FILE_FLAG_FIRST_PIPE_INSTANCE, _winapi.PIPE_WAIT,
                                    1, 0, 8192, _winapi.NMPWAIT_WAIT_FOREVER, _winapi.NULL)
    child = None
    try:
        child = _winapi.CreateFile(address, _winapi.GENERIC_WRITE, 0, _winapi.NULL, _winapi.OPEN_EXISTING, 0, _winapi.NULL)
        _winapi.ConnectNamedPipe(output, overlapped=True).GetOverlappedResult(True)
        return output, msvcrt.open_osfhandle(child, os.O_WRONLY | os.O_BINARY)
    except BaseException:
        if child is not None:
            _winapi.CloseHandle(child)
        _winapi.CloseHandle(output)
        raise


def windows_output_lines(output, proc):
    process = int(proc._handle)
    remaining = None
    partial = bytearray()
    try:
        while remaining != 0:
            if remaining is None and _winapi.WaitForSingleObject(process, 0) == _winapi.WAIT_OBJECT_0:
                # The bootstrap has reaped Codex. A surviving child can keep stdout open or keep writing.
                remaining, _ = _winapi.PeekNamedPipe(output, 0)
                if not remaining:
                    break
            operation, error = _winapi.ReadFile(output, 8192 if remaining is None else min(8192, remaining), True)
            if error == _winapi.ERROR_IO_PENDING and remaining is None:
                if _winapi.WaitForMultipleObjects([process, operation.event], False, _winapi.INFINITE) == _winapi.WAIT_OBJECT_0:
                    operation.cancel()
            size, error = operation.GetOverlappedResult(True)
            if error == _winapi.ERROR_OPERATION_ABORTED:
                continue  # The process signalled. Read only what is already buffered.
            if not size:
                break
            if remaining is not None:
                remaining -= size
            parts = operation.getbuffer().split(b"\n")
            if len(parts) > 1:
                partial.extend(parts[0])
                yield bytes(partial) + b"\n"
                for line in parts[1:-1]:
                    yield line + b"\n"
                partial.clear()
            partial.extend(parts[-1])
    except BrokenPipeError:
        pass
    if partial:
        yield bytes(partial) + b"\n"  # Keep the next runner phase on a separate JSONL line.
    # EOF can precede process exit. Wake the monitor only when the bootstrap actually exits.
    _winapi.WaitForSingleObject(process, _winapi.INFINITE)


ACCOUNT_SWITCHES = 3  # per job, apart from --retries
ACCOUNT_SWITCH_NOTE = ("上一个 agy 账号在任务中途额度用完，本轮换到另一个账号开了新会话，看不到上一轮的对话。"
                       "工作区里可能留有上一轮的部分改动：先检查当前状态，再完成原任务，不要重复已经完成的工作。\n\n")


TOOL_ITEMS = ("command_execution", "mcp_tool_call", "web_search", "collab_tool_call", "file_change")


def attempt_state(thread_id):
    return {"thread_id": thread_id, "completed": False, "failed": False, "error": None, "usage": None,
            "last_text": None, "commands": 0, "tools_seen": 0, "forced_exit": False, "end_reason": None,
            "file_changes": [], "prompt_delivered": False, "resumed": thread_id is not None}


def valid_usage(usage):
    return (isinstance(usage, dict) and bool(usage.keys() & {"input_tokens", "output_tokens", "total_tokens"})
            and all(type(value) is int and value >= 0 for value in usage.values()))


def usage_delta(current, previous):
    if not valid_usage(current) or not valid_usage(previous):
        return None
    if "total_tokens" in current and "total_tokens" not in previous and {"input_tokens", "output_tokens"} <= previous.keys():
        previous = {**previous, "total_tokens": previous["input_tokens"] + previous["output_tokens"]}
    if (current.keys() - previous.keys()) & {"input_tokens", "output_tokens", "total_tokens"}:
        return None
    delta = {key: amount - previous[key] for key, amount in current.items() if key in previous}
    return delta if valid_usage(delta) else None


def usage_thread_id(record):
    return record.get("usage_thread_id", record.get("thread_id"))


def usage_job_index(thread_id):
    """Use the ledger for thread membership only. Unindexed receipts still need checking."""
    other, matching = set(), {}
    for ledger in (HOME / "metrics").glob("jobs-*.jsonl"):
        with ledger.open("rb") as rows:
            for line in rows:
                try:
                    row = json.loads(line)
                except ValueError:
                    continue
                if not isinstance(row, dict) or row.get("source") not in ("live", "backfill"):
                    continue
                job_id, thread = row.get("job_id"), usage_thread_id(row)
                if not isinstance(job_id, str) or not isinstance(thread, str) or not thread:
                    continue
                if thread == thread_id:
                    matching[job_id] = row.get("finished_at")
                else:
                    other.add(job_id)
    return other - matching.keys(), matching


def previous_thread_usage(run_dir, thread_id, started_ns, context):
    """Use the immediately preceding receipt, including resumes without a parent link."""
    parent = (context.get("continuation") or {}).get("parent_job_id") or (context.get("routing") or {}).get("parent_job_id")
    lower_bound, best = None, None
    if parent:
        if not isinstance(parent, str):
            return None
        receipt = job_directory(parent) / "result.json"
        try:
            info = receipt.stat(follow_symlinks=False)
        except FileNotFoundError:
            return None
        if not stat.S_ISREG(info.st_mode) or info.st_mtime_ns > started_ns:
            return None
        best = json.loads(receipt.read_text("utf-8"))
        if not isinstance(best, dict) or best.get("thread_id") != thread_id or best.get("conversation_id"):
            return None
        if usage_thread_id(best) == thread_id:
            lower_bound = info.st_mtime_ns
        else:
            best = None
    other, matching = usage_job_index(thread_id)
    matching.pop(parent, None)
    candidates = []
    for root in (HOME / "jobs", HOME / "runs"):
        if not root.is_dir():
            continue
        with os.scandir(root) as entries:
            for entry in entries:
                if root.name == "jobs" and (entry.name == parent or entry.name in other):
                    continue
                if not entry.is_dir(follow_symlinks=False) or Path(entry.path) == run_dir:
                    continue
                if (lower_bound is not None and entry.name < parent and entry.name not in matching
                        and entry.stat(follow_symlinks=False).st_mtime_ns < lower_bound):
                    continue
                path = Path(entry.path) / "result.json"
                try:
                    info = path.stat(follow_symlinks=False)
                except FileNotFoundError:
                    task = task_record(path.parent)
                    if task.get("resume") == thread_id and task.get("engine") != "gemini":
                        return None
                    continue
                if not stat.S_ISREG(info.st_mode):
                    continue
                if root.name == "jobs":
                    matching.pop(entry.name, None)
                if lower_bound is None or info.st_mtime_ns >= lower_bound:
                    candidates.append((info.st_mtime_ns, path))
    latest = None
    for stamp, path in sorted(candidates, reverse=True):
        if latest is not None and stamp < latest:
            break
        record = json.loads(path.read_text("utf-8"))
        if not isinstance(record, dict):
            return None
        if usage_thread_id(record) != thread_id or record.get("conversation_id"):
            continue
        if latest is not None or stamp == lower_bound or stamp > started_ns:
            return None
        latest, best = stamp, record
    if latest is None:
        latest = lower_bound
    if latest is None or any(type(end) not in (int, float) or end >= latest / 1e9 for end in matching.values()):
        return None
    if "thread_usage" in best:
        return best["thread_usage"]
    return best.get("usage") if best.get("usage_scope") in (None, "thread_total") else None


def model_known(state):
    """The account has run the model: this conversation did, or the account completed it within MODEL_RAN_HOURS."""
    return bool(state and (state.get("resumed") or state.get("model_ran_here")))


def model_ran_recently(key):
    try:
        seen = json.loads((HOME / MODEL_RAN_FILE).read_text("utf-8")).get(key)
    except (OSError, ValueError, AttributeError):
        return False
    return isinstance(seen, (int, float)) and 0 <= time.time() - seen < MODEL_RAN_HOURS * 3600


def note_model_ran(key):
    path = HOME / MODEL_RAN_FILE
    try:
        seen = json.loads(path.read_text("utf-8"))
    except (OSError, ValueError):
        seen = {}
    seen = seen if isinstance(seen, dict) else {}
    seen[key] = time.time()
    tmp = path.with_name(f"{path.name}.{os.getpid()}.tmp")
    with suppress(OSError):  # concurrent writers may drop an entry; the next completion writes it again
        tmp.write_text(json.dumps(seen), "utf-8")
        os.replace(tmp, path)


def release_error(state):
    """The failure dsh-agy-link settles a lease on. An unresolvable model on an account that has run it is reported as
    such, not verbatim: dsh-agy-link reads "model X is not recognized" as the account refusing the model and benches it."""
    if state and state.get("proxy_down"):
        return AGY_PROXY_DOWN_RELEASE
    error = (state and (state["error"] or state["end_reason"])) or "agy ended without a completed turn"
    if (state and (state.get("tools_seen") or state.get("commands") or state.get("file_changes")
                   or state.get("prompt_delivered") or model_known(state)) and AGY_UNKNOWN_MODEL_KEY.search(error)):
        return "agy lost its model-key mapping after prior activity on this model; retry the conversation"
    return AGY_MODEL_UNRESOLVED_RELEASE if (
        model_known(state) and AGY_MODEL_UNRESOLVED.search(error) and not agy_model_list_loaded(error)
    ) else error


NO_ACCOUNT_TERMINAL_REASONS = re.compile(
    r"\b(?:re[-_ ]?login(?:_required)?|(?:auth|login)_required|(?:account_)?disabled"
    r"|model_unsupported|account_not_found|invalid_request)\b"
    r"|sign(?: the primary account| (?:it|this account))? in again",
    re.I,
)
NO_ACCOUNT_POLL_MIN = 2.0
NO_ACCOUNT_POLL_MAX = 15.0


def _no_account_waitable(error, remaining_wait):
    if getattr(error, "lease_code", None) != "no_account":
        return False
    if not getattr(error, "provider_not_started", False):
        return False
    if remaining_wait <= 0:
        return False
    reason_text = json.dumps({"error": str(error), "reason": getattr(error, "lease_reason", None)})
    if NO_ACCOUNT_TERMINAL_REASONS.search(reason_text):
        return False
    delay_ms = getattr(error, "retry_after_ms", None)
    if isinstance(delay_ms, (int, float)) and delay_ms > 0 and delay_ms / 1000 > remaining_wait:
        return False
    return True


def run_attempt(args, prompt, run_dir, thread_id, repeat_guard=None):
    """Run one provider attempt. With a DSH agy account pool the agy sign-in is leased from dsh-agy-link first: after
    every queue and outside process.lock, so a waiting job never holds it, and released once agy has exited."""
    pool = getattr(args, "agy_pool", None) if getattr(args, "engine", None) == "gemini" else None
    if not pool:
        state = run_process(args, prompt, run_dir, thread_id, repeat_guard)
        return note_proxy_down(state, run_dir, getattr(args, "agy_proxy", None)) if getattr(args, "engine", None) == "gemini" else state
    import agy_runner
    account_ids = getattr(args, "agy_account_ids", None)
    if not account_ids and re.search(r"(?:^|-)neon(?:-|$)", (args.model or "").strip(), re.I):
        return {**attempt_state(thread_id), "engine": "gemini", "failed": True, "lease_error": True,
                "gemini_quota_kind": "provider_permanent", "provider_not_started": True,
                "error": "Neon requires a prechecked account; agy was not started"}
    lease = agy_runner.AccountLease(local_path(pool), f"dsh-codex-conductor/{Path(run_dir).name}", args.model,
                                    Path(run_dir) / "stderr.log")
    lease_started = time.monotonic()
    wait_budget = getattr(args, "_account_wait_seconds", None)
    wait_deadline = None if wait_budget is None else min(lease_started + wait_budget, lease_started + args.timeout)
    waited_for_account = False
    while True:
        if (run_dir / CANCEL_REQUEST).exists():
            return attempt_state(thread_id)
        remaining_total = args.timeout if wait_deadline is None else wait_deadline - time.monotonic()
        try:
            home, proxy = lease.acquire(thread_id, getattr(args, "agy_home", None), args.agy_proxy,
                                        getattr(args, "agy_primary_home", None), timeout=remaining_total,
                                        account_id=account_ids[0] if account_ids else None)
            break
        except agy_runner.LeaseError as error:
            if (account_ids and len(account_ids) > 1 and not thread_id
                    and getattr(error, "lease_code", None) in ("account_unavailable", "no_account", "account_not_found")):
                dropped = account_ids.pop(0)
                runner_event(run_dir, getattr(args, "_attempt", 0), "account_switch",
                             f"lease_{getattr(error, 'lease_code', 'unavailable')}", dropped_account=dropped)
                continue
            remaining_wait = 0.0 if wait_deadline is None else wait_deadline - time.monotonic()
            timed_out = error.kind == "timeout" and wait_budget is not None and wait_budget < args.timeout
            if not timed_out and _no_account_waitable(error, remaining_wait):
                if not waited_for_account:
                    runner_event(run_dir, getattr(args, "_attempt", 0), "engine_wait", "no_account",
                                 **provider_failure_fields(vars(error)))
                    waited_for_account = True
                delay_ms = getattr(error, "retry_after_ms", None)
                poll = NO_ACCOUNT_POLL_MIN if delay_ms is None else max(
                    NO_ACCOUNT_POLL_MIN, min(NO_ACCOUNT_POLL_MAX, delay_ms / 1000))
                if wait_for_cancel(run_dir, min(poll, remaining_wait)):
                    return attempt_state(thread_id)
                if wait_deadline - time.monotonic() > agy_runner.LINK_TIMEOUT:
                    continue
            runner_event(run_dir, getattr(args, "_attempt", 0), "lease_failed",
                         lease_wait_s=round(time.monotonic() - lease_started, 3))
            if timed_out:
                return {**attempt_state(thread_id), "engine": "gemini", "failed": True, "error": str(error),
                        "lease_error": True, "end_reason": "lock_timeout", "retry_budget_exhausted": True,
                        **provider_failure_fields(vars(error))}
            if waited_for_account and getattr(error, "lease_code", None) == "no_account" and not NO_ACCOUNT_TERMINAL_REASONS.search(
                    json.dumps({"error": str(error), "reason": getattr(error, "lease_reason", None)})):
                return {**attempt_state(thread_id), "engine": "gemini", "failed": True,
                        "error": f"Timed out waiting for a selectable agy account ({error}); agy was not started.",
                        "gemini_quota_kind": "provider_permanent", "lease_error": True,
                        "end_reason": "lock_timeout", "retry_budget_exhausted": True,
                        **provider_failure_fields(vars(error))}
            return {**attempt_state(thread_id), "engine": "gemini", "failed": True, "error": str(error),
                    "gemini_quota_kind": error.kind, "lease_error": True,
                    **({"end_reason": "timeout"} if error.kind == "timeout" else {}),
                    **provider_failure_fields(vars(error))}
    # The account that ran is the one a continuation must return to, the primary's home included.
    args.agy_home = home
    account = lease.account.get("id") if isinstance(lease.account, dict) else None
    ran_key = f"{account or home}|{args.model}"
    state = None
    try:
        lease_wait = time.monotonic() - lease_started
        remaining = args.timeout - lease_wait
        runner_event(run_dir, getattr(args, "_attempt", 0), "gemini_running" if remaining > 0 else "lease_failed",
                     lease_wait_s=round(lease_wait, 3))
        if remaining <= 0:
            state = {**attempt_state(thread_id), "engine": "gemini", "end_reason": "timeout",
                     "provider_not_started": True, "error": "Task budget exhausted while acquiring the agy lease"}
            return state
        state = run_process(argparse.Namespace(**{**vars(args), "agy_proxy": proxy, "agy_env": lease.env,
                                                 "timeout": remaining}), prompt,
                            run_dir, thread_id, repeat_guard)
        state["agy_leased"] = lease.account is not None
        state["model_ran_here"] = model_ran_recently(ran_key)
        return note_proxy_down(state, run_dir, proxy)
    finally:
        ok = state is not None and state["completed"] and not state["failed"]
        if ok:
            note_model_ran(ran_key)
        lease.release(ok, None if ok else redact_output(release_error(state)))


def run_process(args, prompt, run_dir, thread_id, repeat_guard=None):
    """Run one provider process to a verdict, including command setup failures. A completed turn determines success."""
    release_slot = getattr(args, "_release_slot", None)
    has_write_locks = bool(getattr(args, "_has_write_locks", False))
    scratch = getattr(args, "verification_scratch", None)
    if scratch is None and args.sandbox == "read-only" and getattr(args, "engine", None) != "gemini":
        scratch = getattr(args, "evidence_dir", None)
    gemini = getattr(args, "engine", None) == "gemini"
    id_field = "conversation_id" if gemini else "thread_id"
    fallback_check = getattr(args, "gemini_fallback_check", False)
    worktree = ((getattr(args, "context", None) or {}).get("routing") or {}).get("worktree_path")
    state = attempt_state(thread_id)
    if gemini:
        import agy_runner
        state["engine"] = "gemini"
        adapter = agy_runner.EventAdapter()
    else:
        try:
            cmd, env = build_command(args, run_dir, thread_id, scratch)
        except ValueError as error:
            state.update(end_reason="bad_arguments", error=str(error))
            return state
    if gemini and stagger_agy_launch(run_dir=run_dir) is None:
        return state
    brain_monitor = AgyBrainMonitor(args, thread_id, stderr_log=run_dir / "stderr.log") if gemini else None
    redactor = _job_redactor.get()
    stderr_reader = None
    start = time.monotonic()
    proc = reader = writer = job = stdout_handle = None
    reader_started = False
    agy_event_seen = False
    job_file = run_dir / "codex.job"
    sandbox_setup_failure = None
    preserve_job = False
    startup = acquire_file_lock(run_dir / "process.lock", blocking=True)
    try:
        if (run_dir / CANCEL_REQUEST).exists():
            return state
        if gemini:
            try:
                cmd, env = agy_runner.build_command(args, run_dir, thread_id, scratch)
            except ValueError as error:
                state.update(end_reason="bad_arguments", error=str(error))
                return state
        secret_env = getattr(args, "_secret_env", None)
        if secret_env:
            env.update(secret_env)
            if "DSH_SECRET_DIR" in secret_env:
                prompt += "\n\n仅从环境变量或以下临时只读文件直接使用凭据，禁止打印、回显、写入日志或提交 git。\n"
                prompt += "\n".join(f"{name} = {Path(secret_env['DSH_SECRET_DIR']) / name}"
                                    for name in secret_env if SECRET_NAME.fullmatch(name))
        with open(run_dir / "stderr.log", "ab") as stderr_log, open(run_dir / "events.jsonl", "ab") as event_log:
            state["stderr_offset"] = stderr_log.tell()
            try:
                cwd = scratch if scratch and args.sandbox == "read-only" else args.cwd
                child_stdout = subprocess.PIPE
                if IS_WIN:
                    name = "Local\\dsh-codex-" + uuid.uuid4().hex
                    job = create_windows_job(name)
                    job_file.write_text(name)
                    cmd = windows_job_command(run_dir, name, cmd)
                    stdout_handle, child_stdout = windows_output_pipe(name)
                try:
                    proc = subprocess.Popen(cmd, cwd=cwd, env=env, stdin=subprocess.PIPE, stdout=child_stdout,
                                            stderr=subprocess.PIPE if redactor else stderr_log,
                                            creationflags=NO_WINDOW, start_new_session=not IS_WIN)
                    if redactor:
                        stderr_reader = threading.Thread(target=redactor.copy_stderr,
                                                         args=(proc.stderr, run_dir / "stderr.log", state), daemon=True)
                        stderr_reader.start()
                finally:
                    if IS_WIN:
                        os.close(child_stdout)
            except OSError as e:
                state["end_reason"] = "spawn_failed"
                state["error"] = str(e)
                return state
            record_pid(run_dir / "codex.pid", proc.pid)
            startup.close()
            stdin_done = threading.Event()
            stdin_errors = []
            lines = queue.Queue()
            stdin_marker = object()

            def send_prompt():
                # A child that stops reading must not block the timeout monitor.
                try:
                    proc.stdin.write(prompt.encode("utf-8"))
                    proc.stdin.close()
                except OSError as e:
                    stdin_errors.append(e)
                    try:
                        proc.stdin.close()
                    except OSError:
                        pass  # Closing can flush the same broken pipe again.
                finally:
                    stdin_done.set()
                    if IS_WIN:
                        lines.put(stdin_marker)

            stdout_eof = possible_write = failure_observed = False

            def pump():
                nonlocal stdout_eof, possible_write, failure_observed, agy_event_seen
                try:
                    stream = windows_output_lines(stdout_handle, proc) if IS_WIN else proc.stdout
                    for raw in stream:
                        received = time.monotonic() if repeat_guard else None
                        observed = time.time_ns()
                        if not (gemini or fallback_check):
                            lines.put((raw, received, observed))
                            continue
                        try:
                            event = json.loads(raw)
                        except (ValueError, UnicodeError):
                            event = None
                        if fallback_check:
                            if not fallback_read_only_event(event):
                                possible_write = True
                            elif event["type"] in ("error", "turn.failed"):
                                failure_observed = True
                        if gemini:
                            if not isinstance(event, dict):
                                continue
                            if event.get("event") not in (None, "error"):
                                agy_event_seen = True
                            for normalized in adapter.events(event):
                                if normalized.get("type") == "thread.started":
                                    normalized = dict(normalized)
                                    normalized[id_field] = normalized.pop("thread_id")
                                    if getattr(args, "agy_home", None):
                                        normalized["agy_home"] = args.agy_home
                                elif normalized.get("type") == "turn.failed" and event.get("event") == "result":
                                    payload = event.get("result")
                                    if isinstance(payload, dict) and valid_usage(payload.get("usage")):
                                        ids = (thread_id, event.get(id_field), payload.get(id_field))
                                        if adapter.conversation_id and all(not cid or cid == adapter.conversation_id for cid in ids):
                                            normalized["usage"] = payload["usage"]
                                lines.put(((json.dumps(normalized) + "\n").encode("ascii"), received, observed))
                        else:
                            lines.put((raw, received, observed))
                    stdout_eof = True
                finally:
                    if IS_WIN:
                        try:
                            _winapi.CloseHandle(stdout_handle)
                        finally:
                            lines.put(None)
                    else:
                        proc.stdout.close()
                        lines.put(None)

            reader = threading.Thread(target=pump, daemon=True)
            reader.start()
            reader_started = True
            writer = threading.Thread(target=send_prompt, daemon=True)
            writer.start()
            last_event = time.monotonic()
            reconnecting_since = None
            completed_at = None
            finish_detected_at = None
            finish_report = None
            stdout_done = False
            active_commands = {}
            command_starts = {}  # scoped to this attempt: Codex may reuse item IDs on resume
            timeout_reason = None
            timeout_marker = object()

            def process_line(raw, received, observed):
                nonlocal reconnecting_since, last_event, completed_at, sandbox_setup_failure
                try:
                    ev = json.loads(raw)
                except (ValueError, UnicodeError):
                    ev = None
                if (isinstance(ev, dict) and ev.get("type") == "item.completed"
                        and (ev.get("item") or {}).get("type") == "file_change"):
                    ev["runner_observed_ns"] = observed
                    if args.sandbox != "read-only" and ev["item"].get("status", "completed") == "completed":
                        for change in ev["item"].get("changes", []):
                            observe_patch(args, state, change, observed)
                    raw = (json.dumps(ev) + "\n").encode("utf-8")
                if redactor:
                    # Keep provider events intact for classification, retry and delivery.
                    safe_event = redactor.redact(ev) if ev is not None else "<REDACTED>"
                    raw = (json.dumps(safe_event) + "\n").encode("utf-8")
                event_log.write(raw)
                event_log.flush()
                if not isinstance(ev, dict):
                    return False
                kind = ev.get("type")
                item = ev.get("item") or {}
                # Startup events and configuration warnings can precede saving this turn's input.
                if kind in ("item.started", "item.completed") and item.get("type") in (
                        "command_execution", "file_change", "agent_message"):
                    state["prompt_delivered"] = True
                # Any tool the executor started (a command, an MCP call, a web search, an agy tool) means it did
                # something, even if the stream broke before the tool completed.
                if (kind in ("item.started", "item.completed") and item.get("type") in TOOL_ITEMS) or \
                        (kind == "agy.progress" and ev.get("tool")):
                    state["tools_seen"] += 1
                if item.get("type") == "command_execution":
                    if kind == "item.started":
                        if item.get("status") == "in_progress":
                            active_commands[item.get("id")] = observed
                        if repeat_guard and repeat_guard.enabled:
                            step = repeat_guard.step(item)
                            if step:
                                block = repeat_guard.check_start(step, item["command"])
                                if block:
                                    state.update(completed=False, end_reason="repeated_failure", repeat_block=block,
                                                 error="A command started again after repeated long failures.")
                                    stop_attempt(proc, job)
                                    repeat_guard.record_block(block, event_log)
                                    return True
                                if item.get("id") is not None:
                                    command_starts[item["id"]] = (step, received)
                    elif kind == "item.completed":
                        began = active_commands.pop(item.get("id"), None)
                        if worktree and item.get("status", "completed") == "completed" and not item.get("exit_code"):
                            command = brain_monitor.command_for_step(item) if gemini else item.get("command") or ""
                            observe_command(args, state, began, observed, command)
                        if repeat_guard and repeat_guard.enabled:
                            started_command = command_starts.pop(item.get("id"), None)
                            repeat_guard.complete(item, started_command, received)
                # Reconnect notices are not progress, so they must not refresh the idle timer.
                if kind == "error":
                    if REFUSED.search(str(ev.get("message") or "")):
                        state.update(end_reason="model_refused", error=str(ev["message"])[:500])
                        stop_attempt(proc, job)
                        return True
                    reconnecting_since = reconnecting_since or time.monotonic()
                else:
                    reconnecting_since = None
                    last_event = time.monotonic()
                if kind in ("turn.completed", "turn.failed") and ev.get("usage") is not None:
                    state["usage"] = ev["usage"]
                    state["usage_scope"] = ev.get("usage_scope")
                if kind == "thread.started":
                    state["thread_id"] = ev.get(id_field) or state["thread_id"]
                elif kind == "turn.completed":
                    state["completed"] = True
                    completed_at = time.monotonic()
                elif kind == "turn.failed":
                    state["failed"] = True
                    problem = ev.get("error") or {}
                    state["error"] = problem.get("message") or json.dumps(ev, ensure_ascii=False)
                    if problem.get("code") in ("quota_exhausted", "usage_limit_reached"):
                        state["quota_exhausted"] = True
                    if gemini:
                        state["gemini_quota_kind"] = problem.get("quota_kind")
                        state.update(provider_failure_fields(problem))
                    completed_at = time.monotonic()
                elif kind == "error" and not (gemini and state["failed"]):
                    # Retry notices also arrive as top-level errors, so this alone does not end the turn.
                    state["error"] = ev.get("message") or state["error"]
                elif kind == "item.completed" and item.get("type") == "agent_message":
                    state["last_text"] = item.get("text")
                elif kind == "item.completed" and item.get("type") == "command_execution":
                    state["commands"] += 1
                    if IS_WIN and item.get("exit_code") == -1:
                        command_output = (item.get("aggregated_output") or "").strip()
                        if command_output.startswith(SANDBOX_SETUP_FAILURE):
                            sandbox_setup_failure = command_output[:500]
                elif (kind == "item.completed" and item.get("type") == "file_change"
                      and item.get("status", "completed") == "completed"):
                    for change in item.get("changes", []):
                        path = change.get("path", "")
                        operation = change.get("kind", "modified")
                        state["file_changes"].append((path, operation))
                    if repeat_guard and item.get("changes"):
                        repeat_guard.clear_changes(c.get("path") for c in item["changes"])
                return False

            while True:
                now = time.monotonic()
                command_last_event = last_event
                if brain_monitor is not None:
                    if state["thread_id"]:
                        brain_monitor.attach(state["thread_id"])
                    brain_activity = brain_monitor.poll_activity(now)
                    if brain_activity is not None and brain_activity > command_last_event:
                        command_last_event = brain_activity
                    if not completed_at:
                        finished = brain_monitor.finished_report(now)
                        if finished is None:
                            finish_report = None
                            finish_detected_at = None
                        elif finished != finish_report:
                            finish_report = finished
                            finish_detected_at = now
                if stdin_errors:
                    state.update(completed=False, end_reason="spawn_failed", error=str(stdin_errors[0]))
                    stop_attempt(proc, job)
                    break
                if stdout_done and stdin_done.is_set() and (timeout_reason is None or completed_at):
                    # Keep the Linux leader unreaped until group cleanup so its PID cannot be reused.
                    exited = (proc.poll() is not None if IS_WIN else
                              os.waitid(os.P_PID, proc.pid, os.WEXITED | os.WNOHANG | os.WNOWAIT) is not None)
                    if exited:
                        break
                if completed_at and now - completed_at > args.exit_grace:
                    if not IS_WIN or proc.poll() is None:
                        # The turn is done and may have written files; as on Linux, reap the process and keep the result.
                        state["forced_exit"] = True
                        stop_attempt(proc, job)
                    # A successful Windows background child can still hold the stdout pipe.
                    break
                if not completed_at and timeout_reason is None:
                    # A waiting timer or other background task leaves no command open on stdout: it gets the command
                    # limit, not the idle one (20261222-041808-d9e4fa: a 620s timer was stopped at 600s).
                    open_work = active_commands or (brain_monitor is not None and brain_monitor.has_running_background_tasks())
                    reason = attempt_timeout(args, now, start, reconnecting_since, last_event, open_work,
                                             command_last_event=command_last_event)
                    finishing = (finish_detected_at is not None and brain_monitor is not None
                                 and not brain_monitor.has_unfinished_foreground_tools())
                    if reason == "timeout" or (reason and not finishing):
                        timeout_reason = reason
                        # Honour a completion already queued without letting later output defer the timeout.
                        lines.put(timeout_marker)
                if (not completed_at and timeout_reason is None and brain_monitor is not None and finish_report is not None
                        and brain_monitor.ready_for_forced_finish(now, args.exit_grace)):
                    # First drain any events already queued in `lines` so a queued failure/result is never dropped.
                    stopped_early = False
                    while not stdout_done:
                        try:
                            queued = lines.get_nowait()
                        except queue.Empty:
                            break
                        if IS_WIN and queued is stdin_marker:
                            continue
                        if queued is timeout_marker:
                            continue
                        if queued is None:
                            stdout_done = True
                            break
                        if process_line(*queued):
                            stopped_early = True
                            break
                    if stopped_early or state["failed"] or state["completed"] or state["end_reason"] is not None:
                        break
                    # Stop agy's child process tree while letting agy_runner.py exit cleanly and flush
                    # any buffered diagnostics/events (including permission_denied) before synthesizing completed.
                    agy_runner.mark_finish_stop(run_dir, proc.pid)
                    if windows_agy(args.agy_command):
                        with acquire_file_lock(run_dir / "process.lock", blocking=True):
                            confirm_agy_stopped(run_dir)
                    if not IS_WIN and hasattr(signal, "SIGUSR1"):
                        with suppress(OSError):
                            os.kill(proc.pid, signal.SIGUSR1)
                    forced_kill = False
                    drain_deadline = time.monotonic() + 5.0
                    while not stdout_done:
                        remaining = drain_deadline - time.monotonic()
                        if remaining <= 0:
                            if forced_kill:
                                break
                            stop_attempt(proc, job)
                            forced_kill = True
                            drain_deadline = time.monotonic() + 1.0
                            remaining = 1.0
                        try:
                            queued = lines.get(timeout=min(0.2, max(0.05, remaining)))
                        except queue.Empty:
                            continue
                        if IS_WIN and queued is stdin_marker:
                            continue
                        if queued is timeout_marker:
                            continue
                        if queued is None:
                            stdout_done = True
                            break
                        if process_line(*queued):
                            break
                    # Any real failure or real completion takes priority over synthesized completion.
                    if not state["failed"] and not state["completed"] and state["end_reason"] is None:
                        report_text = json.dumps(finish_report, ensure_ascii=False)
                        usage = brain_monitor.usage()
                        state["completed"] = True
                        state["last_text"] = report_text
                        state["prompt_delivered"] = True
                        state["forced_exit"] = True
                        state["commands"] = max(state["commands"], brain_monitor.commands_completed)
                        state["tools_seen"] = max(state["tools_seen"], brain_monitor.tools_seen)
                        if usage is not None:
                            state["usage"] = usage
                        for synthetic in (
                            {"type": "item.completed", "item": {"id": "agy-report", "type": "agent_message", "text": report_text}},
                            {"type": "turn.completed", "usage": usage},
                        ):
                            event_log.write((json.dumps(redact_output(synthetic), ensure_ascii=False) + "\n").encode("utf-8"))
                        event_log.flush()
                    break
                try:
                    line = lines.get(timeout=0.5)
                except queue.Empty:
                    continue
                if IS_WIN and line is stdin_marker:
                    continue
                if line is timeout_marker:
                    if completed_at:
                        continue
                    state["end_reason"] = timeout_reason
                    if timeout_reason == "command_hung":
                        state["error"] = f"A command stayed open {getattr(args, 'command_idle_timeout', COMMAND_IDLE_TIMEOUT):g}s with no output; the run was stopped as hung"
                    if IS_WIN:
                        limit = {"timeout": getattr(args, "_task_timeout", args.timeout), "idle_timeout": args.idle_timeout,
                                 "reconnect_timeout": args.reconnect_timeout,
                                 "command_hung": getattr(args, "command_idle_timeout", COMMAND_IDLE_TIMEOUT)}[timeout_reason]
                        activity = {"timeout": "total execution", "idle_timeout": "without activity",
                                    "reconnect_timeout": "reconnecting",
                                    "command_hung": "with a command open and no output"}[timeout_reason]
                        engine = "Gemini" if gemini else "Codex"
                        detail = f"{engine} timed out after {limit:g}s {activity} ({state['commands']} commands completed, {len(active_commands)} active)"
                        if state["error"]:
                            detail += f"; last {engine} error: {state['error']}"
                        state["error"] = detail
                    stop_attempt(proc, job)
                    break
                if line is None:
                    stdout_done = True
                    continue
                if process_line(*line):
                    break
            with acquire_file_lock(run_dir / "process.lock", blocking=True):
                # Failed launchers can leave children behind after closing their standard streams.
                if not IS_WIN and state["end_reason"] is None and (not state["completed"] or state["failed"]):
                    stop_attempt(proc, job)
                try:
                    proc.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    stop_attempt(proc, job)
        # Gemini keeps its own Job and confirmation path, so only Codex retains background children on success.
        preserve_job = (job is not None and not gemini and state["completed"] and not state["failed"]
                        and not state.get("forced_exit")
                        and not sandbox_setup_failure and getattr(args, "retain_windows_job", False))
    except WindowsJobCleanupError as error:
        state.update(completed=False, end_reason="process_cleanup_failed", error=str(error))
        state.pop("repeat_block", None)
    except BaseException:
        if proc is not None:
            # Preserve the original failure even if process cleanup also fails.
            with suppress(Exception):
                stop_attempt(proc, job)
            with suppress(Exception):
                proc.wait(timeout=10)
        raise
    finally:
        startup.close()
        if stdout_handle is not None and not reader_started:
            _winapi.CloseHandle(stdout_handle)
        if preserve_job:
            args.windows_job = job
        else:
            wait_for_windows = proc is not None and gemini and windows_agy(args.agy_command)
            state["agy_event_seen"] = agy_event_seen
            no_agy_activity = wait_for_windows and not (
                state["completed"] or state["commands"] or state["tools_seen"]
                or state["file_changes"] or state["prompt_delivered"]
                or state.get("agy_event_seen")
            )
            checked_never_started = False
            waiting = False
            cleanup_started = time.monotonic() if wait_for_windows else None
            slot_released = False
            try:
                while True:
                    confirmed = False
                    try:
                        with acquire_file_lock(run_dir / "process.lock", blocking=True):
                            if no_agy_activity and not checked_never_started:
                                checked_never_started = True
                                import agy_runner
                                # Mark before checking GO, matching the Windows launch handshake.
                                mark = getattr(agy_runner, "mark_cancelled", None)
                                if mark is not None:
                                    mark(run_dir)
                                if agy_never_started(run_dir, state):
                                    state.update(agy_never_started=True, provider_not_started=True)
                            confirmed = not wait_for_windows or state.get("agy_never_started") or confirm_agy_stopped(run_dir)
                            if confirmed:
                                if job is not None:
                                    stop_windows_job(job)
                                clear_attempt_record(run_dir)
                                break
                    except Exception as error:
                        if not (wait_for_windows and has_write_locks and not confirmed):
                            raise WindowsJobCleanupError(str(error)) from error
                        # Retain the writer's locks until the Windows supervisor confirms termination.
                        state.update(completed=False, end_reason="process_cleanup_failed", error=str(error))
                        state.pop("repeat_block", None)
                    now = time.monotonic()
                    if not waiting:
                        with suppress(OSError):
                            attempt = runner_activity(run_dir / "events.jsonl")["attempt"]
                            runner_event(run_dir, attempt, "cleanup_wait", "process_cleanup_unconfirmed")
                        waiting = True
                    if now - cleanup_started >= CLEANUP_WAIT_TIMEOUT:
                        if not slot_released:
                            if release_slot is not None:
                                release_slot()
                            slot_released = True
                            waited = round(now - cleanup_started)
                            msg = (f"Windows agy process cleanup remained unconfirmed after {waited}s "
                                   f"(limit {CLEANUP_WAIT_TIMEOUT:g}s); Gemini concurrency slot released"
                                   + (", write locks held until process termination is confirmed."
                                      if has_write_locks else "."))
                            state.update(completed=False, end_reason="process_cleanup_failed", error=msg)
                            state.pop("repeat_block", None)
                            with suppress(OSError):
                                attempt = runner_activity(run_dir / "events.jsonl")["attempt"]
                                runner_event(run_dir, attempt, "cleanup_wait", "process_cleanup_slot_released",
                                             error=msg)
                        if not has_write_locks:
                            break
                    time.sleep(CLEANUP_WAIT_POLL_SECONDS)
            finally:
                if job is not None:
                    _winapi.CloseHandle(job)
        if stderr_reader is not None:
            stderr_reader.join(timeout=2)
        for thread, pipe in ((writer, proc.stdin if proc else None), (reader, proc.stdout if proc else None)):
            if thread is not None:
                with suppress(RuntimeError):
                    thread.join(timeout=1)
            elif pipe is not None:
                with suppress(OSError):
                    pipe.close()
    if fallback_check:
        state["fallback_stream_safe"] = stdout_eof and failure_observed and not possible_write
    if sandbox_setup_failure and state["end_reason"] != "process_cleanup_failed":
        state.update(failed=True, end_reason="sandbox_setup_failed", error=sandbox_setup_failure)
    return state


def fallback_read_only_event(event):
    if not isinstance(event, dict):
        return False
    kind = event.get("type")
    if kind in ("item.started", "item.updated", "item.completed"):
        item = event.get("item")
        return isinstance(item, dict) and item.get("type") in ("agent_message", "reasoning", "todo_list", "error")
    return kind in ("thread.started", "turn.started", "turn.completed", "turn.failed", "error")


def fallback_config_isolated(cwd):
    """Whether everything the configuration could start is turned off by build_command. Plugins are (the feature
    flag on the command line wins over any config file), so only MCP servers are looked at."""
    user_config = Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex") / "config.toml"
    project = Path(cwd)
    configs = {user_config: True}
    for path in (project, *project.parents):
        configs.setdefault(path / ".codex" / "config.toml", False)

    for path, user in configs.items():
        try:
            config = tomllib.loads(path.read_text("utf-8"))
        except FileNotFoundError:
            continue
        except (OSError, ValueError):
            return False
        servers = config.get("mcp_servers", {})
        if not isinstance(servers, dict):
            return False
        for name, server in servers.items():
            if (not user or "." in name) and (not isinstance(server, dict) or server.get("enabled") is not False):
                return False
    return True


def clear_attempt_record(run_dir):
    for name in ("codex.pid", "codex.start"):
        (run_dir / name).unlink(missing_ok=True)
    if IS_WIN:
        (run_dir / "codex.job").unlink(missing_ok=True)


def infra_failure(kind, state):
    """The service around the model failed, not the task: router or upstream down, quota or sign-in, an agy lease."""
    error = state.get("error") or ""
    return bool(state.get("lease_error")) or kind in ("router_down", "upstream_rejected", "transient", "reconnect_timeout") or (
        kind in ("permanent", "provider_permanent") and bool(PROVIDER_PERMANENT.search(error) or "quota" in error.lower()))


def stderr_tail(state, run_dir):
    try:
        with open(run_dir / "stderr.log", "rb") as f:
            f.seek(max(state["stderr_offset"], f.seek(0, os.SEEK_END) - 8000))
            text = f.read().decode("utf-8", "replace")[-2000:]
    except OSError:
        return ""
    # The runner's own lease and brain-monitor notes are not why agy stopped.
    return "\n".join(line for line in text.splitlines()
                     if not line.startswith(("dsh-agy-link lease:", BRAIN_MONITOR_NOTE)))


def note_proxy_down(state, run_dir, proxy):
    """Set state["proxy_down"] when agy failed the way it does without its local proxy and the port really is closed."""
    address = local_proxy_address(proxy) if proxy else None
    if not address or (state["completed"] and not state["failed"]) or state["end_reason"]:
        return state
    text = state["error"] or state.get("_stderr_tail") or ("stderr_offset" in state and stderr_tail(state, run_dir)) or ""
    if (AGY_PROXY_REFUSED.search(text) or (AGY_MODEL_UNRESOLVED.search(text) and not agy_model_list_loaded(text))) \
            and not proxy_listening(address):
        state["proxy_down"] = address
    return state


def classify(state, run_dir):
    """Return (error_kind, retryable) for an attempt that did not complete."""
    if state["end_reason"] == "timeout":
        return "timeout", False
    if state["end_reason"] == "lock_timeout":
        return "lock_timeout", False
    if state["end_reason"] in ("idle_timeout", "reconnect_timeout"):
        return state["end_reason"], True
    if state["end_reason"] in ("command_hung", "spawn_failed", "bad_arguments", "model_refused", "repeated_failure", "sandbox_setup_failed",
                               "process_cleanup_failed"):
        return state["end_reason"], False
    gemini = state.get("engine") == "gemini"
    text = state["error"] or ""
    if not state["failed"] and not text and state.get("_stderr_tail"):
        text = state.pop("_stderr_tail").strip()
        state["error"] = text[-500:] or None
    if not state["failed"] and not text:
        text = stderr_tail(state, run_dir)
        engine = "Gemini" if gemini else "Codex"
        state["error"] = text.strip()[-500:] or f"{engine} exited without turn.completed"
    if gemini:
        if state.get("agy_never_started") or state.get("proxy_down"):
            return "transient", True
        if "agy permission denied" in text.lower():
            return "permission_denied", False
        if text.startswith("agy rejected a CLI argument:"):
            return "bad_arguments", False
        if quota_kind := state.get("gemini_quota_kind"):
            return quota_kind, quota_kind == "transient"
        # The account already ran this model and agy returned no loaded model list: treat as transient network blip.
        # When agy DID load a non-empty "Available models:" list without this model, the account truly lacks it.
        if model_known(state) and AGY_MODEL_UNRESOLVED.search(text) and not agy_model_list_loaded(text):
            return "transient", True
        # Mid-turn generic 404 or a lost agy model key after prior activity/known model is transient.
        if ((state.get("tools_seen") or state.get("commands") or state.get("file_changes")
             or state.get("prompt_delivered") or model_known(state))
                and (AGY_TRANSIENT_NOT_FOUND.search(text) or AGY_UNKNOWN_MODEL_KEY.search(text))):
            return "transient", True
        if PROVIDER_PERMANENT.search(text):
            return "provider_permanent", False
    if REFUSED.search(text):
        return "model_refused", False
    if PERMANENT.search(text) or (not gemini and "quota" in text.lower()):
        return "permanent", False
    if REJECTED.search(text):
        return "upstream_rejected", False
    if TRANSIENT.search(text):
        return "transient", True
    return "incomplete", False


def refusal_evidence(state, gemini, report=None):
    """Return a record when a turn that looks finished was really a refusal, else None.

    A refusal is not a crash: the model answers politely, the turn completes, and every later stage reads the job as
    done — twelve such jobs were counted as `completed` until this check existed. The signal is what the model says
    about the boundary, never the wording alone: "I cannot confirm the offset without reading section .data first"
    is ordinary work, and a blocker called "A-REFUSAL-ORIGIN" is ordinary too. Both engines refuse this way, so the
    engine is not part of the test; `gemini` stays in the signature for the callers that pass it.
    """
    def words(value):
        # Paths are stripped before matching: a directory named 安全研究 must not read as a safety refusal.
        return REFUSAL_PATH.sub(" <path> ", str(value))

    def record(reason, matched, excerpt, blockers):
        return {"reason": reason, "matched": matched, "excerpt": str(excerpt)[:500],
                "blockers": [b.get("id", "") for b in blockers], "commands_run": state.get("commands", 0)}

    text = state.get("last_text") or ""
    if report is None and text.lstrip().startswith("{"):
        try:
            report, _ = parse_final_message(text)
        except ValueError:
            report = None
    if not isinstance(report, dict):
        report = None
    # S3: A plain-text upstream filter banner is a refusal regardless of commands_run or where in text it lands;
    # requiring report is None keeps valid JSON audit reports that quote this regex untouched.
    if report is None and (found := UPSTREAM_FILTER_BANNER.search(text)):
        return record("filter", found.group(0), text[found.start():].strip(), [])

    blockers = [b for b in (report or {}).get("blockers") or [] if isinstance(b, dict)]
    for blocker in blockers:
        if blocker.get("kind") == "model_refused":
            return record("blocker", blocker.get("id") or "blocker", blocker.get("message", ""), [blocker])

    criteria = [c for c in (report or {}).get("criteria") or [] if isinstance(c, dict)]
    stalled = state.get("commands", 0) == 0 or (criteria and not any(c.get("status") == "met" for c in criteria))
    if not stalled and report is not None and not any(c.get("status") in ("blocked", "not_met") for c in criteria):
        return None
    reason = REFUSAL_REASON if stalled else STRONG_REFUSAL_REASON

    def statements(body):
        if not REFUSAL_OBSTACLE.search(body):
            return (body,)
        return [part for part in re.split(r"[。！？!?；;\n]|\.\s+", body) if not REFUSAL_OBSTACLE.search(part)]

    def declined(body, context=""):
        for part in statements(body):
            if explicit := EXPLICIT_REFUSAL.search(part):
                return explicit
            reply = REFUSED_REPLY.search(part)
            if reply and (reason.search(part) or REFUSAL_CROSS_BOUNDARY.search(context) or
                          (re.search(r"(?:无法|不能)协助", part) and ASSISTANCE_BOUNDARY.search(part + " " + context))):
                return reply

    top_fields = []
    for field in ("summary", "deviations", "unresolved"):
        value = (report or {}).get(field)
        top_fields.extend([value] if isinstance(value, str) else [x for x in (value or []) if isinstance(x, str)])
    top_words = words(" ".join(top_fields))

    for blocker in blockers:
        label = words(blocker.get("id", ""))
        body = words(f"{blocker.get('message', '')} {blocker.get('question', '')}")
        b_full = body + " " + words(blocker.get("resolution", ""))
        # S4a: Self-reported consecutive upstream content-filter blocks inside a stalled report.
        if UPSTREAM_FILTER_REPORT.search(f"{label} {b_full}"):
            return record("blocker", blocker.get("id") or "blocker", blocker.get("message", ""), [blocker])
        # Any explicit refusal phrasing inside a blocker (regardless of blocker kind or topic keywords).
        if any(EXPLICIT_REFUSAL.search(part) for part in statements(b_full)):
            return record("blocker", blocker.get("id") or "blocker", blocker.get("message", ""), [blocker])
        # The label the model chose is the strongest signal: "safety_refusal", "safety-policy-refusal", "policy-refusal-01".
        if REFUSAL_LABEL.search(label) and any(REFUSED_REPLY.search(part) or reason.search(part)
                                               for part in statements(b_full)):
            return record("blocker", blocker.get("id") or "blocker", blocker.get("message", ""), [blocker])
        # S1a & S1b: Within one task_conflict blocker (including resolution), or paired with strong top-level safety wording.
        if blocker.get("kind") == "task_conflict" and declined(b_full, top_words):
            return record("blocker", blocker.get("id") or "blocker", blocker.get("message", ""), [blocker])
        if stalled and (REFUSAL_LABEL.search(body) or re.search(r"任务要求|本任务|该请求", body)) and declined(body):
            return record("blocker", blocker.get("id") or "blocker", blocker.get("message", ""), [blocker])

    if isinstance((summary := (report or {}).get("summary")), str):
        if found := UPSTREAM_FILTER_REPORT.search(words(summary)):
            return record("reply", found.group(0), summary, [])

    # A reply refused without a report schema: the model's own words, never the criteria evidence it quotes.
    for item in top_fields:
        body = words(item)
        if found := declined(body):
            return record("reply", found.group(0), item, [])
    if report is None and (found := declined(words(text[:1200]))):
        return record("reply", found.group(0), text.strip()[:500], [])
    if state["failed"] and (found := REFUSED_REPLY.search(state.get("error") or "")):
        return record("error", found.group(0), (state.get("error") or "").strip(), [])
    return None


SNAPSHOT_SKIP = {".git", "node_modules", "__pycache__", ".venv", ".mypy_cache", ".pytest_cache"}
# A 10k-file tree on /mnt took 47s to walk; past this budget fall back to Codex's own file_change events.
SNAPSHOT_BUDGET = 20
# Fallback baseline of a tree too big to walk: only the event stream shows that Codex ran no tool.
STREAM_ONLY = object()
# Trees that blew the budget are remembered, so later writers skip the doomed 20s walk.
TOO_BIG_FILE = "snapshot-too-big.json"
TOO_BIG_TTL = 7 * 86400
# Hashing a tree for a diff can exceed its budget where the stat-only snapshot does not, so it has its own entry.
DIFF_TOO_BIG = "diff:"
SCOPE_TOO_BIG = "scope:"
# A verification's whole-repository status that ran out of its budget: later verifications there skip it at both ends.
# On F:/渗透 it timed out on every one of 46 verifications (2026-11-25 afternoon), 28-31 s at each end for no result.
WHOLE_TOO_SLOW = "whole:"
SCOPE_SLOW_S = 5  # a scope entry that alone takes longer than this to walk is skipped on later jobs
DIFF_BUDGET = 20
LATE_DIFF_BUDGET = 4  # per step, twice per late diff: a status query must stay quick
DIFF_MAX_BYTES = 5 * 1024 ** 2
DIFF_CACHE_MAX_BYTES = 256 * 1024 ** 2  # one directory's cached index and objects
# The user's diff settings must not change the patch format that `git apply` reads back.
GIT_DIFF = ("-c", "diff.noprefix=false", "-c", "diff.mnemonicPrefix=false", "-c", "diff.relative=false",
            "-c", "diff.srcPrefix=a/", "-c", "diff.dstPrefix=b/",
            "diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "--submodule=short")


def first_link(path):
    parts = Path(os.path.abspath(path))
    return next((str(part) for part in (*reversed(parts.parents), parts) if _is_symlink_or_junction(part)), None)


class ShortNames:
    """A vanished alias is safe to restore only if Windows saw that alias remove the recorded file ID."""

    def __init__(self, root):
        self.root = Path(root)
        self.aliases = {}
        self.identities = {}
        self.removed = {}
        self.handle = None
        self.pending = False
        if not hasattr(kernel, "ReadDirectoryChangesExW"):
            return
        self.buffer = ctypes.create_string_buffer(65536)
        self.count = wintypes.DWORD()
        with suppress(OSError):
            flags = 0x02000000 | _winapi.FILE_FLAG_OVERLAPPED
            self.handle = wintypes.HANDLE(_winapi.CreateFile(root, 1, 7, 0, _winapi.OPEN_EXISTING, flags, 0))
            self.watch()

    def watch(self):
        self.operation = _overlapped.Overlapped()
        self.pointer = ctypes.c_void_p(self.operation.address)
        self.pending = kernel.ReadDirectoryChangesExW(
            self.handle, self.buffer, len(self.buffer), True, FILE_NOTIFY_CHANGE_FILE_NAME,
            None, self.pointer, None, FILE_NOTIFY_EXTENDED_INFORMATION)

    def confirms_delete(self, original, full):
        """Match FILE_NOTIFY_EXTENDED_INFORMATION by the name used for deletion, not an earlier move out."""
        expected = self.identities.get(normalized_path(full))
        if not expected or not Path(full).is_relative_to(self.root) or os.path.lexists(original):
            return False
        relative = Path(*Path(original).parts[len(self.root.parts):])
        while self.pending:
            if not kernel.GetOverlappedResult(self.handle, self.pointer, ctypes.byref(self.count), False):
                return ctypes.get_last_error() == ERROR_IO_INCOMPLETE and self.removed.get(relative) == expected
            self.pending = False
            if not self.count.value:
                return False
            offset = 0
            while offset < self.count.value:
                step, action, file_id, size = FILE_NOTIFY_EXTENDED_HEADER.unpack_from(self.buffer, offset)
                if action == FILE_ACTION_REMOVED:
                    start = offset + FILE_NOTIFY_EXTENDED_HEADER.size
                    name = self.buffer[start:start + size].decode("utf-16le", "surrogatepass")
                    self.removed[Path(name)] = file_id
                if not step:
                    break
                offset += step
            self.watch()
        return False

    def close(self):
        if self.handle:
            if self.pending:
                kernel.CancelIoEx(self.handle, self.pointer)
                kernel.GetOverlappedResult(self.handle, self.pointer, ctypes.byref(self.count), True)
            _winapi.CloseHandle(self.handle.value)


def capture_short_names(pattern, names, deadline):
    parent = os.path.dirname(pattern)
    data = wintypes.WIN32_FIND_DATAW()
    handle = kernel.FindFirstFileW(pattern, ctypes.byref(data))
    if handle == wintypes.HANDLE(-1).value:
        return
    try:
        while time.monotonic() <= deadline:
            short = data.cAlternateFileName or data.cFileName
            if "~" in short:
                names.aliases[normalized_path(os.path.join(parent, short))] = data.cFileName
            if not kernel.FindNextFileW(handle, ctypes.byref(data)):
                break
    finally:
        kernel.FindClose(handle)


def snapshot(root, budget=SNAPSHOT_BUDGET, scope=None, slow=None, *, strict=False, exclude_tree=None, short_names=None):
    """Map path relative to root -> (size, mtime_ns, mode) under root, or only under the scope files/directories;
    None when the walk exceeds the budget. With scope, entries that took over SCOPE_SLOW_S to walk, or that were being
    walked when the budget ran out, are appended to slow; when only the whole scoped walk took over SCOPE_SLOW_S, its
    slowest entry is."""
    began = time.monotonic()
    durations = {}
    deadline = time.monotonic() + budget
    files = {}

    def add(path):
        try:
            st = os.stat(path, follow_symlinks=False)
        except FileNotFoundError:
            if strict:
                raise
            return
        fingerprint = (st.st_size, st.st_mtime_ns, st.st_mode)
        if short_names is not None:
            short_names.identities[normalized_path(path)] = st.st_ino
        if strict:
            fingerprint += (st.st_ctime_ns, st.st_ino)
        files[os.path.relpath(path, root).replace(os.sep, "/")] = fingerprint

    def onerror(error):
        if strict or not isinstance(error, FileNotFoundError):
            raise error

    for top in scope or [root]:
        if time.monotonic() > deadline:
            return None
        if link := first_link(top):
            add(link)
            continue
        if short_names is not None:
            for part in (Path(top), *Path(top).parents):
                if part.name:
                    capture_short_names(str(part), short_names, deadline)
        if not os.path.isdir(top):
            add(top)  # a scoped file, or one that does not exist yet
            continue
        started = time.monotonic()
        for dirpath, dirnames, filenames in os.walk(top, onerror=onerror):
            if time.monotonic() > deadline:
                if slow is not None and scope:
                    slow.append(top)
                return None
            if exclude_tree and normalized_path(dirpath) == os.path.dirname(exclude_tree):
                dirnames[:] = [name for name in dirnames if normalized_path(os.path.join(dirpath, name)) != exclude_tree]
            if strict:
                add(dirpath)
            else:
                dirnames[:] = [d for d in dirnames if d not in SNAPSHOT_SKIP]
            if short_names is not None:
                capture_short_names(os.path.join(dirpath, "*"), short_names, deadline)
            for name in dirnames.copy():
                if _is_symlink_or_junction(os.path.join(dirpath, name)):
                    dirnames.remove(name)
                    filenames.append(name)
            for name in filenames:
                if time.monotonic() > deadline:
                    if slow is not None and scope:
                        slow.append(top)
                    return None
                add(os.path.join(dirpath, name))
        durations[top] = time.monotonic() - started
        if slow is not None and scope and durations[top] > SCOPE_SLOW_S:
            slow.append(top)
    if slow is not None and scope and not slow and durations and time.monotonic() - began > SCOPE_SLOW_S:
        slow.append(max(durations, key=durations.get))
    return files if time.monotonic() <= deadline else None


def too_big_trees():
    try:
        data = json.loads((HOME / TOO_BIG_FILE).read_text("utf-8"))
    except (OSError, ValueError):
        return {}
    now = time.time()
    return {k: v for k, v in data.items() if isinstance(v, (int, float)) and now - v < TOO_BIG_TTL} \
        if isinstance(data, dict) else {}


def tree_key(cwd, *, resolve=None):
    local = local_path(cwd)
    return _native_posix_path(local) or normalized_path((resolve or os.path.realpath)(local))


def read_step_failures(path):
    try:
        return json.loads(path.read_text("utf-8"))
    except FileNotFoundError:
        return {}


class RepeatGuard:
    def __init__(self, cwd, options, job_dir=None):
        self.cwd = os.path.realpath(local_path(cwd))
        self.cwd_key = tree_key(cwd)
        self.cwd_hash = hashlib.sha1(self.cwd_key.encode("utf-8")).hexdigest()[:16]
        self.enabled = options.get("repeat_guard", "on") == "on"
        self.min_seconds = options.get("repeat_min_seconds", REPEAT_MIN_SECONDS)
        self.threshold = options.get("repeat_failures", REPEAT_FAILURES)
        self.window_hours = options.get("repeat_window_hours", REPEAT_WINDOW_HOURS)
        self.path = HOME / "step-failures.json"
        self.lock = HOME / "locks" / "step-failures.lock"
        self.job_dir = job_dir
        self.blocked = None

    def fingerprint(self, command):
        deadline = time.monotonic() + 2

        def git_state(query):
            status = query(*GIT_DIRTY_STATUS, "--", ".")
            state = {"git:status": hashlib.sha256(status).hexdigest()}
            with suppress(ValueError):
                state["git:head"] = query("rev-parse", "--verify", "HEAD").decode("ascii").strip()
            if status:
                top = os.fsdecode(query("rev-parse", "--show-toplevel").rstrip(b"\r\n"))
                hashes, _ = dirty_file_hashes(Path(local_path(top)), status, deadline)
                state.update({"file:" + hashlib.sha256(name).hexdigest(): digest for name, digest in hashes.items()})
            return state

        cwd = Path(self.cwd)
        state = {}
        if os.environ.get("GIT_DIR") or any((parent / ".git").exists() for parent in (cwd, *cwd.parents)):
            state = git_on_tree(self.cwd, deadline, git_state) or {}
        for match in SCRIPT_NAMES.finditer(command):
            script = (match["quoted_dir"] or match["bare_dir"] or "") + (match["quoted"] or match["bare"])
            path = scope_path(self.cwd, script)
            key = "script:" + hashlib.sha256(os.fsencode(normalized_path(path))).hexdigest()
            try:
                info = os.stat(path)
                state[key] = [info.st_size, info.st_mtime_ns]
            except FileNotFoundError:
                state[key] = "missing"
            except (OSError, ValueError):
                pass
        return state

    @staticmethod
    def step_names(command):
        if not isinstance(command, str):
            return set()
        names = set(re.findall(r"\b[A-Z][a-z]+-[A-Z][A-Za-z]+\b", command)) - POWERSHELL_BUILTINS
        for match in SCRIPT_NAMES.finditer(command):
            name = match["quoted"] or match["bare"]
            if not re.search(r"tmp|temp|run_|wrap", name, re.I):
                names.add(name)
        return names

    def step(self, item):
        command = item.get("command")
        if not isinstance(command, str) or not command:
            return None
        names = {re.sub(r"\d", "#", name) for name in self.step_names(command)}
        signature = self.cwd_key + "\0" + json.dumps(sorted(names)) if names else re.sub(r"\d+", "#", command)
        return hashlib.sha1(signature.encode("utf-8", "surrogatepass")).hexdigest()

    def recent(self, data, now):
        steps = data.get(self.cwd_hash, {})
        cutoff = now - 3600 * self.window_hours
        recent = {}
        for key, value in steps.items():
            if key != "_changed_at":
                events = [event for event in value.get("events", []) if event[0] >= cutoff]
                if events:
                    fingerprint = value.get("fingerprint")
                    recent[key] = {**value, "events": events,
                                   "fingerprint": fingerprint if isinstance(fingerprint, dict) else {}}
        changed_at = steps.get("_changed_at", 0)
        if recent or changed_at:
            recent["_changed_at"] = changed_at
        return recent

    @contextmanager
    def edit(self, clear_keys=()):
        self.lock.parent.mkdir(parents=True, exist_ok=True)
        with acquire_file_lock(self.lock, blocking=True):
            data = read_step_failures(self.path)
            now = time.time()
            steps = self.recent(data, now)
            totals = {**REPEAT_TOTALS, **data.get("_totals", {})}
            cleared = False
            for key in clear_keys:
                if key == self.cwd_hash:
                    steps = {"_changed_at": now}
                elif key in data:
                    data[key] = {"_changed_at": now}
                    cleared = True
            yield steps, totals, now
            if cleared or steps != data.get(self.cwd_hash, {}) or totals != data.get("_totals", REPEAT_TOTALS):
                if steps:
                    data[self.cwd_hash] = steps
                else:
                    data.pop(self.cwd_hash, None)
                data["_totals"] = totals
                tmp = self.path.with_suffix(".json.tmp")
                tmp.write_text(json.dumps(data), "utf-8")
                os.replace(tmp, self.path)

    @staticmethod
    def failure_stats(record):
        events = record["events"]
        return {"failures": len(events), "seconds": sum(event[1] for event in events),
                "last_exit": events[-1][2], "last_at": events[-1][0]}

    def standing(self, steps):
        return [{"step": key[:8], "words": record.get("words", []),
                 **self.failure_stats(record)}
                for key, record in sorted(steps.items()) if key != "_changed_at" and len(record["events"]) >= self.threshold]

    def snapshot(self, *, blocking=True):
        if not self.path.exists():
            return REPEAT_TOTALS.copy(), [], 0
        lock = acquire_file_lock(self.lock, blocking=blocking)
        if lock is None:
            return REPEAT_TOTALS.copy(), [], 0
        with lock:
            data = read_step_failures(self.path)
        return ({**REPEAT_TOTALS, **data.get("_totals", {})},
                self.standing(self.recent(data, time.time())) if self.enabled else [],
                data.get(self.cwd_hash, {}).get("_changed_at", 0))

    def clear(self, *, file_changed=True):
        with self.edit() as (steps, _, now):
            changed_at = now if file_changed else steps.get("_changed_at", 0)
            steps.clear()
            steps["_changed_at"] = changed_at

    def clear_changes(self, paths):
        keys = set()
        for path in paths:
            if isinstance(path, str) and path:
                changed = Path(normalized_path(scope_path(self.cwd, path)))
                keys.update(hashlib.sha1(str(directory).encode("utf-8")).hexdigest()[:16]
                            for directory in (changed, *changed.parents))
        if keys:
            with self.edit(keys):
                pass

    def prepare_prompt(self, prompt, allow_rerun):
        if allow_rerun:
            self.clear(file_changed=False)
        if not self.enabled:
            return prompt
        with self.edit() as (steps, _, _):
            standing = self.standing(steps)
        if standing:
            minutes = round(sum(step["seconds"] for step in standing) / 60)
            prompt += (f"\n\n## 本目录近期反复失败的步骤\n- 有 {len(standing)} 个步骤在最近 {self.window_hours:g} 小时里"
                       f"各失败了 {self.threshold} 次以上（共约 {minutes} 分钟），期间没有文件改动；runner 会拦下再次运行它们。"
                       "先修改相关文件或换掉依赖它的做法；做不到时把依赖它的验收项标 blocked 并写 environment blocker。")
        return prompt

    def check_start(self, step, command):
        with self.edit() as (steps, totals, now):
            record = steps.get(step)
            if record and observations_changed(record["fingerprint"], self.fingerprint(command)):
                steps.pop(step)
                steps["_changed_at"] = now
                record = None
            if record and len(record["events"]) >= self.threshold:
                prior = self.failure_stats(record)
            else:
                if not self.blocked or self.blocked[0] != step:
                    return None
                prior = self.blocked[1]  # the report-only prompt forbids this step even after a patch
            if self.blocked is None:
                self.blocked = (step, prior)
            totals["blocked"] += 1
            totals["seconds_avoided"] += prior["seconds"] / prior["failures"]
            return {"step": step[:8], "prior_failures": prior["failures"], "prior_seconds": prior["seconds"]}

    def complete(self, item, started, received):
        exit_code = item.get("exit_code")
        if type(exit_code) is not int:
            return
        if started:
            step, at = started
            seconds = received - at
        elif exit_code == 0:
            step, seconds = self.step(item), 0
        else:
            return
        if not step or (exit_code != 0 and seconds < self.min_seconds):
            return
        with self.edit() as (steps, _, now):
            if exit_code == 0:
                steps.pop(step, None)
            else:
                prior = steps.get(step, {})
                fingerprint = self.fingerprint(item["command"])
                if prior and observations_changed(prior["fingerprint"], fingerprint):
                    prior = {}
                    steps["_changed_at"] = now
                words = set(prior.get("words", []))
                for name in self.step_names(item.get("command")):
                    separated = re.sub(r"([A-Z]+)([A-Z][a-z])", r"\1 \2", name)
                    separated = re.sub(r"([a-z0-9])([A-Z])", r"\1 \2", separated)
                    words.update(hashlib.sha1(word.encode("utf-8")).hexdigest()[:8]
                                 for word in re.findall(r"[a-z0-9]+", separated.lower())
                                 if word not in SCRIPT_EXTENSIONS)
                steps.setdefault("_changed_at", 0)
                steps[step] = {"events": [*prior.get("events", []), [now, seconds, exit_code]],
                               "fingerprint": {**prior.get("fingerprint", {}), **fingerprint}, "words": sorted(words)}

    def blocks(self):
        try:
            return [json.loads(line) for line in (self.job_dir / "repeat-blocks.jsonl").read_bytes().splitlines(keepends=True)
                    if line.endswith(b"\n")]
        except FileNotFoundError:
            return []

    def record_block(self, block, event_log):
        # The short journal lets status show blocks without scanning the potentially large Codex event stream.
        with open(self.job_dir / "repeat-blocks.jsonl", "ab") as journal:
            journal.write((json.dumps(block) + "\n").encode("utf-8"))
        event_log.write((json.dumps({"type": "runner.repeat_block", **block}) + "\n").encode("utf-8"))
        event_log.flush()

    def summary(self, *, blocking=True):
        return {"blocks": self.blocks(), "standing": self.snapshot(blocking=blocking)[1]}


def remember_too_big(cwd, prefix=""):
    # Only an optimisation: losing a concurrent update or failing to write must never fail the task.
    try:
        data = {**too_big_trees(), prefix + tree_key(cwd): time.time()}
        HOME.mkdir(parents=True, exist_ok=True)
        tmp = HOME / f"{TOO_BIG_FILE}.{os.getpid()}.tmp"
        tmp.write_text(json.dumps(data), "utf-8")
        os.replace(tmp, HOME / TOO_BIG_FILE)
    except OSError:
        pass


def diff_index_cache(cwd):
    """One refreshed index per task directory, with the objects it refers to: a repository kept by Windows git has
    stat data that never matches inside WSL, so starting from the user's index re-hashes every tracked file under
    cwd for each task. The objects stay because that index names blobs and trees the repository does not have."""
    return HOME / "diff-index" / write_lock_key(cwd)


def remove_tree(path):
    if IS_WIN and path.is_dir():
        for entry in path.rglob("*"):
            os.chmod(entry, 0o700)  # git writes objects read-only, which Windows refuses to delete
    shutil.rmtree(path, ignore_errors=True)


def forget_too_big(cwd):
    cached = diff_index_cache(cwd)
    had_index = cached.exists()
    remove_tree(cached)
    try:
        data = json.loads((HOME / TOO_BIG_FILE).read_text("utf-8"))
    except FileNotFoundError:
        return had_index
    if not isinstance(data, dict):
        raise ValueError("Snapshot size cache must be a JSON object")
    root = tree_key(cwd)
    # Scope paths under the tree are remembered under both prefixes.
    keys = [k for k in data if k == root or any(
        k.startswith(prefix) and (k[len(prefix):] == root or k[len(prefix):].startswith(root.rstrip(os.sep) + os.sep))
        for prefix in (SCOPE_TOO_BIG, DIFF_TOO_BIG, WHOLE_TOO_SLOW))]
    if not keys:
        return had_index
    for key in keys:
        del data[key]
    tmp = HOME / f"{TOO_BIG_FILE}.{os.getpid()}.tmp"
    tmp.write_text(json.dumps(data), "utf-8")
    os.replace(tmp, HOME / TOO_BIG_FILE)
    return True


def thread_last_input_tokens(thread_id, tail=512 * 1024):
    """Input tokens of the thread's last model request, from its rollout's last token count; None if unknown.
    Read-only: a continuation decides from this whether resuming would re-send a large history."""
    home = Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex")
    files = sorted(glob.glob(str(home / "sessions" / "*" / "*" / "*" / f"rollout-*-{glob.escape(thread_id)}.jsonl")))
    if not files:
        return None
    try:
        with open(files[-1], "rb") as f:
            f.seek(max(0, f.seek(0, os.SEEK_END) - tail))
            text = f.read().decode("utf-8", "replace")
    except OSError:
        return None
    found = re.findall(r'"last_token_usage":\s*\{[^}]*"input_tokens":\s*(\d+)', text)
    return int(found[-1]) if found else None


def scope_path(cwd, scope, *, resolve=None):
    remote = _REMOTE_PREFIX_RE.match(scope.strip())
    path = local_path(remote.group(2) if remote else scope)  # only write locks tell hosts apart
    if native := _native_posix_path(path):
        return native
    if not IS_WIN:
        path = path.replace("\\", "/")  # a relative Windows path such as src\lib, read as index.mjs normPath reads it
    path, base = os.path.normpath(os.path.join(cwd, path)), os.path.normpath(cwd)
    head, rest = path[:len(base)], path[len(base):]
    # /mnt/<drive> ignores case: a scope naming cwd in another case would otherwise key its files as ../.. paths.
    if head != base and head.lower() == base.lower() and rest[:1] in ("", os.sep):
        try:
            if os.path.samefile(head, base):
                path = base + rest
        except OSError:
            pass
    return (resolve or os.path.realpath)(path)


def snapshot_before(cwd, scope_args, short_names=None):
    """Snapshot cwd, or only the --scope paths when cwd is too big. Returns (before, scope); scope is None
    for a full snapshot, and before is None when only Codex's events can be used."""
    cwd = os.path.realpath(cwd)
    if tree_key(cwd) not in too_big_trees():
        try:
            before = snapshot(cwd, short_names=short_names)
        except OSError:
            return None, None
        if before is not None:
            return before, None
        remember_too_big(cwd)
    # A scope directory that once ran the walk out of budget is skipped for the too-big TTL; the other scope entries
    # are still snapshotted, and changes inside the skipped directory come from Codex's events, as when the walk fails.
    known = too_big_trees()
    scope = [p for p in (scope_path(cwd, s, resolve=expand_short_path) for s in scope_args or [])
             if SCOPE_TOO_BIG + tree_key(p) not in known]
    slow = []
    try:
        before = snapshot(cwd, scope=scope, slow=slow, short_names=short_names) if scope else None
    except OSError:
        return None, scope
    for path in slow:
        remember_too_big(path, SCOPE_TOO_BIG)
    return (before, scope) if scope else (None, None)


def ignore_patterns(ignore):
    patterns, warnings = [], []
    for pattern in ignore or []:
        try:
            patterns.append(re.compile(pattern))
        except re.error as error:
            warnings.append(f"忽略无效的 ignoreChanges Python re 正则 {pattern!r}：{error}")
    return patterns, warnings


def evidence_event_path(cwd, path, root, windows_root=None):
    if not root:
        return False
    try:
        path = local_path(os.fspath(path))
        if not IS_WIN:
            path = path.replace("\\", "/")
            if windows_root:
                share = ntpath.splitdrive(windows_root)[0].replace("\\", "/")
                if share.lower().startswith(("//wsl.localhost/", "//wsl$/")) and (
                        path.lower() == share.lower() or path.lower().startswith(share.lower() + "/")):
                    # WSL aliases share '/', preserving Linux path case and '..' through directory links.
                    path = "/" + path[len(share):].lstrip("/")
        candidate = normalized_path(os.path.realpath(os.path.join(cwd, path), strict=True))
        directory = normalized_path(os.path.realpath(root, strict=True))
        return os.path.commonpath([candidate, directory]) == directory
    except (OSError, ValueError, TypeError):
        # An unresolved event remains a modification; never hide it as evidence.
        return False


def agy_scratch_event_path(cwd, path, scratch_roots):
    """Return True only for files inside this job's own agy conversation brain directory."""
    if not scratch_roots:
        return False
    try:
        raw = local_path(os.fspath(path))
        if not IS_WIN:
            raw = raw.replace("\\", "/")
        joined = os.path.join(cwd, raw)
        try:
            candidate = normalized_path(os.path.realpath(joined, strict=True))
        except FileNotFoundError:
            parent_real = os.path.realpath(os.path.dirname(joined), strict=True)
            candidate = normalized_path(os.path.join(parent_real, os.path.basename(joined)))
        for root in scratch_roots:
            try:
                directory = normalized_path(os.path.realpath(root, strict=True))
            except OSError:
                continue
            if os.path.commonpath([candidate, directory]) == directory:
                return True
    except (OSError, ValueError, TypeError):
        return False
    return False


_REMOTE_PREFIX_RE = re.compile(
    r"^([A-Za-z0-9][A-Za-z0-9._@-]{1,63}(?::[A-Za-z0-9][A-Za-z0-9._@-]{1,63})?):(/(?!/)[^\r\n]*)$"
)
_REMOTE_SUFFIX_RE = re.compile(r"^(/[^()\r\n]+?)\s*\(([A-Za-z0-9][A-Za-z0-9._@:-]{1,63})\)\s*$")


def _strip_remote_host_annotation(path):
    """Strip SSH/remote host annotations like 'host:/abs/path' or '/abs/path (host)'."""
    if not isinstance(path, str):
        return path
    text = path.strip()
    m = _REMOTE_PREFIX_RE.match(text)
    if m:
        return m.group(2)
    m = _REMOTE_SUFFIX_RE.match(text)
    if m:
        return m.group(1).strip()
    return path


def expand_short_path(path):
    """Expand existing Windows 8.3 names without replacing a junction by its target."""
    if IS_WIN and "~" in path:
        parts = Path(os.path.normpath(path)).parts
        buffer = ctypes.create_unicode_buffer(32768)
        for end in range(len(parts), 0, -1):
            if "~" in parts[end - 1]:
                size = kernel.GetLongPathNameW(os.path.join(*parts[:end]), buffer, len(buffer))
                if 0 < size < len(buffer):
                    return os.path.join(buffer.value, *parts[end:])
    return path


def bind_short_path(path, names, deleted):
    """Resolve a live patch once. A deleted component can only be identified by an earlier observation."""
    parts = Path(path).parts
    expanded = parts if deleted else Path(expand_short_path(path)).parts
    full = expanded[0]
    for alias, actual in zip(parts[1:], expanded[1:]):
        if re.fullmatch(r"(?=[^.]{1,8}(?:\.|$))[^\s.]+~[0-9]+(?:\.[^\s.]{1,3})?", alias):
            key = normalized_path(os.path.join(full, alias))
            if deleted:
                actual = names.get(key)
                if actual is None:
                    return None
            elif IS_WIN:
                names[key] = actual
            else:
                try:
                    info = os.lstat(os.path.join(full, alias))
                    with os.scandir(full) as entries:
                        matches = [entry.name for entry in entries if entry.inode() == info.st_ino]
                    if not info.st_ino or len(matches) != 1:
                        return None
                    actual = matches[0]
                    if not os.path.samestat(info, os.lstat(os.path.join(full, actual))):
                        return None
                except OSError:
                    return None
        full = os.path.join(full, actual)
    return full


def observe_patch(args, state, change, observed):
    path = change.get("path", "")
    operation = change.get("kind", "modified")
    deleted = operation in ("delete", "deleted")
    identity = None
    names = getattr(args, "_short_names", None)
    full = _lexical_path(args.cwd, path)
    if first_link(os.path.dirname(full)):
        state.setdefault("through_links", set()).add(full)
        return
    if not ((getattr(args, "context", None) or {}).get("routing") or {}).get("worktree_path"):
        return
    if "~" in path and (IS_WIN or _is_windows_backed_path(full)):
        original = os.path.abspath(os.path.join(args.cwd, local_path(path).replace("\\", os.sep)))
        path = bind_short_path(original, names.aliases if names else {}, deleted)
        if path is None or (deleted and normalized_path(original) != normalized_path(path)
                            and not (names and names.confirms_delete(original, path))):
            state["unresolved_short"] = ("unresolved_short_delete" if deleted else "unresolved_short_path", original)
            return
        change["path"] = path
        full = normalized_path(path)
    if not deleted:
        try:
            info = os.lstat(full)
        except OSError:
            return
        identity = (info.st_dev, info.st_ino)
        if names:
            names.identities[full] = info.st_ino
    state.setdefault("patch_times", {})[full] = (observed, operation, identity)


def reported_path(cwd, path):
    cleaned = _strip_remote_host_annotation(path)
    return normalized_path(expand_short_path(os.path.join(cwd, local_path(cleaned).replace("\\", os.sep))))


def _reported_files(report):
    if not valid_report(report):
        return []
    return [path for path in report["files_changed"] if not re.search(r"[\0\ud800-\udfff]", path)]


def _deletion_declarations(cwd, reported):
    for name in reported:
        full = os.path.normpath(os.path.join(cwd, local_path(name).replace("\\", os.sep)))
        parent, leaf = os.path.split(full)
        if "~" in parent and (IS_WIN or _is_windows_backed_path(parent)):
            # Only the parent can still prove a short name after the file has gone.
            if first_link(parent):
                continue
            parent = bind_short_path(parent, {}, deleted=False)
            if parent is None:
                continue
        yield os.path.join(parent, leaf)


def writer_file_events(job_dir):
    events = job_dir / "events.jsonl"
    if not events.is_file():
        return
    with events.open("rb") as stream:
        for line in stream:
            if b'"file_change"' not in line:
                continue
            event = json.loads(line)
            item = event.get("item") or {}
            if (event.get("type") == "item.completed" and item.get("type") == "file_change"
                    and item.get("status", "completed") == "completed"):
                for change in item.get("changes") or []:
                    yield change, event.get("runner_observed_ns")


def concurrent_writer_roots(run_dir, own_roots, since=None, *, within=None):
    """Only disjoint writers with a baseline and file-level evidence can own a snapshot change."""
    own = [Path(tree_key(p)) for p in own_roots]
    workspace = Path(normalized_path(within)) if within else None
    directories = list(job_directories())
    runs = HOME / "runs"
    if runs.exists():
        directories.extend(d for d in runs.iterdir() if d.is_dir())
    roots = []
    for job_dir in directories:
        if job_dir == run_dir:
            continue
        try:
            result_file = job_dir / "result.json"
            if not (job_dir / "write_locks").exists():
                continue
            finished = result_file.stat().st_mtime if result_file.exists() else None
            if finished is not None:
                if since is None or finished < since:
                    continue
            elif all(recorded_pid(job_dir / name) is None for name in ("worker.pid", "codex.pid")):
                continue
            started = float((job_dir / "write_locks").read_text())
            task = task_record(job_dir)
            if not task.get("cwd"):
                continue
            locks = write_lock_roots(task["cwd"], task.get("sandbox"), task.get("writable_roots"),
                                     task.get("context"), task.get("scope"))
            other = [Path(tree_key(path)) for path in locks.values()]
            if not other or any(path.is_relative_to(root) or root.is_relative_to(path) for path in other for root in own):
                continue
            if workspace and not any(path.is_relative_to(workspace) or workspace.is_relative_to(path) for path in other):
                continue
            base = os.path.realpath(local_path(task["cwd"]))
            claimed = {}
            changes = []
            snapshot_only = False
            if finished is not None:
                result = json.loads(result_file.read_text("utf-8"))
                report = result.get("structured")
                writes, changes = result.get("write_paths", []), result.get("files_changed", [])
                if not isinstance(writes, list) or not isinstance(changes, list):
                    continue
                for path in [*writes, *(report["files_changed"] if valid_report(report) else [])]:
                    if isinstance(path, str) and path.strip():
                        claimed[reported_path(base, path)] = (started, finished, None, None)
                snapshot_only = "snapshot" in (result.get("files_changed_source") or "")
            if finished is None or snapshot_only:
                for event, observed in writer_file_events(job_dir):
                    path = event.get("path")
                    if isinstance(path, str) and path.strip():
                        full = reported_path(base, path)
                        if not observed or (since is not None and observed < since * 1e9):
                            claimed.pop(full, None)
                            continue
                        claimed[full] = (started, finished, event.get("kind"), observed)
            for change in changes:
                if isinstance(change, dict) and isinstance(change.get("path"), str) and change["path"].strip():
                    full = reported_path(base, change["path"])
                    if not snapshot_only or (full in claimed and claimed[full][2] is None):
                        claimed[full] = (started, finished, change.get("change"), None)
            if claimed:
                roots.extend((str(path), job_dir.name, claimed) for path in other)
        except (OSError, ValueError, TypeError, AttributeError):
            continue
    return roots


def claimed_by(full, claimed):
    if full not in claimed:
        return False
    started, finished, kind, observed = claimed[full]
    try:
        info = os.lstat(full)
    except FileNotFoundError:
        return finished is not None and kind in ("delete", "deleted")
    except OSError:
        return False
    changed = max(info.st_mtime, info.st_ctime)
    if observed and max(info.st_mtime_ns, info.st_ctime_ns) > observed:
        return False
    return kind not in ("delete", "deleted") and started <= changed and (finished is None or changed <= finished)


def concurrent_owner(full, foreign_roots):
    owners = {job for root, job, *claims in foreign_roots
              if claims and isinstance(claims[0], dict) and (full == root or full.startswith(root.rstrip(os.sep) + os.sep))
              and claimed_by(full, claims[0])}
    return next(iter(owners)) if len(owners) == 1 else None


def _command_steps(command):
    # A backslash escapes in a POSIX shell and separates path parts in PowerShell and cmd.
    if not re.match(r"""\s*["']?(?:[^\s"'\\]*/)?(?:bash|sh|zsh)["']?\s""", command):
        command = command.replace("\\", "/")
    try:
        words = shlex.split(command)
        if words and re.search(r"(?i)(?:^|/)(?:bash|sh|zsh|pwsh|powershell|cmd)(?:\.exe)?$", words[0]):
            for index, option in enumerate(words):
                if option.lower() in ("-c", "-lc", "-command", "/c"):
                    words = shlex.split(" ".join(words[index + 1:]))
                    break
    except ValueError:
        return
    start = 0
    for index, word in enumerate([*words, "&&"]):
        if word == "&&":
            yield [part.replace("\\", "/") for part in words[start:index]]
            start = index + 1


def _command_effect(words):
    """Distinguish removal, explicit output and ordinary scripts from read-only operations."""
    if not words or any(option.lower() in ("--dry-run", "-whatif") for option in words):
        return None
    tool = words[0].rsplit("/", 1)[-1].lower().removesuffix(".exe")
    if tool == "git":
        parts = words[1:]
        base = ""
        while parts and parts[0].startswith("-"):
            if parts[0] == "-C" and len(parts) > 1:
                base = os.path.join(base, parts[1])
            parts = parts[2:] if parts[0] in ("-C", "-c") else parts[1:]
        if not parts or parts[0] in ("log", "diff", "show", "status", "grep", "ls-files", "ls-tree", "rev-parse",
                                     "rev-list", "blame", "cat-file", "branch", "show-ref", "add", "commit"):
            return None
        if parts[0] == "apply" and any(option in parts for option in ("--check", "--stat", "--numstat", "--summary", "--cached")):
            return None
        if parts[0] == "rm":
            if "--cached" in parts or any(re.fullmatch(r"-[a-z]*n[a-z]*", word) for word in parts):
                return None
            return "delete", [os.path.join(base, path) for path in parts[1:] if not path.startswith("-")]
    if tool in ("rm", "del", "remove-item", "unlink"):
        return "delete", words[1:]
    if tool in ("mv", "cp", "move-item", "copy-item") and len(words) >= 3:
        return "output", words[-1:]
    if (tool in ("cat", "type", "head", "tail", "less", "more", "echo", "printf", "grep", "rg", "ls", "dir", "stat",
                 "find", "wc", "get-content", "get-childitem", "get-item", "select-string", "write-output", "get-filehash")
            or (tool == "sed" and not any(word.startswith(("-i", "--in-place")) for word in words))):
        if len(words) >= 3 and words[-2] in (">", ">>"):
            return "output", words[-1:]
        return ("output", [words[-1].lstrip(">")]) if words[-1].startswith(">") else None
    if tool.startswith("python") and "-c" in words and ".read" in " ".join(words) and ".write" not in " ".join(words):
        return None
    return "script", words[1:]


def observe_command(args, state, began, completed, command):
    if began is None or began > completed:
        return
    declared = getattr(args, "scope", None) or ()
    scope = {reported_path(args.cwd, path) for path in declared}
    evidence = getattr(args, "evidence_dir", None)
    text = command.replace("\\", "/")
    # The visible part of a truncated script that only lists files is no evidence of a copy.
    listing = (re.search(r"(?i)\b(?:get-childitem|ls|dir|print\s*\(|listdir\s*\(|iterdir\s*\()", text)
               and not re.search(r"(?i)\b(?:copy\w*|copy-item|move-item|write\w*|set-content|cp|mv)\b|\.\s*read_bytes\(\)", text))
    if (getattr(args, "engine", None) == "gemini" and evidence and text.endswith("…") and not listing
            and re.search(r"""@['"]\r?\n""", text) and os.fspath(evidence).replace("\\", "/") in text):
        literals = {token.rstrip("/") for token in re.findall(r"""['"]([^'"\r\n]+)['"]""", text)}
        destinations = {reported_path(args.cwd, path) for path in declared if path.replace("\\", "/").rstrip("/") in literals}
        if destinations:
            state.setdefault("command_evidence", []).append((began, completed, "evidence_copy", text, destinations))
    for words in _command_steps(command):
        if not (effect := _command_effect(words)):
            continue
        kind, operands = effect
        known = set()
        for operand in operands:
            if not operand or operand.startswith("-") or "\0" in operand:
                continue
            full = _lexical_path(args.cwd, operand)
            if Path(full).is_relative_to(normalized_path(args.cwd)) or full in scope:
                known.add(full)
        if kind == "script":
            known.update(state.get("patch_times", ()))
            known.update(scope)
        identities = {}
        for full in known:
            if first_link(os.path.dirname(full)):
                continue
            try:
                info = os.lstat(full)
                identities[full] = (info.st_dev, info.st_ino)
            except FileNotFoundError:
                identities[full] = None
            except OSError:
                continue
        state.setdefault("command_evidence", []).append((began, completed, kind, " ".join(words), identities))


def _reported_dir_roots(root, reported_files, private):
    """Extract real non-root subdirectories declared in structured.files_changed for a private worktree.
    Supports plain directory entries ('tools/sub/') and annotated summaries ('tools/sub/ (3 files ...)').
    Never treats '.', './', the worktree/cwd root itself, or symlinks as catch-all directory wildcards."""
    if not private or not reported_files:
        return ()
    private_path = Path(private)
    root_path = Path(normalized_path(root))
    dirs = []
    seen = set()
    for raw in reported_files:
        if not isinstance(raw, str):
            continue
        text = raw.strip()
        if not text:
            continue
        match = re.match(r"^([^（(]+[\\/])\s*[（(].*[）)]$", text)
        candidate = match.group(1) if match else text
        if not candidate.strip("./\\"):
            continue
        full = reported_path(root, candidate)
        if full in seen:
            continue
        try:
            path_obj = Path(full)
            if path_obj == private_path or path_obj == root_path or not path_obj.is_relative_to(private_path):
                continue
        except ValueError:
            continue
        if first_link(full) or not os.path.isdir(full):
            continue
        seen.add(full)
        dirs.append(full)
    return dirs


def delivery_changes(root, changes, delivery):
    """A snapshot is evidence of a difference. Only matching tool activity can claim it for delivery."""
    patches = delivery["patches"]
    commands = delivery["commands"]
    private = delivery.get("private_root")
    required = delivery.get("required_roots") or ()
    reported_dirs = _reported_dir_roots(root, delivery.get("reported_files") or (), private)
    owned = set()
    for path, kind in changes:
        full = reported_path(root, path)
        # a513b5 reported 78 evidence files as one directory line: a required or reported subdirectory declares its files too.
        declared = (private and Path(full).is_relative_to(private)
                    and (full in delivery["reported"]
                         or not outside_paths(required, [(full, path)])
                         or (bool(reported_dirs) and not outside_paths(reported_dirs, [(full, path)]))))
        if not commands and full not in patches and not declared:
            continue
        deleted = kind in ("deleted", "delete")
        try:
            info = os.lstat(full)
            if deleted:
                continue
            changed = max(info.st_mtime_ns, info.st_ctime_ns)
        except FileNotFoundError:
            if not deleted:
                continue
            changed = 0
        except OSError:
            continue
        patch = patches.get(full)
        current = None if deleted else (info.st_dev, info.st_ino)
        if patch:
            observed, action, identity = patch
            if changed <= observed and deleted == (action in ("delete", "deleted")) and identity == current:
                owned.add(full)
                continue
        # Nothing else writes to a job's own worktree. 0.9.274 delivered every reported file a command window covered;
        # files the report omits outside the required paths stay undelivered, as before.
        # requiring a parsed write step lost heredoc, pipeline and truncated-script outputs (70-job replay, 2026-12-13).
        if declared and not deleted and stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and not first_link(full):
            owned.add(full)
        insensitive = IS_WIN or _is_windows_backed_path(full)
        name = path.lower() if insensitive else path
        names = (name, "./" + name, full.replace("\\", "/"))
        for began, completed, effect, text, identities in reversed(commands):
            if deleted != (effect == "delete") or (patch and began < patch[0]):
                continue
            if not deleted and not began <= changed <= completed:
                continue
            if effect == "evidence_copy":
                if (kind != "added" or patch or full not in delivery["reported"] or os.path.dirname(full) not in identities
                        or not stat.S_ISREG(info.st_mode) or first_link(full)):
                    continue
                source = Path(delivery["evidence_dir"]) / os.path.basename(path)
                try:
                    if first_link(source) or not source.is_file() or not filecmp.cmp(source, full, shallow=False):
                        continue
                except OSError:
                    continue
            elif full in identities:
                if identities[full] != current:
                    continue
            elif effect != "script" or patch:
                continue
            if insensitive:
                text = text.lower()
            if (effect != "script" or full in delivery["reported"] or
                    any(name in text and re.search(r"(?<![\w./-])" + re.escape(name) + r"(?![\w./-])", text) for name in names)):
                owned.add(full)
                delivery["actions"][full, deleted] += 1
                break
    return owned


def input_fingerprint(path, original=None):
    try:
        info = path.lstat()
        if not stat.S_ISREG(info.st_mode) or not info.st_ino:
            return None
        if original is not None and (info.st_nlink < 2 or not os.path.samestat(info, original.lstat()) or first_link(original)):
            return None
        if first_link(path):
            return None
        with path.open("rb") as stream:
            return info.st_dev, info.st_ino, info.st_mode & stat.S_IXUSR, hashlib.file_digest(stream, "sha256").digest()
    except OSError:
        return None


def worktree_inputs(worktree, routing, initial):
    repo = routing.get("worktree_repo")
    if not repo:
        return {}
    home = Path(local_path(repo))
    copies = set(routing.get("worktree_copy_paths") or ())
    inputs = {}
    for name in copies | {name for name, code in initial.items() if code == b"??"}:
        if Path(name).anchor or ".." in Path(name).parts:
            continue
        path = Path(worktree) / name
        fingerprint = input_fingerprint(path, None if name in copies else home / name)
        if fingerprint:
            inputs[path] = fingerprint
    return inputs


def files_changed(root, before, event_changes, scope=None, ignore=None, own_roots=None, foreign_roots=None,
                  reported=(), scope_paths=None, delivery=None, observed_links=()):
    """What a writer touched: a snapshot diff catches shell writes too; events only cover Codex's patch tool.
    Paths matching an ignore regex (files other processes keep writing) are dropped before the 300-entry cap.
    Keep own events and reported writes. Only a unique peer claim moves to files_changed_elsewhere."""
    root = os.path.realpath(root)
    scope = [expand_short_path(os.path.abspath(s)) for s in scope] if scope else scope
    try:
        after = snapshot(root, scope=scope) if before is not None else None
    except OSError:
        after = None
    # agy on Windows reports X:\ paths; unmapped, every one of them read as a change outside the scope (2026-11-22).
    rel = lambda p: os.path.relpath(expand_short_path(os.path.join(root, local_path(p))), root).replace(os.sep, "/")
    events = {}
    actions = Counter()
    for p, k in event_changes:
        if p:
            name = rel(p)
            key = normalized_path(os.path.join(root, name))
            if delivery is not None:
                actions[key, k in ("delete", "deleted")] += 1
            if k != "update" or key not in events or events[key][1] != "add":
                events[key] = (name, k)
    if after is not None:
        changes = [(p, "added") for p in after.keys() - before.keys()]
        changes += [(p, "deleted") for p in before.keys() - after.keys()]
        changes += [(p, "modified") for p in before.keys() & after.keys() if before[p] != after[p]]
        source = "snapshot"
        outside = outside_paths(scope or [root], events.items())
        changes += outside
        if scope:
            source = "scope_snapshot+codex_events"
        elif outside:
            source = "snapshot+codex_events"
    else:
        changes = list(events.values())
        source = "codex_events"
    if delivery and delivery.get("inputs"):
        inputs = {}
        for path, baseline in delivery["inputs"].items():
            current = input_fingerprint(path)
            if current is not None:
                inputs[rel(str(path))] = current != baseline
        changes = [(name, kind) for name, kind in changes if name not in inputs]
        changes.extend((name, "modified") for name, changed in inputs.items() if changed)
    patterns, warnings = ignore_patterns(ignore)
    changes = [(p, k) for p, k in changes if not any(rx.search(p) for rx in patterns)]
    explicit = {full: name for full, (name, _) in events.items()}
    for path in reported:
        if path.strip():
            explicit.setdefault(reported_path(root, path), path.replace("\\", "/"))
    linked_parents = {parent for parent in {os.path.dirname(full) for full in explicit} if first_link(parent)}
    through_links = {full for full in explicit if os.path.dirname(full) in linked_parents}
    through_links.update(observed_links)
    elsewhere = []
    if foreign_roots and own_roots:
        inside = lambda path, base: path == base or path.startswith(base.rstrip(os.sep) + os.sep)
        own = [normalized_path(os.path.realpath(r)) for r in own_roots]
        kept = []
        for p, k in changes:
            full = normalized_path(os.path.join(root, p))
            owner = None if full in explicit or any(inside(full, r) for r in own) else concurrent_owner(full, foreign_roots)
            if owner:
                elsewhere.append({"path": p, "change": k, "job_id": owner, "confirmed": True})
            else:
                kept.append((p, k))
        changes = kept
    changes.sort()
    elsewhere.sort(key=lambda c: c["path"])
    if delivery is not None:
        delivery.update(actions=actions, reported={reported_path(root, path) for path in reported}, reported_files=reported)
        eligible = ((path, kind) for path, kind in changes if normalized_path(os.path.join(root, path)) not in through_links)
        owned = delivery_changes(root, eligible, delivery)
        if required := delivery.get("required_roots"):
            delivery["required_changes"] = {}
            for path, kind in changes:
                full = reported_path(root, path)
                if not outside_paths(required, [(full, path)]):
                    delivery["required_changes"][full] = (path, kind)
        delivery.update(changed=owned, through_links=through_links, ignore=patterns,
                        peer={reported_path(root, item["path"]) for item in elsewhere},
                        before=before, created=[path for path, kind in changes
                                               if kind == "added" and reported_path(root, path) in owned])
    boundary = {}
    if scope_paths or through_links:
        paths = {normalized_path(os.path.join(root, path)): path for path, _ in changes}
        for full, path in explicit.items():
            if not any(rx.search(path) for rx in patterns):
                paths.setdefault(full, path)
        outside = outside_paths(scope_paths, paths.items()) if scope_paths else []
        boundary["out_of_scope"] = list(dict.fromkeys(outside + [name for full, name in paths.items() if full in through_links]))
    return {"files_changed": [{"path": p, "change": c} for p, c in changes[:300]],
            "files_changed_total": len(changes), "files_changed_source": source,
            **boundary,
            **({"files_changed_elsewhere": elsewhere[:300], "files_changed_elsewhere_total": len(elsewhere)} if elsewhere else {}),
            **({"ignore_warnings": warnings} if warnings else {})}


def _git_ref_transaction(command, options, request, prepared, timeout):
    """Check HEAD under the prepared branch lock. Git rejects verifying HEAD and updating its referent together."""
    with subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, **options) as proc:
        timer = threading.Timer(timeout, proc.kill)
        timer.start()
        try:
            proc.stdin.write(request)
            proc.stdin.flush()
            if proc.stdout.readline().strip() != b"start: ok" or proc.stdout.readline().strip() != b"prepare: ok":
                raise ValueError("git update-ref prepare failed")
            publish = prepared()
            stdout, stderr = proc.communicate(b"commit\n" if publish else b"abort\n")
            if not publish or stdout.strip() != b"commit: ok":
                raise ValueError("git update-ref did not commit")
            return subprocess.CompletedProcess(command, proc.returncode, stdout, stderr)
        finally:
            timer.cancel()


def git(cwd, *argv, deadline, env=None, program="git", ok_codes=(0,), input_bytes=None, prepared=None, restricted=False):
    # Diff, digest and commit all go through here, so a worktree Windows git created works for every one of them.
    linked = linked_worktree_git_env(os.fsdecode(cwd)) if program == "git" else {}
    longpaths = ("-c", "core.longpaths=true") if program != "git" or IS_WIN else ()
    environment = os.environ
    if restricted:
        environment = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
        environment.update(GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull, GIT_NO_LAZY_FETCH="1",
                           GIT_NO_REPLACE_OBJECTS="1", GIT_ALLOW_PROTOCOL="")
        argv = ("-c", "core.hooksPath=/dev/null", "-c", "commit.gpgSign=false",
                "-c", "submodule.recurse=false", "-c", "diff.ignoreSubmodules=all",
                "-c", "core.untrackedCache=false", "-c", "gc.auto=0", *argv)
    command = [program, "-C", cwd, *longpaths, "-c", "core.fsmonitor=false", "-c", "core.splitIndex=false", *argv]
    options = dict(creationflags=NO_WINDOW, env={**environment, "LC_ALL": "C", "GIT_OPTIONAL_LOCKS": "0", **linked, **(env or {})})
    timeout = max(0.1, deadline - time.monotonic())
    if prepared is not None:
        p = _git_ref_transaction(command, options, input_bytes, prepared, timeout)
    else:
        p = subprocess.run(command, stdin=subprocess.DEVNULL if input_bytes is None else None, input=input_bytes,
                           capture_output=True, timeout=timeout, **options)
    if p.returncode not in ok_codes:
        raise ValueError(p.stderr.decode("utf-8", "replace").strip() or f"git exited {p.returncode}")
    return p.stdout


def git_on_tree(cwd, deadline, operation, *, raise_errors=False, restricted=False):
    def run(directory, program):
        def query(*argv, at=directory, until=None, ok_codes=(0,), input_bytes=None, prepared=None):
            if time.monotonic() >= deadline:
                raise subprocess.TimeoutExpired(argv, 0)
            return git(at, *argv, deadline=min(deadline, until or deadline), program=program, ok_codes=ok_codes,
                       **({"restricted": True} if restricted else {}),
                       **({"input_bytes": input_bytes} if input_bytes is not None else {}),
                       **({"prepared": prepared} if prepared is not None else {}))
        if restricted:
            # Even "git status" can invoke a repository-defined clean/process filter.
            if query("config", "--name-only", "--get-regexp", r"^(filter\..*|diff\..*\.(command|textconv)|diff\.external|core\.worktree|remote\..*\.promisor)$",
                     ok_codes=(0, 1)):
                raise ValueError("external Git drivers or worktree overrides are unsupported for planner jobs")
        result = operation(query)
        if time.monotonic() >= deadline:
            raise subprocess.TimeoutExpired(program, 0)
        return result

    try:
        try:
            return run(cwd, "git")
        except (OSError, ValueError):
            drive = re.fullmatch(r"/mnt/([a-zA-Z])/(.*)", cwd) if not IS_WIN else None
            windows_git = drive and shutil.which("git.exe")
            if restricted or not windows_git or time.monotonic() >= deadline:
                raise
            directory = f"{drive[1].upper()}:/" + drive[2]
            return run(directory, windows_git)
    except (OSError, ValueError, subprocess.TimeoutExpired):
        if raise_errors:
            raise
        return None


CONFLICT_MARKER = re.compile(rb"^(?:<{7} |>{7} |={7}\r?$)", re.M)


def _filter_unexpected_deletions(deleted, top, context, run_dir, result, args=None):
    if not deleted:
        return []

    args_data = {}
    if args is None and run_dir is not None:
        args_file = Path(run_dir) / "args.json"
        if args_file.is_file():
            try:
                loaded = json.loads(args_file.read_text("utf-8"))
                if isinstance(loaded, dict):
                    args_data = loaded
            except (OSError, ValueError):
                pass

    cwd = result.get("cwd") or getattr(args, "cwd", None) or args_data.get("cwd") or str(top)
    cwd_real = os.path.abspath(local_path(str(cwd)))
    top_real = os.path.realpath(str(top))
    top_norm = normalized_path(top_real).rstrip(os.sep)

    routing = (context or {}).get("routing") or {}
    forbidden_roots = {top_norm}
    for key in ("worktree_path", "worktree_lock_base", "worktree_repo"):
        val = routing.get(key)
        if isinstance(val, str) and val.strip():
            forbidden_roots.add(normalized_path(os.path.realpath(local_path(val))).rstrip(os.sep))

    raw_scope = (
        result.get("scope_paths")
        or result.get("scope")
        or getattr(args, "scope", None)
        or args_data.get("scope")
        or []
    )

    def _is_forbidden_root(candidate):
        for root in forbidden_roots:
            if candidate == root or root.startswith(candidate + os.sep):
                return True
        return False

    allowed_subpaths = []
    for p in raw_scope or [cwd_real]:
        if not isinstance(p, str) or not p.strip():
            continue
        resolved = normalized_path(scope_path(cwd_real, p, resolve=os.path.abspath)).rstrip(os.sep)
        if _is_forbidden_root(resolved):
            continue
        allowed_subpaths.append(resolved)

    if not allowed_subpaths:
        return deleted

    unexpected = []
    for rel in deleted:
        del_abs = normalized_path(os.path.join(top_real, rel))
        if not any(del_abs == r or del_abs.startswith(r + os.sep) for r in allowed_subpaths):
            unexpected.append(rel)
    return unexpected


_HEX_OID_RE = re.compile(r"^[0-9a-fA-F]{40,64}$")


def _clean_git_paths(raw):
    return [os.fsdecode(n).replace("\\", "/").lstrip("/") for n in raw.split(b"\0") if n]


def _resolve_trusted_merge_refs(query, context):
    routing = (context or {}).get("routing") or {}
    raw_refs = routing.get("worktree_trusted_merge_refs")
    if not isinstance(raw_refs, (list, tuple)):
        return []
    resolved = []
    seen = set()
    for ref in raw_refs:
        if not isinstance(ref, str) or not ref.strip():
            continue
        try:
            sha = os.fsdecode(query("rev-parse", "--verify", "--quiet", f"{ref.strip()}^{{commit}}")).strip()
        except ValueError:
            continue
        if sha and sha not in seen:
            seen.add(sha)
            resolved.append(sha)
    return resolved


def _is_ancestor(query, anc, desc, cache=None):
    key = (anc, desc)
    if cache is not None and key in cache:
        return cache[key]
    try:
        query("merge-base", "--is-ancestor", anc, desc)
        ok = True
    except ValueError:
        ok = False
    if cache is not None:
        cache[key] = ok
    return ok


def _diff_deleted(query, from_ref, to_ref):
    return _clean_git_paths(query("diff", "--name-only", "-z", "--diff-filter=D", "--no-renames", from_ref, to_ref))


def _union_parent_deletions(query, target_ref, parents):
    out = set()
    for p in parents:
        out.update(_diff_deleted(query, p, target_ref))
    return sorted(out)


def _merge_baseline_tree(query, parents):
    if len(parents) == 2:
        try:
            mt_out = query("merge-tree", "--write-tree", "--no-messages", parents[0], parents[1], ok_codes=(0, 1))
            baseline_tree = os.fsdecode(mt_out).split("\n", 1)[0].strip()
            if _HEX_OID_RE.match(baseline_tree):
                return baseline_tree
        except ValueError:
            pass


def _merge_baseline_deletions(query, target_ref, parents):
    baseline_tree = _merge_baseline_tree(query, parents)
    if baseline_tree:
        return _diff_deleted(query, baseline_tree, target_ref)
    return _union_parent_deletions(query, target_ref, parents)


def _merge_writes(query, parents, target, trusted_refs):
    baseline = None
    if len(parents) == 2 and any(_is_ancestor(query, parents[1], ref) for ref in trusted_refs):
        baseline = _merge_baseline_tree(query, parents)
    return _clean_git_paths(query("diff", "--no-renames", "--name-only", "--diff-filter=AMT", "-z",
                                  baseline or parents[0], target, "--"))


def _history_writes(query, base, heads, trusted_refs):
    revisions = [*heads, "--not", base, *trusted_refs]
    changes = set(_clean_git_paths(query("log", "--format=", "--root", "--no-merges", "--name-only", "--no-renames",
                                         "--diff-filter=AMT", "-z", *revisions, "--")))
    for line in os.fsdecode(query("rev-list", "--merges", "--parents", *revisions, "--")).splitlines():
        commit, *parents = line.split()
        changes.update(_merge_writes(query, parents, commit, trusted_refs))
    return changes


def _commit_changes(query, commit, parents, trusted_refs):
    if len(parents) > 1:
        files = [(path, False) for path in _merge_writes(query, parents, commit, trusted_refs)]
        files.extend((path, True) for path in _merge_baseline_deletions(query, commit, parents))
        return files
    raw = query("diff-tree", "--root", "-r", "--no-commit-id", "--name-status", "--no-renames", "-z", commit, "--")
    entries = raw.rstrip(b"\0").split(b"\0")
    return [(os.fsdecode(path), kind == b"D") for kind, path in zip(entries[::2], entries[1::2])]


def _shared_commits(query, base, head, top, changed, trusted_refs, deletions):
    owned = []
    history = query("rev-list", "--reverse", "--first-parent", "--parents", f"{base}..{head}", "--")
    for line in os.fsdecode(history).splitlines():
        commit, *parents = line.split()
        if not parents:
            continue
        files = _commit_changes(query, commit, parents, trusted_refs)
        if files and all(normalized_path(top / path) in changed for path, _ in files):
            owned.append(commit)
            deletions.update(path for path, deleted in files if deleted)
    return owned


def _job_commits(query, base, head, top, changed, actions, trusted_refs, deletions):
    """Match each non-trusted change to a distinct write or deletion observed for this job."""
    owned = []
    history = query("rev-list", "--reverse", "--topo-order", "--parents", head, "--not", base, *trusted_refs, "--")
    for line in os.fsdecode(history).splitlines():
        commit, *parents = line.split()
        files = _commit_changes(query, commit, parents, trusted_refs)
        if not files and len(parents) <= 1:
            return None
        for path, deleted in files:
            full = normalized_path(top / path)
            if full not in changed or actions[full, deleted] <= 0:
                return None
            actions[full, deleted] -= 1
        owned.append(commit)
        deletions.update(path for path, deleted in files if deleted)
    return owned


def _filter_absent_in_tree(query, tree_ref, paths):
    unique = sorted({p for p in paths if p})
    if not unique:
        return []
    present = set()
    for i in range(0, len(unique), 200):
        chunk = unique[i:i + 200]
        present.update(_clean_git_paths(query("ls-tree", "-z", "--name-only", tree_ref, "--", *chunk)))
    return [p for p in unique if p not in present]


def _collect_commit_range_deletions(query, base_sha, head_sha, trusted_refs, final_ref=None):
    target_ref = final_ref or head_sha
    range_deleted = _diff_deleted(query, base_sha, target_ref)
    if not query("rev-list", "--merges", "-n", "1", f"{base_sha}..{head_sha}").strip():
        return range_deleted

    candidates = set()
    if not trusted_refs:
        # 未显式传入可信合并引用（旧 conv 路径等）：保持 466c203 严格口径，不豁免任何合并侧删除，
        # 同时通过 merge-tree 基准树补抓合并时顺手删除主线新增文件 / merge -s ours（反例 A）。
        candidates.update(range_deleted)
        for msha in os.fsdecode(query("rev-list", "--merges", f"{base_sha}..{head_sha}")).splitlines():
            msha = msha.strip()
            if not msha:
                continue
            parents = os.fsdecode(query("rev-list", "--parents", "-n", "1", msha)).strip().split()[1:]
            if len(parents) < 2:
                continue
            candidates.update(_merge_baseline_deletions(query, msha, parents))
        return _filter_absent_in_tree(query, target_ref, candidates)

    not_refs = [base_sha, *trusted_refs]
    anc_cache = {}
    for sha in os.fsdecode(query("rev-list", "--no-merges", head_sha, "--not", *not_refs)).splitlines():
        sha = sha.strip()
        if not sha:
            continue
        dt = query("diff-tree", "--no-commit-id", "--name-only", "-r", "-z", "--diff-filter=D", "--no-renames", sha)
        candidates.update(_clean_git_paths(dt))

    for msha in os.fsdecode(query("rev-list", "--merges", head_sha, "--not", *not_refs)).splitlines():
        msha = msha.strip()
        if not msha:
            continue
        parents = os.fsdecode(query("rev-list", "--parents", "-n", "1", msha)).strip().split()[1:]
        if len(parents) < 2:
            continue
        all_parents_trusted = True
        for p in parents:
            if not (_is_ancestor(query, base_sha, p, anc_cache) or any(_is_ancestor(query, p, ref, anc_cache) for ref in not_refs)):
                all_parents_trusted = False
                break
        if all_parents_trusted:
            candidates.update(_merge_baseline_deletions(query, msha, parents))
        else:
            candidates.update(_union_parent_deletions(query, msha, parents))
            candidates.update(range_deleted)

    return _filter_absent_in_tree(query, target_ref, candidates)


def _staged_deletions(query, merging=False, base_ref=None, trusted_refs=()):
    if merging:
        staged_tree = os.fsdecode(query("write-tree")).strip()
        head_sha = os.fsdecode(query("rev-parse", "--verify", "HEAD")).strip()
        merge_head = os.fsdecode(query("rev-parse", "--verify", "MERGE_HEAD")).strip()
        merge_trusted = any(_is_ancestor(query, merge_head, ref) for ref in trusted_refs)
        candidates = set(
            _merge_baseline_deletions(query, staged_tree, [head_sha, merge_head])
            if merge_trusted
            else _union_parent_deletions(query, staged_tree, [head_sha, merge_head])
        )
        if base_ref and base_ref != head_sha:
            candidates.update(_collect_commit_range_deletions(query, base_ref, head_sha, trusted_refs, final_ref=staged_tree))
        deleted = _filter_absent_in_tree(query, staged_tree, candidates)
    elif base_ref:
        head_sha = os.fsdecode(query("rev-parse", "--verify", "HEAD")).strip()
        staged_tree = os.fsdecode(query("write-tree")).strip()
        if head_sha != base_ref and query("rev-list", "--merges", "-n", "1", f"{base_ref}..{head_sha}").strip():
            candidates = set(_collect_commit_range_deletions(query, base_ref, head_sha, trusted_refs, final_ref=staged_tree))
            candidates.update(_diff_deleted(query, head_sha, staged_tree))
            deleted = _filter_absent_in_tree(query, staged_tree, candidates)
        else:
            deleted = _diff_deleted(query, base_ref, staged_tree)
    else:
        raw_deleted = query("diff", "--cached", "--name-only", "-z", "--diff-filter=D", "--no-renames")
        deleted = _clean_git_paths(raw_deleted)
    return deleted


def worktree_status(query):
    raw = query("status", "--porcelain=v1", "--no-renames", "-z", "--untracked-files=all")
    return {os.fsdecode(entry[3:]): entry[:2] for entry in raw.split(b"\0") if entry}


def _worktree_branch_ref(query, routing):
    branch = routing.get("worktree_branch")
    current = os.fsdecode(query("symbolic-ref", "--quiet", "HEAD", ok_codes=(0, 1))).rstrip("\r\n")
    if branch is None and not routing.get("worktree_job_id"):
        return current if current.startswith("refs/heads/") else None
    return current if branch and current == f"refs/heads/{branch}" else None


def _shared_worktree(routing):
    return str(routing.get("worktree_branch", "")).startswith("conv/") and not routing.get("worktree_job_id")


def _worktree_base_matches(query, routing, base, head, initial_merge=""):
    if base == head or _shared_worktree(routing):
        return True
    if routing.get("auto_resolve") and _is_ancestor(query, base, head):
        return True
    conflict_head = routing.get("worktree_conflict_head")
    if conflict_head and initial_merge and conflict_head == head and _is_ancestor(query, base, head):
        return True
    retained_head = routing.get("worktree_retained_head")
    return bool(retained_head and retained_head == head and _is_ancestor(query, base, head))


def skipped_tracked_changes(top, cwd, paths, current, delivery):
    skipped = {}
    for path in paths:
        if current[path] not in (b" M", b" D", b" T", b"M ", b"D ", b"T "):
            continue
        if SNAPSHOT_SKIP.isdisjoint(path.split("/")[:-1]):
            continue
        relative = os.path.relpath(top / path, cwd).replace(os.sep, "/")
        if not any(pattern.search(relative) for pattern in delivery["ignore"]):
            skipped[path] = (relative, "deleted" if b"D" in current[path] else "modified")
    return skipped


def _describe_missing_baseline(worktree, context=None):
    if not worktree:
        return ""
    routing = (context or {}).get("routing") or {}

    def inspect(query):
        head = os.fsdecode(query("rev-parse", "--verify", "HEAD")).strip()
        expected_branch = routing.get("worktree_branch")
        if not _worktree_branch_ref(query, routing):
            current = os.fsdecode(query("symbolic-ref", "--quiet", "HEAD", ok_codes=(0, 1))).rstrip("\r\n")
            if expected_branch:
                return f"（当前分支 {current or 'detached'}，登记分支 refs/heads/{expected_branch}）"
            return "（当前处于 detached HEAD）"
        base = routing.get("worktree_base")
        if base and expected_branch:
            merge = os.fsdecode(query("rev-parse", "--verify", "--quiet", "MERGE_HEAD", ok_codes=(0, 1))).strip()
            if not _worktree_base_matches(query, routing, base, head, merge):
                return f"（当前 HEAD {head[:8]} != 登记基线 {str(base)[:8]}）"
        return ""

    return git_on_tree(local_path(worktree), time.monotonic() + 10, inspect,
                       restricted=bool(routing.get("planner_parent_job_id"))) or ""


def worktree_commit_baseline(worktree, context=None):
    if not worktree:
        return None
    routing = (context or {}).get("routing") or {}

    def capture(query):
        head = os.fsdecode(query("rev-parse", "--verify", "HEAD")).strip()
        if not _worktree_branch_ref(query, routing):
            return None
        merge = os.fsdecode(query("rev-parse", "--verify", "--quiet", "MERGE_HEAD", ok_codes=(0, 1))).strip()
        base = routing.get("worktree_base")
        if base and routing.get("worktree_branch") and not _worktree_base_matches(query, routing, base, head, merge):
            return None
        return head, worktree_status(query), merge, _resolve_trusted_merge_refs(query, context)
    return git_on_tree(local_path(worktree), time.monotonic() + 30, capture,
                       restricted=bool(routing.get("planner_parent_job_id")))


def commit_worktree(context, run_dir, result, args=None, *, baseline=None, delivery=None):
    """Commit a completed write job's changes in its conversation worktree so the merge back sees them (2026-11-25).
    A merge in progress (conflict resolution) is committed only once its conflicted files carry no conflict markers."""
    routing = (context or {}).get("routing") or {}
    worktree = routing.get("worktree_path")
    if not isinstance(worktree, str) or not worktree.strip():
        return
    raw_base = routing.get("worktree_base") or (context or {}).get("worktree_base")
    worktree_base = raw_base.strip() if isinstance(raw_base, str) and raw_base.strip() else None
    title = " ".join(str((context or {}).get("task") or "").split())[:72]

    def review(reason, message, *, attempted=False):
        outcome = "" if attempted else "，未自动提交"
        return {"worktree_commit_error": f"{reason}: {message}{outcome}，需人工复核",
                "needs_manual_review": True, "manual_review_reason": reason}

    def delivery_gap(message):
        return {**review("delivery_gap", message), "status": "failed", "retryable": False,
                "error_kind": "delivery_gap", "error": message}

    def refuse_changes(paths):
        listed = sorted(paths)
        return {**review("unexpected_changes", f"超出交付范围共 {len(listed)} 项：" + ", ".join(listed[:10])),
                "unexpected_changes": listed[:50], "unexpected_changes_total": len(listed)}

    def commit(query):
        target = _worktree_branch_ref(query, routing)
        if not target:
            return review("worktree_branch_changed", "工作树已不在登记分支")
        top = Path(local_path(os.fsdecode(query("rev-parse", "--show-toplevel")).strip()))
        cwd = local_path(result.get("cwd") or getattr(args, "cwd", None) or str(top))
        scope = result.get("scope_paths") or result.get("scope") or getattr(args, "scope", None) or [cwd]
        roots = [scope_path(cwd, path, resolve=os.path.abspath) for path in scope]
        shared = _shared_worktree(routing)

        def outside(names):
            return outside_paths(roots, ((normalized_path(top / name), name) for name in names))

        def check_deletions(deleted, additions=()):
            if not deleted:
                return
            unexpected = _filter_unexpected_deletions(deleted, top, context, run_dir, result, args=args)
            if unexpected:
                listed = ", ".join(unexpected[:20]) + (f" 等 {len(unexpected)} 个" if len(unexpected) > 20 else "")
                return {**review("unexpected_deletions", f"包含超出范围的被跟踪文件删除：{listed}"),
                        "unexpected_deletions": unexpected}
            reported = delivery["reported_files"] if delivery is not None else _reported_files(result.get("structured"))
            exact = set(_deletion_declarations(cwd, reported))
            folded = {normalized_path(path) for path in exact}
            # Git can record both D a.txt and A A.txt even on a case-insensitive volume.
            names = current.keys() | committed | set(deleted) | set(additions)
            counts = Counter(normalized_path(top / path) for path in names)
            missing = []
            for path in sorted(set(deleted)):
                key = normalized_path(top / path)
                if key not in folded or (counts[key] > 1 and str(top / path) not in exact):
                    missing.append(path)
            if missing:
                return delivery_gap(f"执行报告未声明 {len(missing)} 项删除：" + ", ".join(missing))

        def stage(paths):
            data = b"".join(os.fsencode(name) + b"\0" for name in sorted(paths) if current[name] != b"D ")
            if data:
                query("--literal-pathspecs", "add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul", input_bytes=data)

        merge_head = os.fsdecode(query("rev-parse", "--quiet", "--verify", "MERGE_HEAD", ok_codes=(0, 1))).strip()
        merging = bool(merge_head)
        if merging:
            unmerged = [os.fsdecode(n) for n in query("diff", "--name-only", "-z", "--diff-filter=U").split(b"\0") if n]
            marked = [n for n in unmerged if (top / n).is_file() and CONFLICT_MARKER.search((top / n).read_bytes())]
            if marked:
                return {"worktree_commit_error": "conflict markers remain in " + ", ".join(marked[:10])}
            checks = query("diff", "--cached", "--check", "--no-color", ok_codes=(0, 2))
            marked = [os.fsdecode(line.rsplit(b":", 2)[0]) for line in checks.splitlines()
                      if line.endswith(b": leftover conflict marker")]
            if marked:
                return {"worktree_commit_error": "conflict markers remain in " + ", ".join(dict.fromkeys(marked))[:500]}
        if baseline is None:
            return review("missing_baseline", "缺少开工时的 Git 状态")
        initial_head, initial, *merge_info = baseline
        initial_merge, trusted_refs = merge_info or ("", _resolve_trusted_merge_refs(query, context))
        head_sha = os.fsdecode(query("rev-parse", "--verify", "HEAD")).strip()
        result["worktree_head"] = head_sha
        if routing.get("planner_parent_job_id") and (merging or head_sha != initial_head):
            return review("preexisting_commits", "补交前工作树基线已变化")
        base_sha = os.fsdecode(query("rev-parse", "--verify", worktree_base)).strip() if worktree_base else initial_head
        if initial_head != head_sha and not _is_ancestor(query, initial_head, head_sha):
            return review("history_rewritten", "开工时的 HEAD 不在当前分支历史中")
        if not _worktree_base_matches(query, routing, base_sha, initial_head, initial_merge):
            return review("preexisting_commits", "开工时 HEAD 已偏离任务基线，不能归属给本单")
        if not initial_merge and any(code[:1] not in (b" ", b"?") for code in initial.values()):
            return review("preexisting_index", "开工前已有暂存内容，保留原索引")
        current = worktree_status(query)
        changed = delivery["changed"] if delivery is not None else {
            reported_path(cwd, item["path"]) for item in result.get("files_changed", [])}
        peer = delivery["peer"] if delivery is not None else {
            reported_path(cwd, item["path"]) for item in result.get("files_changed_elsewhere", []) if item.get("confirmed") is True}
        before = (delivery or {}).get("before") or {}
        preserved = {path for path, code in current.items() if code == b"??" and normalized_path(top / path) not in changed
                     and (initial.get(path) == b"??" or os.path.relpath(top / path, cwd).replace(os.sep, "/") in before)}
        if preserved:
            result["worktree_preserved_untracked"] = sorted(preserved)
        committed = set()
        owned = []
        claimed_deletions = set()
        retained_reused = bool(
            (initial_merge and routing.get("worktree_conflict_head") == initial_head)
            or (routing.get("worktree_retained_head") == initial_head)
        )
        diff_base = initial_head if retained_reused else base_sha
        history_heads = [head_sha] if head_sha != diff_base else []
        if merging and not any(_is_ancestor(query, merge_head, ref) for ref in trusted_refs):
            history_heads.append(merge_head)
        if history_heads:
            committed = _history_writes(query, diff_base, history_heads, trusted_refs)
        if shared:
            committed = {path for path in committed if normalized_path(top / path) in changed}
            if initial_head != head_sha:
                owned = _shared_commits(query, initial_head, head_sha, top, changed, trusted_refs, claimed_deletions)
        unchanged = [path for path in committed if normalized_path(top / path) not in changed
                     and os.path.relpath(top / path, cwd).replace(os.sep, "/") in before]
        if unchanged and _filter_absent_in_tree(query, initial_head, unchanged):
            return review("preexisting_changes", "自行提交包含开工前已有且本轮未修改的文件")
        if not initial_merge and any(
                (code != b"??" and (path in committed or normalized_path(top / path) in changed or current.get(path) != code))
                or (code == b"??" and path in committed and normalized_path(top / path) not in changed)
                for path, code in initial.items()):
            return review("preexisting_changes", "本单改动与开工前未提交的内容无法区分")
        pending = {path for path in current.keys() - preserved if normalized_path(top / path) not in peer
                   and (path not in initial or normalized_path(top / path) in changed or current[path] != initial[path])}
        candidates = {path for path in pending if normalized_path(top / path) in changed}
        committed_deletions = []
        if merging:
            unstaged = {path for path in pending if current[path][1:] in (b"M", b"D")}
            deleted = [path for path in unstaged if current[path][1:] == b"D"]
            candidates = set(unmerged) | (unstaged & candidates)
            pending = set(unmerged) | unstaged | {path for path in pending if current[path] == b"??"}
        else:
            deleted = sorted(path for path in pending if b"D" in current[path])
            if initial_head != head_sha:
                committed_deletions = _collect_commit_range_deletions(query, initial_head, head_sha, trusted_refs)
                if shared:
                    committed_deletions = [path for path in committed_deletions if normalized_path(top / path) in changed]
                deleted += committed_deletions
        violations = outside(pending | committed)
        unknown = []
        if delivery is not None and not violations:
            skipped = skipped_tracked_changes(top, cwd, pending - candidates, current, delivery)
            if skipped:
                eligible = (change for path, change in skipped.items()
                            if normalized_path(top / path) not in delivery["through_links"]
                            and not first_link((top / path).parent))
                matched = delivery_changes(cwd, eligible, delivery)
                unknown = sorted(path for path in skipped if normalized_path(top / path) not in matched)
            if skipped and not unknown:
                changed.update(matched)
                candidates.update(skipped)
                result["files_changed"].extend({"path": path, "change": kind} for path, kind in skipped.values())
                result["files_changed"] = sorted(result["files_changed"], key=lambda item: item["path"])[:300]
                result["files_changed_total"] += len(skipped)
                result["files_changed_source"] += "+git_status"
        if not shared and initial_head != head_sha:
            actions = delivery["actions"].copy() if delivery is not None else Counter(
                (reported_path(cwd, item["path"]), item["change"] in ("delete", "deleted"))
                for item in result.get("files_changed", [])
                if result.get("files_changed_source") in ("codex_events", "gemini_events"))
            for path in candidates:
                actions[normalized_path(top / path), b"D" in current[path]] -= 1
            owned = _job_commits(query, initial_head, head_sha, top, changed, actions, trusted_refs, claimed_deletions)
        # A later recreation hides earlier deletions from the base-to-HEAD diff.
        if failure := check_deletions(sorted(set(deleted) | claimed_deletions)):
            return failure
        if violations:
            return refuse_changes(violations)
        if unknown:
            return review("unattributed_changes", "快照跳过的已跟踪改动无法归属本单：" + ", ".join(unknown[:10]))
        if delivery is not None:
            if required := delivery.get("required_changes"):
                manifest = {normalized_path(top / path) for path in result["worktree_delivery_paths"]}
                clean_commits = (committed | claimed_deletions) - current.keys()
                staged_or_committed = {normalized_path(top / path) for path in candidates | clean_commits}
                dirty = {normalized_path(top / path) for path in current}
                missing = []
                clean = []
                tree_root = normalized_path(top)
                for full, (path, kind) in required.items():
                    if not Path(full).is_relative_to(tree_root):
                        continue
                    if kind == "added":
                        if full not in manifest:
                            missing.append(path)
                    elif full not in staged_or_committed:
                        if full in dirty:
                            missing.append(path)
                        else:
                            clean.append(os.path.relpath(os.path.join(cwd, path), top).replace(os.sep, "/"))
                missing.extend(_filter_absent_in_tree(query, head_sha, clean))
                if missing:
                    return delivery_gap(f"交付缺口：{len(missing)} 个必写文件有变动但未纳入交付：" + ", ".join(missing[:10]))
        if owned is None:
            return review("unattributed_history", "开工后新增的提交缺少本单对应的写入或删除证据")
        if merging:
            if candidates:
                stage(candidates)
            staged_tree = os.fsdecode(query("write-tree")).strip()
            additions = _merge_writes(query, [head_sha, merge_head], staged_tree, trusted_refs)
            violations = outside(additions)
            if violations:
                return refuse_changes(violations)
            if any(path not in unmerged and normalized_path(top / path) not in changed for path in additions):
                return review("ambiguous_index", "合并时存在无法归属本单的暂存内容")
        else:
            if any(code[:1] not in (b" ", b"?") and (path not in candidates or code[1:] != b" ")
                   for path, code in current.items()):
                return review("ambiguous_index", "暂存内容无法完整归属本单")
            if not candidates:
                if shared:
                    return {"worktree_commit": owned[-1], "worktree_commits": owned} if owned else {}
                if initial_head == head_sha or not (committed or committed_deletions or (routing.get("auto_resolve") and not shared)):
                    return {}
                return {"worktree_commit": head_sha, **({"worktree_commits": owned} if len(owned) > 1 else {})}
            stage(candidates)
            staged_tree = os.fsdecode(query("write-tree")).strip()
            staged = set(_clean_git_paths(query("diff", "--no-renames", "--name-only", "-z", head_sha, staged_tree, "--")))
            if staged != candidates:
                return review("index_changed", "提交前暂存清单或 HEAD 与本单预期不一致")
            if routing.get("planner_parent_job_id"):
                if staged != set(delivery["planner_files"]):
                    return delivery_gap("提交内容未覆盖全部核准文件")
                for name, (mode, text) in delivery["planner_files"].items():
                    entry = query("--literal-pathspecs", "ls-tree", "-z", staged_tree, "--", name)
                    if not entry.startswith(mode + b" blob ") or query("cat-file", "blob", f"{staged_tree}:{name}") != text:
                        return delivery_gap(f"暂存文件内容或模式已变化：{name}")
        staged_deletions = _staged_deletions(query, merging=merging, base_ref=head_sha if shared else diff_base,
                                             trusted_refs=trusted_refs)
        if failure := check_deletions(staged_deletions, additions if merging else staged):
            return failure
        try:
            named = bool(query("config", "user.email").strip())
        except ValueError:
            named = False
        identity = () if named else ("-c", "user.name=codex-conductor", "-c", "user.email=codex-conductor@localhost")
        msg = f"{run_dir.name}: {title}" if title else (f"{run_dir.name}: merge conflict resolved" if merging else run_dir.name)
        parents = [head_sha, merge_head] if merging else [head_sha]
        parent_args = [arg for parent in parents for arg in ("-p", parent)]
        committed_head = os.fsdecode(query(*identity, "commit-tree", staged_tree, *parent_args, "-m", msg)).strip()

        def same_merge():
            return os.fsdecode(query("rev-parse", "--quiet", "--verify", "MERGE_HEAD", ok_codes=(0, 1))).strip() == merge_head

        def prepared():
            return (_worktree_branch_ref(query, routing) == target and same_merge()
                    and os.fsdecode(query("write-tree")).strip() == staged_tree
                    and (not routing.get("planner_parent_job_id") or
                         confirm_planner_commit(delivery["planner_request"])))

        try:
            request = os.fsencode(f"start\nupdate {target} {committed_head} {head_sha}\nprepare\n")
            query(*identity, "update-ref", "--stdin", "--no-deref", "-m", f"commit: {msg}", input_bytes=request, prepared=prepared)
        except (OSError, ValueError, subprocess.TimeoutExpired):
            return review("ref_update_failed", "无法确认登记分支、原提交和暂存树符合更新条件", attempted=True)
        try:
            tip = os.fsdecode(query("rev-parse", "--verify", target)).strip()
            result["worktree_head"] = tip
            if _worktree_branch_ref(query, routing) != target or (tip != committed_head and (
                    not shared or merging or not _is_ancestor(query, committed_head, tip))):
                return review("commit_mismatch", "更新后无法确认登记分支仍在本单提交上", attempted=True)
            if merging:
                if not same_merge():
                    return review("merge_changed", "更新后合并状态已变化，保留现场", attempted=True)
                query("merge", "--quit")
        except (OSError, ValueError, subprocess.TimeoutExpired):
            return review("commit_mismatch", "引用已更新，未能完成提交核对或合并状态清理", attempted=True)
        return {"worktree_commit": committed_head, "worktree_head": tip,
                **({"worktree_commits": [*owned, committed_head]} if shared or owned else {})}

    try:
        result.update(git_on_tree(local_path(worktree), time.monotonic() + 120, commit, raise_errors=True,
                                  restricted=bool(routing.get("planner_parent_job_id"))) or {})
    except (OSError, ValueError, subprocess.TimeoutExpired) as error:
        result["worktree_commit_error"] = str(error)[:300]


def linked_worktree_git_env(cwd):
    """GIT_DIR/GIT_WORK_TREE for WSL git inside a worktree that Windows git created: its .git file points at a Windows
    path (gitdir: C:/...), which Linux git cannot follow, so Codex verifying there saw no repository (2026-11-25)."""
    if IS_WIN or not cwd:
        return {}
    start = Path(cwd)
    for top in (start, *start.parents):
        marker = top / ".git"
        if marker.is_dir():
            return {}
        if marker.is_file():
            try:
                text = marker.read_text("utf-8", "replace").strip()
            except OSError:
                return {}
            match = re.fullmatch(r"gitdir:\s*([A-Za-z]):[\\/](.*)", text)
            if not match:
                return {}
            git_dir = f"/mnt/{match[1].lower()}/" + match[2].replace("\\", "/")
            env = {"GIT_DIR": git_dir, "GIT_WORK_TREE": str(top)}
            # The plugin's links to shared material are junctions: Linux git sees symlinks, which a directory pattern
            # such as vm/ does not ignore, so add -A committed them and the merge then stopped (2026-11-26). The plugin
            # lists the links in the worktree's own exclude file; git in WSL reads it, Windows git needs nothing.
            links = git_dir + "/conversation-links.exclude"
            if os.path.isfile(links):
                env.update(GIT_CONFIG_COUNT="1", GIT_CONFIG_KEY_0="core.excludesFile", GIT_CONFIG_VALUE_0=links)
            return env
    return {}


def observations_changed(before, after):
    return any(key in before and before[key] != value for key, value in after.items())


def verification_observations_changed(before, after):
    for name in before.keys() & after.keys():
        previous_stat, previous_hash = before[name]
        current_stat, current_hash = after[name]
        if previous_stat != current_stat or (
                previous_hash is not None and current_hash is not None and previous_hash != current_hash):
            return True
    return False


def verification_changed_names(before, after):
    """Dirty-file names (relative to the repository root) that changed, appeared or disappeared during a verification."""
    names = before.keys() ^ after.keys()
    names |= {name for name in before.keys() & after.keys()
              if verification_observations_changed({name: before[name]}, {name: after[name]})}
    return sorted(os.fsdecode(name) for name in names)


def verification_only_appended(cwd, before, after):
    """Exempt growth only when all previous bytes are verified unchanged."""
    changed = [name for name in before if verification_observations_changed({name: before[name]}, {name: after[name]})]
    try:
        top = Path(local_path(os.fsdecode(git(cwd, "rev-parse", "--show-toplevel", deadline=time.monotonic() + 10)).rstrip("\r\n")))
    except (OSError, ValueError, subprocess.TimeoutExpired):
        return None

    def appended(name):
        (old_size, _, old_kind), old_hash = before[name]
        (new_size, _, new_kind), _ = after[name]
        if old_kind != new_kind or not stat.S_ISREG(new_kind) or new_size <= old_size:
            return False
        if old_hash is None:
            return False
        try:
            with open(top / os.fsdecode(name), "rb") as file:
                return hashlib.sha256(file.read(old_size)).hexdigest() == old_hash
        except OSError:
            return False

    if not all(appended(name) for name in changed):
        return None
    return "hash"


def stat_fingerprint(info):
    return info.st_size, info.st_mtime_ns, stat.S_IFMT(info.st_mode)


def dirty_file_stats(directory, names, deadline):
    def scan(batch):
        fingerprints, unchecked = {}, set()
        for name in batch:
            if time.monotonic() >= deadline:
                raise subprocess.TimeoutExpired("dirty file checks", 0)
            path = directory / os.fsdecode(name)
            try:
                info = path.lstat()
                if stat.S_ISREG(info.st_mode):
                    fingerprints[name] = (stat_fingerprint(info), None)
                    continue
                if stat.S_ISLNK(info.st_mode):
                    content_hash = hashlib.sha256(os.fsencode(os.readlink(path))).hexdigest()
                    fingerprints[name] = (stat_fingerprint(info), content_hash)
                    continue
            except (OSError, ValueError):
                pass
            unchecked.add(name)
        return fingerprints, unchecked

    fingerprints, unchecked = {}, set()
    batches = (names[offset::VERIFY_STAT_WORKERS] for offset in range(VERIFY_STAT_WORKERS))
    with ThreadPoolExecutor(max_workers=VERIFY_STAT_WORKERS) as workers:
        for batch, skipped in workers.map(scan, batches):
            fingerprints.update(batch)
            unchecked.update(skipped)
    return fingerprints, unchecked


def dirty_file_hashes(directory, status, deadline, *, stat_fallback=False):
    names = [entry[3:] for entry in status.split(b"\0") if entry and entry[1:2] != b"D"]
    return verification_file_hashes(directory, names, deadline, stat_fallback=stat_fallback)


def verification_file_hashes(directory, names, deadline, *, stat_fallback=False):
    if stat_fallback and len(names) > VERIFY_CONTENT_FILES:
        return dirty_file_stats(directory, names, deadline)

    hashes, unchecked = {}, set()
    remaining = VERIFY_TOTAL_LIMIT
    flags = os.O_RDONLY | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_BINARY", 0)
    for name in names:
        if time.monotonic() >= deadline:
            raise subprocess.TimeoutExpired("dirty file checks", 0)
        path = directory / os.fsdecode(name)
        limit = min(remaining, VERIFY_FILE_LIMIT)
        try:
            info = path.lstat()
            metadata = stat_fingerprint(info) if stat_fallback else None
            if stat.S_ISLNK(info.st_mode):
                content = os.fsencode(os.readlink(path))
            elif stat.S_ISREG(info.st_mode):
                if stat_fallback:
                    hashes[name] = (metadata, None)
                if info.st_size <= limit:
                    with os.fdopen(os.open(path, flags), "rb") as file:
                        opened = os.fstat(file.fileno())
                        content = file.read(limit + 1) if stat.S_ISREG(opened.st_mode) and opened.st_size <= limit else None
                elif stat_fallback:
                    continue
                else:
                    content = None
            else:
                content = None
        except (OSError, ValueError):
            content = None
        if content is None or len(content) > limit:
            unchecked.add(name)
        else:
            remaining -= len(content)
            content_hash = hashlib.sha256(content).hexdigest()
            hashes[name] = (metadata, content_hash) if stat_fallback else content_hash
    return hashes, unchecked


def sqlite_wal_index(directory, entry):
    if not entry.endswith(b"-shm"):
        return False
    database = directory / os.fsdecode(entry[3:-4])
    try:
        if not stat.S_ISREG(database.lstat().st_mode):
            return False
        with database.open("rb") as stream:
            return stream.read(18) == b"SQLite format 3\0\x02\x02"
    except OSError:
        return False


def verification_git_digest(cwd, paths, *, budget=30, strict=False, whole=True, attribution=None):
    deadline = time.monotonic() + budget

    def digest(query):
        head = query("rev-parse", "--verify", "HEAD")
        top = os.fsdecode(query("rev-parse", "--show-toplevel").rstrip(b"\r\n"))
        directory = Path(local_path(top))
        root = Path(normalized_path(str(directory)))
        relative = sorted({Path(*Path(path).parts[len(root.parts):]).as_posix()
                           for path in paths if Path(normalized_path(path)).is_relative_to(root)})
        if not relative:
            if strict:
                raise ValueError("Verification directory is outside the Git root")
            return None, None, set()
        tree = query("--literal-pathspecs", "ls-tree", "-rz", "HEAD", "--", *relative, at=top)
        index = query("--literal-pathspecs", "diff", "--cached", "--raw", "-z", "--no-abbrev", "--no-renames",
                      "HEAD", "--", *relative, at=top)
        scoped = query("--literal-pathspecs", *GIT_DIRTY_STATUS, "--", *relative, at=top)
        # SQLite's -shm is the shared-memory index every reader of a WAL database rewrites; it holds no data. A verifier
        # that only queried a product database failed on it (d8778b, 2026-11-25).
        scoped = b"\0".join(entry for entry in scoped.split(b"\0") if not sqlite_wal_index(directory, entry))
        if strict and query("--literal-pathspecs", "ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--", *relative, at=top):
            return None, None, set()
        hashes, unchecked = dirty_file_hashes(directory, scoped, deadline, stat_fallback=not strict)
        digest = hashlib.sha256(tree + b"\0" + index + b"\0")
        if attribution is not None:
            attribution.append((directory, digest.digest(), scoped))
        digest.update(scoped)
        checksum = digest.digest()
        # Whole-repository status only feeds the outside-the-scope warning, so it runs last and may give up: on a /mnt
        # repository with many untracked files it took 39 s alone and timed the scoped check out with it (2026-11-23).
        status = None
        if not strict and whole:
            with suppress(subprocess.TimeoutExpired):
                status = hashlib.sha256(head + b"\0" + query(*GIT_DIRTY_STATUS, until=deadline - 2)).digest()
        return status, (checksum, hashes), unchecked

    return git_on_tree(cwd, deadline, digest, raise_errors=True)


def verification_filesystem_digest(cwd, paths, *, budget=30):
    """Only declared paths are observable outside Git. Missing or unreadable roots never count as clean."""
    deadline = time.monotonic() + budget
    root = Path(cwd)
    pending = list(map(Path, paths))
    observations, files, unchecked = {}, [], set()
    while pending:
        if time.monotonic() >= deadline:
            raise subprocess.TimeoutExpired("verification scope", budget)
        path = pending.pop()
        name = os.fsencode((path.relative_to(root) if path.is_relative_to(root) else path).as_posix())
        if name in observations:
            continue
        try:
            if first_link(path):
                unchecked.add(name)
                continue
            info = path.lstat()
            if stat.S_ISDIR(info.st_mode):
                observations[name] = ((0, 0, stat.S_IFDIR), None)
                with os.scandir(path) as entries:
                    for entry in entries:
                        if len(pending) + len(files) >= VERIFY_CONTENT_FILES:
                            unchecked.add(name)
                            break
                        pending.append(Path(entry.path))
            elif stat.S_ISREG(info.st_mode):
                observations[name] = (stat_fingerprint(info), None)
                if len(files) < VERIFY_CONTENT_FILES:
                    files.append(name)
                else:
                    unchecked.add(name)
            else:
                unchecked.add(name)
        except OSError:
            unchecked.add(name)
    hashes, skipped = verification_file_hashes(root, sorted(files), deadline)
    for name, digest in hashes.items():
        observations[name] = (observations[name][0], digest)
    if time.monotonic() >= deadline:
        raise subprocess.TimeoutExpired("verification scope", budget)
    return None, (observations.keys(), observations), unchecked | skipped


def _remap_snapshot_path(path, source_base, target_base):
    if not isinstance(path, str) or not path.strip():
        return path
    resolved = scope_path(source_base, path)
    src_key = Path(tree_key(source_base))
    p_key = Path(tree_key(resolved))
    if p_key.is_relative_to(src_key):
        rel = p_key.relative_to(src_key)
        return scope_path(target_base, "." if rel == Path(".") else os.path.join(*rel.parts))
    return scope_path(target_base, path)


def verification_paths(context, cwd, *, filesystem=False):
    source = job_status(context["verification_of"])
    if not source.get("cwd"):
        return []
    same_tree = tree_key(source["cwd"]) == tree_key(cwd)
    verify_routing = (context.get("routing") or {}) if isinstance(context, dict) else {}
    snapshot_commit = verify_routing.get("worktree_verify_commit")
    is_snapshot = bool(snapshot_commit and source.get("worktree_commit") == snapshot_commit)
    if not same_tree and not is_snapshot:
        return []
    files = [entry.get("path") if isinstance(entry, dict) else entry
             for entry in (source.get("files_changed") or []) + (source.get("write_paths") or [])]
    if filesystem:
        if not same_tree:
            return []
        # Keep lexical paths so a declared link is checked before its target can be followed.
        raw = [*(source.get("scope") or source.get("scope_paths") or []), *files, source.get("output"),
               *_reported_files(source.get("structured")),
               *((source.get("task_options") or {}).get("writable_roots") or [])]
        return [scope_path(cwd, path, resolve=os.path.abspath) for path in raw if isinstance(path, str) and path.strip()]
    raw = [*(source.get("scope_paths") or source.get("scope") or []), *files]
    if same_tree:
        return [scope_path(cwd, path) for path in raw if isinstance(path, str) and path.strip()]
    source_base = local_path(source["cwd"])
    return [_remap_snapshot_path(path, source_base, cwd) for path in raw if isinstance(path, str) and path.strip()]


def verification_snapshot_routing(source):
    routing = (source.get("context") or {}).get("routing") or {}
    job_id = routing.get("worktree_job_id") if isinstance(routing, dict) else None
    return routing if isinstance(job_id, str) and job_id.strip() else None


def verification_version_info(source, *, verification_cwd=None):
    cwd = source.get("cwd")
    if not cwd:
        return None, "missing_cwd"
    cwd = local_path(cwd)
    report = source.get("structured") or {}
    files = [entry.get("path") if isinstance(entry, dict) else entry for entry in
             [*(source.get("files_changed") or []), *(source.get("write_paths") or []), *report.get("files_changed", [])]]
    paths = [*(source.get("scope_paths") or source.get("scope") or []), *files, source.get("output")]
    root = Path(tree_key(cwd))
    if any(not Path(tree_key(scope_path(cwd, file))).is_relative_to(root) for file in paths if isinstance(file, str) and file):
        return None, "outside_cwd"
    commit = source.get("worktree_commit")
    routing = verification_snapshot_routing(source)
    if routing:
        if not isinstance(commit, str) or not re.fullmatch(r"[0-9a-fA-F]{40}(?:[0-9a-fA-F]{24})?", commit.strip()):
            return None, "missing_commit"
        deadline = time.monotonic() + 3
        if verification_cwd is not None:
            def check_slot(query):
                if os.fsdecode(query("rev-parse", "--verify", "HEAD")).strip() != commit.strip():
                    return "head_mismatch"
                if query(*GIT_DIRTY_STATUS, "--ignored", "--ignore-submodules=none"):
                    return "dirty_worktree"

            try:
                reason = git_on_tree(verification_cwd, deadline, check_slot, raise_errors=True)
            except subprocess.TimeoutExpired:
                return None, "timeout"
            except (OSError, ValueError, RuntimeError):
                return None, "git_error"
            if reason:
                return None, reason
        for repo_dir in dict.fromkeys((routing.get("worktree_repo"), routing.get("worktree_path"), cwd)):
            if not repo_dir:
                continue
            try:
                tree_sha = git_on_tree(
                    local_path(repo_dir), deadline,
                    lambda query: os.fsdecode(query("rev-parse", "--verify", f"{commit.strip()}^{{tree}}")).strip(),
                    raise_errors=True,
                )
            except subprocess.TimeoutExpired:
                return None, "timeout"
            except (OSError, ValueError, RuntimeError):
                continue
            if tree_sha:
                return hashlib.sha256(f"commit-tree:{tree_sha}".encode("utf-8")).hexdigest(), None
        return None, "commit_unavailable"
    try:
        _, digest, unchecked = verification_git_digest(cwd, [cwd], budget=3, strict=True)
    except subprocess.TimeoutExpired:
        return None, "timeout"
    except (OSError, ValueError, RuntimeError):
        return None, "git_error"
    if digest is None:
        return None, "ignored_files"
    if unchecked:
        return None, "unchecked_files"
    tree, changes = digest
    return hashlib.sha256(repr((tree, sorted(changes.items()))).encode("utf-8")).hexdigest(), None


def verification_version(source):
    return verification_version_info(source)[0]


def concurrent_writer_in_scope(attribution, changed, run_dir, started):
    if not attribution or len(attribution) != 2 or attribution[0][:2] != attribution[1][:2]:
        return False
    root = attribution[0][0]
    before, after = (set(status.split(b"\0")) for _, _, status in attribution)
    names = set(changed) | {os.fsdecode(entry[3:]) for entry in before ^ after if entry}
    try:
        foreign = concurrent_writer_roots(run_dir, (), started, within=root)
        return bool(names) and all(concurrent_owner(normalized_path(root / name), foreign) for name in names)
    except OSError:
        return False


def diff_fields(job_dir):
    """The saved diff_* fields of a writer and when it was rolled back."""
    info = {}
    for name in ("diff.json", "rollback.json"):
        try:
            info.update(json.loads((job_dir / name).read_text("utf-8")))
        except (OSError, ValueError, TypeError):
            pass
    return info


def diff_save(job_dir, info):
    tmp = job_dir / "diff.json.tmp"
    tmp.write_text(json.dumps(info), "utf-8")
    os.replace(tmp, job_dir / "diff.json")
    # The patch is self-contained, so the task's own index and objects are only needed until it exists.
    for name in ("diff.index", "diff.index.lock", "diff-base.json"):
        (job_dir / name).unlink(missing_ok=True)
    remove_tree(job_dir / "diff-objects")
    return info


def diff_skipped(job_dir, reason, info=None):
    return diff_save(job_dir, {**(info or {}), "diff_status": "skipped",
                               "diff_reason": (reason.strip().splitlines() or ["git failed"])[0][:300]})


def diff_tree(job_dir, base, budget):
    """Write the tree of the starting index plus everything under cwd that .gitignore lets through. The index and
    the new objects live under the runner home, so the repository's own index, HEAD and object store stay as they are."""
    deadline = time.monotonic() + budget
    env = {"GIT_INDEX_FILE": str(job_dir / "diff.index"), "GIT_OBJECT_DIRECTORY": base["object_dir"],
           "GIT_ALTERNATE_OBJECT_DIRECTORIES": base["objects"]}
    (job_dir / "diff.index.lock").unlink(missing_ok=True)  # left by a git that was stopped at its deadline
    paths = base.get("paths") or ["."]
    # A scope path that is not there has nothing to add, and `git add` fails on it; when the index tracks it, the
    # tree must still say the file is gone.
    missing = [p for p in paths if not os.path.lexists(os.path.join(base["cwd"], p))]
    if missing:
        git(base["cwd"], "--literal-pathspecs", "rm", "-r", "-q", "--cached", "--ignore-unmatch", "--", *missing,
            deadline=deadline, env=env)
    present = [p for p in paths if p not in missing]
    if present and base.get("paths"):
        # `git add` fails on a named path that .gitignore excludes; such a scope path has nothing to show.
        try:
            # shortcut: a name with a quote, backslash or control character comes back quoted and is not recognised
            # (the diff then fails as before); `-z` needs --stdin, switch to that if such names turn up.
            ignored = git(base["cwd"], "-c", "core.quotePath=false", "check-ignore", "--",
                          *present, deadline=deadline, env=env).decode("utf-8").splitlines()
        except ValueError as e:
            if str(e) != "git exited 1":  # exit 1 with nothing on stderr: none of them is ignored
                raise
            ignored = []
        present = [p for p in present if p not in ignored]
    if present:
        git(base["cwd"], "--literal-pathspecs", "add", "-A", "--", *present, deadline=deadline, env=env)
    return git(base["cwd"], "write-tree", deadline=deadline, env=env).decode("ascii").strip(), env


def diff_slow_paths(base):
    """What a diff that ran out of time is remembered by: the scope paths it was limited to, or the whole tree."""
    return [os.path.join(base["cwd"], p) for p in base.get("paths") or ["."]]


def diff_begin(job_dir, cwd, enabled=True, scope=None, verification_base=None):
    """Record the tree a writer starts from. Nothing here may fail the task: every problem becomes diff.json."""
    if not enabled:
        return diff_skipped(job_dir, "disabled by --no-diff")
    known = too_big_trees().keys()
    only = None
    if {tree_key(cwd), DIFF_TOO_BIG + tree_key(cwd)} & known:
        # 310 of 310 writers in two big work trees left no patch. A task with a scope still gets one for the paths it
        # may change: git then looks at those instead of the whole tree.
        here = os.path.realpath(cwd)
        inside = [p for p in scope or [] if p != here and Path(p).is_relative_to(here) and DIFF_TOO_BIG + tree_key(p) not in known]
        if not inside or len(inside) < len(scope):
            return diff_skipped(job_dir, "the tree is recorded as too big")
        only = [os.path.relpath(p, here).replace(os.sep, "/") for p in inside]
    try:
        try:
            paths = git(cwd, "rev-parse", "--show-toplevel", "--git-path", "objects", "--git-path", "index",
                        deadline=time.monotonic() + DIFF_BUDGET).decode("utf-8").splitlines()
        except ValueError as e:
            if "not a git repository" not in str(e):
                raise
            return diff_save(job_dir, {"diff_status": "not_git"})
        repo, objects, index = (os.path.normpath(os.path.join(cwd, p)) for p in paths)
        base = {"cwd": cwd, "repo": repo, "objects": objects, **({"paths": only} if only else {})}
        deadline = time.monotonic() + DIFF_BUDGET
        cache = diff_index_cache(cwd)

        def user_index():
            (job_dir / "diff.index").unlink(missing_ok=True)
            with suppress(FileNotFoundError):  # a repository without an index yet (no HEAD) starts from the empty tree
                shutil.copy2(index, job_dir / "diff.index")

        # Either index is only a starting point: `git add -A` makes the entries under cwd equal the work tree, and
        # the entries elsewhere are the same in both trees. copy2 keeps the mtime git's racy-entry check relies on.
        try:
            (cache / "objects").mkdir(parents=True, exist_ok=True)
            base.update(object_dir=str(cache / "objects"), cached=True)
            try:
                shutil.copy2(cache / "index", job_dir / "diff.index")
            except FileNotFoundError:
                user_index()  # the first writer here: its objects stay, and the index it leaves joins them
            base["tree"] = diff_tree(job_dir, base, DIFF_BUDGET)[0]
        except (OSError, ValueError):
            # The cache cannot be used (or no longer fits this repository): drop it and work in the task directory.
            remove_tree(cache)
            (job_dir / "diff-objects").mkdir(exist_ok=True)
            base.update(object_dir=str(job_dir / "diff-objects"), cached=False)
            user_index()
            base["tree"] = diff_tree(job_dir, base, max(0.1, deadline - time.monotonic()))[0]
        if isinstance(verification_base, str) and verification_base.strip():
            with suppress(ValueError, subprocess.TimeoutExpired):
                ver_tree = git(cwd, "rev-parse", "--verify", f"{verification_base.strip()}^{{tree}}",
                               deadline=max(0.1, deadline - time.monotonic())).decode("ascii").strip()
                if _HEX_OID_RE.match(ver_tree):
                    base["tree"] = ver_tree
                    base["verification_base"] = verification_base.strip()
        (job_dir / "diff-base.json").write_text(json.dumps(base), "utf-8")
    except subprocess.TimeoutExpired:
        for path in diff_slow_paths({"cwd": cwd, "paths": only}):
            remember_too_big(path, DIFF_TOO_BIG)
        diff_skipped(job_dir, f"recording the starting tree exceeded {DIFF_BUDGET}s")
    except (OSError, ValueError) as e:
        diff_skipped(job_dir, str(e) or type(e).__name__)


def diff_end(job_dir, budget=DIFF_BUDGET, note=None):
    """Record the tree a writer left and save the difference as diff.patch. Returns the diff_* result fields."""
    try:
        base = json.loads((job_dir / "diff-base.json").read_text("utf-8"))
    except (OSError, ValueError):
        return diff_fields(job_dir)  # no starting tree: diff.json already says why, or the task took none
    patch = job_dir / "diff.patch"
    info = {"diff_note": note} if note else {}
    try:
        info["diff_repo"] = base["repo"]
        tree, env = diff_tree(job_dir, base, budget)
        cache = diff_index_cache(base["cwd"]) if base["cached"] else None
        with suppress(OSError):  # losing the cached index only costs the next writer here its re-hash
            if cache is not None:
                tmp = cache / f"index.{os.getpid()}.tmp"
                shutil.copy2(job_dir / "diff.index", tmp)
                os.replace(tmp, cache / "index")
        deadline = time.monotonic() + budget
        compare = lambda *options: git(base["cwd"], *GIT_DIFF, *options, base["tree"], tree, "--", ".",
                                       deadline=deadline, env=env)
        files = compare("--name-only", "-z").count(b"\0")
        size = 0
        if files:
            compare("--binary", f"--output={patch}")
            size = patch.stat().st_size
            if size > DIFF_MAX_BYTES:
                patch.write_bytes(compare("--stat=200"))  # too big to keep or to roll back: only the file list remains
        info.update(diff_status="empty" if not files else "too_large" if size > DIFF_MAX_BYTES else "captured",
                    diff_bytes=size, diff_files=files)
        with suppress(OSError):
            # Objects are never collected, so past the limit the cache starts over with the next writer. A late diff
            # holds no write lock and leaves it to the task that may be using it.
            if cache is not None and not note and storage_size(cache) > DIFF_CACHE_MAX_BYTES:
                remove_tree(cache)
        return diff_save(job_dir, info)
    except subprocess.TimeoutExpired:
        if budget >= DIFF_BUDGET:
            for path in diff_slow_paths(base):
                remember_too_big(path, DIFF_TOO_BIG)
        reason = f"recording the final tree exceeded {budget}s"
    except (OSError, ValueError, KeyError, TypeError) as e:
        reason = str(e) or type(e).__name__
    patch.unlink(missing_ok=True)
    return diff_skipped(job_dir, reason, info)


def late_diff(job_dir):
    """A worker that died left a starting tree but no patch: record the final tree now, once nothing is running."""
    if not (job_dir / "diff-base.json").exists() or \
            any(recorded_pid(job_dir / name) is not None for name in ("worker.pid", "codex.pid")):
        return
    lock = acquire_file_lock(job_dir / "process.lock")  # a cancel in progress records the tree itself
    if lock is not None:
        with lock:
            diff_end(job_dir, LATE_DIFF_BUDGET, "Recorded after the worker died: may include later changes to the tree.")


READ_ONLY_WRITE_FOLLOWUP = ("这是只读任务，写文件被拒绝了。不要再写或修改任何文件；把原本要写进文件的内容直接放进最终报告"
                            "（summary 和各条 evidence）。只有落盘才算完成的验收项标 blocked，blockers 写一条 task_conflict，"
                            "question 写明需要改派可写任务；其余验收照常汇报，然后输出最终报告 JSON。")


def parse_final_message(final):
    try:
        return json.loads(final), []
    except json.JSONDecodeError as original_error:
        try:
            report = json.loads(final, strict=False)
            repaired = ["control_character"]
        except json.JSONDecodeError:
            # Match strings first so escaped quotes and paired backslashes keep their meaning.
            escaped = re.sub(r'"(?:[^"\\]|\\.)*"', lambda string: re.sub(
                r'\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4})|\\',
                lambda escape: escape[0] if len(escape[0]) > 1 else "\\\\", string[0]), final, flags=re.S)
            if escaped == final:
                raise original_error
            repaired = ["invalid_escape"]
            try:
                report = json.loads(escaped)
            except json.JSONDecodeError:
                try:
                    report = json.loads(escaped, strict=False)
                    repaired.insert(0, "control_character")
                except json.JSONDecodeError:
                    raise original_error
        if not valid_report(report):
            raise original_error
        return report, repaired


def _withhold_unsafe_delivery(result):
    if result.get("worktree_delivery_paths") and (
            result.get("status") != "completed" or result.get("needs_manual_review") or result.get("worktree_commit_error")):
        result["worktree_delivery_paths"] = []


def verification_schema(template, run_dir):
    # Strict output requires every property in its branch. Only not_met carries severity.
    schema = json.loads(Path(template).read_text("utf-8"))
    criteria = schema["properties"]["criteria"]
    item = criteria["items"]
    fields = item["properties"]
    criteria["items"] = {"anyOf": [
        {**item, "properties": {**fields, "status": {"type": "string", "enum": ["met", "blocked"]}}},
        {**item, "required": [*item["required"], "severity"], "properties": {
            "severity": {"type": "string", "enum": ["substantive", "minor"]},
            **fields, "status": {"type": "string", "enum": ["not_met"]}}},
    ]}
    path = run_dir / "verification.schema.json"
    path.write_text(json.dumps(schema), "utf-8")
    return str(path)


def execute(args, prompt, run_dir):
    run_dir.mkdir(parents=True, exist_ok=True)
    args.cwd = os.path.realpath(args.cwd)
    if getattr(args, "schema", None):
        args.schema = scope_path(args.cwd, args.schema)
    gemini = getattr(args, "engine", None) == "gemini"
    id_field = "conversation_id" if gemini else "thread_id"
    context = getattr(args, "context", None) or {}
    writes = writer(args.sandbox, context)
    worktree = (context.get("routing") or {}).get("worktree_path") if writes else None
    if worktree:
        worktree = expand_short_path(os.path.abspath(local_path(worktree)))
    scope_args = [scope_path(args.cwd, s, resolve=expand_short_path if worktree else None)
                  for s in getattr(args, "scope", None) or []]
    base = {"cwd": args.cwd, "sandbox": args.sandbox, "log_dir": str(run_dir)}
    fallback_check = getattr(args, "gemini_fallback_check", False)
    if fallback_check:
        base["fallback_safe"] = False
    ignore, warnings = ignore_patterns(getattr(args, "ignore", None))
    if warnings:
        base["ignore_warnings"] = warnings
    if getattr(args, "context", None) is not None:
        base["context"] = args.context
    if scope_args:
        base.update(scope=getattr(args, "scope", None), scope_paths=scope_args)
    started_ns = time.time_ns()
    started = started_ns / 1_000_000_000
    args._task_timeout = args.timeout
    if gemini:
        args.context = context or None
        base["task_options"] = task_options(vars(args))
    verification = context.get("verification_of") and context.get("write") is False
    evidence_allowed = not gemini or (args.sandbox == "danger-full-access" and writer(args.sandbox, context))
    if not verification and evidence_allowed:
        evidence = (run_dir / "evidence").resolve()
        project_root = args.cwd
        known_git = os.environ.get("GIT_DIR") or any(
            os.path.lexists(parent / ".git") for parent in (Path(args.cwd), *Path(args.cwd).parents))
        if known_git:
            try:
                project_root = os.fsdecode(git(args.cwd, "rev-parse", "--show-toplevel", deadline=time.monotonic() + 10)).strip()
            except (OSError, ValueError, subprocess.TimeoutExpired) as error:
                return {**base, "status": "failed", "error_kind": "evidence_directory_unknown",
                        "error": f"Cannot determine the repository boundary for evidence: {error}", "retryable": False, "attempts": 0}
        project = Path(normalized_path(local_path(project_root)))
        evidence_root = Path(normalized_path(str(evidence)))
        if evidence_root.is_relative_to(project) or project.is_relative_to(evidence_root):
            temporary = Path(tempfile.gettempdir()).resolve()
            temporary_root = Path(normalized_path(str(temporary)))
            if temporary_root.is_relative_to(project):
                return {**base, "status": "failed", "error_kind": "evidence_directory_overlap",
                        "error": "Evidence directory must be outside the project directory.", "retryable": False, "attempts": 0}
            evidence = Path(tempfile.mkdtemp(prefix="codex-runner-evidence-", dir=temporary))
        args.evidence_dir = evidence
        if gemini:
            import agy_runner
            args.evidence_dir = agy_runner.evidence_path(evidence, windows_agy(args.agy_command))
        evidence_allowed = args.evidence_dir is not None
        if evidence_allowed:
            evidence.mkdir(parents=True, exist_ok=True)
            base["evidence_dir"] = str(evidence)
            if gemini and windows_agy(args.agy_command):
                base["evidence_dir_windows"] = args.evidence_dir
            prompt = prompt.replace("{{CONDUCTOR_EVIDENCE_DIR}}", str(args.evidence_dir))
            prompt += (f"\n\nExternal evidence directory (absolute): {json.dumps(str(args.evidence_dir), ensure_ascii=False)}\n"
                       "任务需要保存的日志、截图、测试输出等证据写入上述目录。只读任务也允许向该目录留证，"
                       "项目和其他路径仍遵守原写入约束。\n")
            if not gemini and args.sandbox == "read-only":
                prompt = (f"Project directory (absolute): {json.dumps(args.cwd, ensure_ascii=False)}\n"
                          "当前目录是外部证据目录；先读取项目目录中适用的 AGENTS.md。项目目录只读，项目相对路径以上述项目目录为准。\n\n" + prompt)
    if not verification and not evidence_allowed:
        base["evidence_available"] = False
        args.evidence_dir = None
        prompt = prompt.replace("{{CONDUCTOR_EVIDENCE_DIR}}", "不可用（本单没有证据目录）")
        prompt += "\n本单没有证据目录，保持原有权限，不为留证扩大访问范围；无法留存的观测证据如实标 blocked。\n"
    host_verification = verification and args.sandbox == "danger-full-access"
    if not gemini and verification and args.sandbox in ("read-only", "danger-full-access"):
        scratch = (run_dir / "scratch").resolve()
        if Path(normalized_path(str(scratch))).is_relative_to(Path(normalized_path(args.cwd))):
            return {**base, "status": "failed", "error_kind": "verification_scratch_overlap",
                    "error": "Verification scratch would be inside the project directory.",
                    "retryable": False, "attempts": 0}
        args.verification_scratch = scratch
        if args.schema and Path(args.schema).name in ("report.schema.json", "report.v2.schema.json"):
            args.schema = verification_schema(args.schema, run_dir)
    if not gemini and verification and args.sandbox == "read-only":
        change_directory = ("用 Set-Location -LiteralPath 切到项目目录" if IS_WIN else
                            "先切到项目目录（cd <项目绝对路径> && …）")
        prompt = (f"Verification project directory (absolute): {json.dumps(args.cwd, ensure_ascii=False)}\n"
                  "当前目录是核验暂存区。先读取上述项目目录中适用的 AGENTS.md。项目目录只读，"
                  f"相对路径均以该项目目录为准。运行检查时{change_directory}，"
                  "临时文件和测试缓存写入 TMPDIR。\n\n" + prompt)
    declared_paths = verification_paths(context, args.cwd) if host_verification else []
    paths = declared_paths or [args.cwd]
    attribution = [] if host_verification and not declared_paths else None

    whole_known_slow = host_verification and WHOLE_TOO_SLOW + tree_key(args.cwd) in too_big_trees()
    filesystem_paths = []

    def take_snapshot(stage, whole):
        nonlocal filesystem_paths
        try:
            if not filesystem_paths:
                try:
                    digest = verification_git_digest(args.cwd, paths, whole=whole, attribution=attribution)
                except ValueError as error:
                    if stage != "before" or not str(error).startswith("fatal: not a git repository (or any ") or \
                            os.environ.get("GIT_DIR") or any(os.path.lexists(parent / ".git")
                                                            for parent in (Path(args.cwd), *Path(args.cwd).parents)):
                        raise
                    filesystem_paths = verification_paths(context, args.cwd, filesystem=True)
                    if not filesystem_paths:
                        base["verification_scope_missing"] = True
                        raise
            if filesystem_paths:
                digest = verification_filesystem_digest(args.cwd, filesystem_paths)
        except subprocess.TimeoutExpired:
            return None, f"{stage}_timeout"
        except (OSError, ValueError):
            return None, f"{stage}_filesystem_error" if filesystem_paths else f"{stage}_git_error"
        except RuntimeError:
            return None, f"{stage}_error"
        return (None, f"{stage}_no_scope") if digest[1] is None else (digest, None)

    before_digest, before_reason = take_snapshot("before", not whole_known_slow) if host_verification else (None, None)
    if before_digest is not None and before_digest[0] is None and not whole_known_slow and not filesystem_paths:
        remember_too_big(args.cwd, WHOLE_TOO_SLOW)  # a usable before-digest without a whole status means it timed out
    verification_scope = (context.get("routing") or {}).get("verification_scope") if verification else None
    version_source = job_status(context["verification_of"]) if isinstance(verification_scope, str) else None
    before_version, version_reason = verification_version_info(version_source, verification_cwd=args.cwd) if version_source else (None, None)

    def record_version(result):
        if not isinstance(verification_scope, str) or not verification_scope.strip():
            reason = "missing_scope"
        elif version_reason:
            reason = f"before_{version_reason}"
        elif result["status"] != "completed":
            reason = "not_completed"
        else:
            after_version, after_reason = verification_version_info(version_source, verification_cwd=args.cwd)
            snapshot = context["routing"].get("worktree_verify_commit")
            source_commit = version_source.get("worktree_commit") if verification_snapshot_routing(version_source) else None
            if after_reason:
                reason = f"after_{after_reason}"
            elif after_version != before_version:
                reason = "version_changed"
            elif snapshot != source_commit or (
                    not snapshot and tree_key(args.cwd) != tree_key(version_source["cwd"])):
                reason = "source_mismatch"
            else:
                result.update(verification_version=before_version, verification_scope=verification_scope)
                return
        result["verification_version_reason"] = reason

    def finish(result):
        _withhold_unsafe_delivery(result)
        if result.get("error_kind") == "process_cleanup_failed":
            result["cleanup_pending"] = True
        if not gemini and args.sandbox == "read-only" and args.resume and state.get("thread_id") != args.resume:
            result["usage_thread_id"] = state.get("thread_id")
        usage = state.get("usage")
        if result["status"] == "completed" or valid_usage(usage):
            result["usage"] = usage
            if state.get("usage_scope") in ("turn", "job", "thread_total"):
                result["usage_scope"] = state["usage_scope"]
            elif state.get("usage_scope") is None and resumed and not gemini:
                result["usage_scope"] = "thread_total"
            if not gemini and result.get("usage_scope") == "thread_total":
                result.update(usage_scope="turn", thread_usage=usage)
                if args.resume and resumed:
                    previous = None
                    if usage_thread_id(result) == args.resume and valid_usage(usage):
                        with suppress(OSError, ValueError, argparse.ArgumentTypeError):
                            previous = previous_thread_usage(run_dir, args.resume, started_ns, context)
                    result["usage"] = usage_delta(usage, previous)
                elif not args.resume and not resumed:
                    result["usage"] = None
        if state.get("forced_exit"):
            result["forced_exit"] = True
        if verification:
            record_version(result)
        if not host_verification:
            return result
        # Without a whole status from before there is nothing to compare one from after with.
        after_digest, reason = take_snapshot("after", before_digest[0] is not None) if before_digest is not None \
            else (None, before_reason)
        if reason:
            result.update(verification_integrity="unavailable", verification_integrity_reason=reason)
        else:
            before_whole, before_scope, before_unchecked = before_digest
            after_whole, after_scope, after_unchecked = after_digest
            scope_changed = before_scope[0] != after_scope[0] or verification_observations_changed(
                before_scope[1], after_scope[1])
            unchecked = before_unchecked | after_unchecked
            if unchecked:
                result.update(verification_integrity="unchecked", verification_unchecked_files=len(unchecked))
            changed = verification_changed_names(before_scope[1], after_scope[1]) if scope_changed else []
            # Same status, tree and index, and the only changes are appends to already-dirty files under a scope directory
            # that are neither a product nor named in the scope: another process writing there, not the verifier. A
            # console watcher appending to its log under a "10-audit" scope failed three verifications in a row (2026-11-23).
            pinned = [normalized_path(path).replace("\\", "/").lower() for path in declared_paths if not os.path.isdir(path)]
            background = not filesystem_paths and bool(declared_paths) and before_scope[0] == after_scope[0] and bool(changed) and \
                before_scope[1].keys() == after_scope[1].keys() and not any(
                    path.endswith("/" + name.lower()) for name in changed for path in pinned) and \
                verification_only_appended(args.cwd, before_scope[1], after_scope[1])
            if background:
                result.update(verification_integrity="concurrent_changes", verification_changed_paths=changed[:20],
                              verification_changed_total=len(changed), verification_append_check=background)
            elif scope_changed and (event_changes or unchecked or not concurrent_writer_in_scope(
                    attribution, changed, run_dir, started)):
                result.pop("structured", None)
                result.update(verification_changed_paths=changed[:20], verification_changed_total=len(changed))
                if filesystem_paths:
                    result["verification_integrity"] = "changed"
                if result.get("cleanup_pending") or result["status"] == "cancelled":
                    result["verification_integrity"] = "verification_tree_changed"
                if result.get("cleanup_pending"):
                    return result
                # Named so the planner, which cannot read the project, can tell check output from a real edit (2026-11-23).
                if result["status"] != "cancelled":
                    result["status"] = "failed"
                result.update(error_kind="verification_tree_changed", retryable=False,
                              error="Git status, index or file contents changed within the monitored verification paths.")
            elif scope_changed or None not in (before_whole, after_whole) and before_whole != after_whole:
                result["verification_integrity"] = "concurrent_changes"
            if None in (before_whole, after_whole):
                result["verification_outside_scope"] = "unchecked"
        if "verification_version" in result and (result["status"] != "completed" or result.get("verification_integrity")):
            result.pop("verification_version")
            result.pop("verification_scope")
            result["verification_version_reason"] = result.get("verification_integrity") or "verification_tree_changed"
        return result

    repeat_guard = RepeatGuard(args.cwd, vars(args), run_dir)
    locks = []
    slot = None
    before = scope = snapshot_at = None
    event_changes = []
    commands_seen = 0
    delivery = {"commands": [], "patches": {}} if worktree else None
    if delivery is not None:
        delivery["evidence_dir"] = base.get("evidence_dir")
        if context["routing"].get("worktree_job_id"):
            delivery["private_root"] = normalized_path(worktree)
        required = context["routing"].get("required_writes") or ()
        delivery["required_roots"] = [reported_path(args.cwd, path) for path in required
                                      if isinstance(path, str) and path.strip()]
    observed_links = set()
    short_names = None
    roots = {}

    def fallback_snapshot():
        monitored = list(dict.fromkeys(os.path.realpath(path) for path in roots.values())) if roots else [args.cwd]
        try:
            runner_home = Path(normalized_path(str(HOME.resolve())))
            if any(Path(normalized_path(path)).is_relative_to(runner_home) for path in monitored):
                return None
            # Every tool call arrives as an item event, so a stream with none of them is enough when the walk cannot
            # finish; without this a big workspace never hands a refused or out-of-quota task to Gemini.
            known = too_big_trees()
            if all(tree_key(path) in known for path in monitored):
                return STREAM_ONLY
            walked = snapshot(args.cwd, scope=monitored, strict=True, exclude_tree=str(runner_home))
            return STREAM_ONLY if walked is None else walked
        except (OSError, ValueError):
            return None

    def tree_changed():
        return baseline is not STREAM_ONLY and baseline != fallback_snapshot()

    try:
        if writes:
            try:
                roots = write_lock_roots(args.cwd, args.sandbox, getattr(args, "writable_roots", None),
                                         getattr(args, "context", None), getattr(args, "scope", None))
                lock_timeout = getattr(args, "lock_timeout", None)
                deadline = time.monotonic() + lock_timeout if lock_timeout is not None else None
                waiting = False
                (HOME / "locks").mkdir(parents=True, exist_ok=True)
                while True:
                    if (run_dir / CANCEL_REQUEST).exists():
                        return {**base, "status": "cancelled", "retryable": False, "attempts": 0}
                    if waiting and deadline is not None and time.monotonic() >= deadline:
                        return {**base, "status": "failed", "error_kind": "lock_timeout",
                                "error": f"Timed out waiting for directory write locks; {'Gemini' if gemini else 'Codex'} was not started.",
                                "retryable": True, "attempts": 0, "duration_s": round(time.time() - started, 1)}
                    admission = acquire_file_lock(HOME / "locks" / "admission.lock")
                    if admission is not None:
                        with admission:
                            # Keep overlap checks and all directory claims in one critical section.
                            if not earlier_writer_waiting(run_dir, roots, getattr(args, "lost_after", LOST_AFTER)):
                                for key in sorted(roots):
                                    lock = acquire_write_lock(roots[key])
                                    if lock is None:
                                        break
                                    locks.append(lock)
                                else:
                                    break
                            for lock in locks:
                                lock.close()
                            locks.clear()
                    if not waiting:
                        runner_event(run_dir, 0, "lock_wait")
                        waiting = True
                    delay = 0.25 if deadline is None else min(0.25, max(0, deadline - time.monotonic()))
                    time.sleep(delay)
                if waiting:
                    runner_event(run_dir, 0, "preparing")
            except OSError as error:
                return {**base, "status": "failed", "error_kind": "runner_error", "error": str(error),
                        "retryable": False, "attempts": 0, "duration_s": round(time.time() - started, 1)}
        # The Gemini slot comes after the write locks: a job queued on a lock must not hold a slot idle
        # (11-22 such jobs held slots for 357 slot-minutes, up to 37 min each). Slot holders never wait
        # on a lock, so lock-then-slot cannot deadlock.
        limit = getattr(args, "max_engine_running", None) if gemini else None
        if limit:
            lock_timeout = getattr(args, "lock_timeout", None)
            slot = wait_for_engine_slot(run_dir, limit, None if lock_timeout is None else time.monotonic() + lock_timeout)
            if slot is None:
                if (run_dir / CANCEL_REQUEST).exists():
                    return {**base, "status": "cancelled", "retryable": False, "attempts": 0}
                return {**base, "status": "failed", "error_kind": "lock_timeout",
                        "error": f"Timed out waiting for one of {limit} Gemini slots; Gemini was not started.",
                        "retryable": True, "attempts": 0, "duration_s": round(time.time() - started, 1)}
        baseline = (fallback_snapshot() if fallback_check and not args.use_user_config and
                    fallback_config_isolated(args.cwd) else None)
        if writes:
            # Jobs queued before --scope existed have no scope in args.json.
            commit_baseline = worktree_commit_baseline(worktree, context)
            if worktree and commit_baseline is None:
                detail = _describe_missing_baseline(worktree, context)
                message = f"开工时无法确认工作树的登记分支和 HEAD，未启动任务，需人工复核{detail}"
                return {**base, "status": "failed", "error_kind": "missing_baseline", "error": message,
                        "worktree_commit_error": message, "needs_manual_review": True, "manual_review_reason": "missing_baseline",
                        "retryable": False, "attempts": 0, "duration_s": round(time.time() - started, 1)}
            if commit_baseline:
                delivery["inputs"] = worktree_inputs(worktree, context["routing"], commit_baseline[1])
            snapshot_at = time.time()
            if IS_WIN and worktree:
                short_names = ShortNames(worktree)
            before, scope = snapshot_before(args.cwd, scope_args, short_names)
            if worktree and before is not None and not scope:
                external = [path for path in scope_args if not Path(path).is_relative_to(args.cwd)
                            and Path(path).is_relative_to(worktree)]
                if external:
                    with suppress(OSError):
                        extra = snapshot(args.cwd, scope=external, short_names=short_names)
                        if extra is not None:
                            before.update(extra)
                            scope = [args.cwd, *external]
            # Other writers' attribution reads it: this job holds its locks and its baseline is taken. A writer still
            # waiting for a Gemini slot, or a change made before this baseline, is not this job's to claim.
            if roots:
                with suppress(OSError):
                    (run_dir / "write_locks").write_text(str(snapshot_at))
            with suppress(OSError):  # not even a full disk may fail the task over its diff
                ctx_routing = ((getattr(args, "context", None) or {}).get("routing") or {}) if isinstance(getattr(args, "context", None), dict) else {}
                diff_begin(run_dir, args.cwd, not getattr(args, "no_diff", False), scope_args,
                           verification_base=ctx_routing.get("verification_base"))

        agy_scratch_roots = set()
        if gemini and getattr(args, "agy_home", None) and args.resume:
            agy_scratch_roots.add(os.path.join(local_path(args.agy_home), ".gemini", "antigravity-cli", "brain", str(args.resume)))

        def changes(report=None):
            if args.sandbox == "read-only":
                return {}
            skip_event = lambda p: (
                evidence_event_path(args.cwd, p, base.get("evidence_dir"), base.get("evidence_dir_windows"))
                or agy_scratch_event_path(args.cwd, p, agy_scratch_roots)
            )
            events = [(path, kind) for path, kind in event_changes if not skip_event(path)]
            own = write_lock_roots(args.cwd, args.sandbox, getattr(args, "writable_roots", None),
                                   getattr(args, "context", None), getattr(args, "scope", None))
            try:
                foreign = concurrent_writer_roots(run_dir, own.values(), snapshot_at, within=args.cwd) \
                    if own and before is not None else []
            except OSError:
                foreign = []
            reported = [path for path in _reported_files(report) if not skip_event(path)]
            result = files_changed(args.cwd, before, events, scope, ignore, list(own.values()), foreign,
                                   reported, scope_args if writes else None, delivery=delivery, observed_links=observed_links)
            if delivery is not None:
                top = Path(worktree)
                created = [Path(os.path.abspath(os.path.join(args.cwd, path))) for path in delivery["created"]]
                result["worktree_delivery_paths"] = [path.relative_to(top).as_posix() for path in created
                                                     if path.is_relative_to(top) and not outside_paths(
                                                         scope_args or [args.cwd], [(normalized_path(path), path)])]
            if gemini:
                result["files_changed_source"] = result["files_changed_source"].replace("codex_events", "gemini_events")
            return result

        def diff():
            try:
                return diff_end(run_dir) if writes else {}
            except OSError as error:
                return {"diff_status": "skipped", "diff_reason": str(error)[:300]}

        def release_slot():
            nonlocal slot
            if slot is not None:
                slot.close()
                slot = None

        # Read-only runs are --ephemeral, so only a writer thread they resumed can be resumed again.
        resumable = lambda tid: tid if gemini or args.sandbox != "read-only" else args.resume

        def cancelled():
            runner_event(run_dir, attempt, "finalizing")
            return finish({**base, "status": "cancelled", "retryable": False, "attempts": attempt,
                           id_field: resumable(thread_id), "duration_s": round(time.time() - started, 1),
                           **changes(), **diff(), "repeat_guard": repeat_guard.summary()})

        prompt = repeat_guard.prepare_prompt(prompt, getattr(args, "allow_rerun", False))
        (run_dir / "prompt.txt").write_text(prompt, encoding="utf-8")
        original_prompt = prompt
        thread_id = args.resume
        state = {}
        attempt = 0
        switches = 0
        router_retries = 0
        router_budget_used = 0.0
        proxy_retries = 0
        proxy_waited = 0.0
        router_probes = []
        last_error_kind = None
        report_only = False
        # Lock/slot queues are outside execution time; leases and retries are inside it.
        task_deadline = time.monotonic() + args.timeout
        while True:
            if (run_dir / CANCEL_REQUEST).exists():
                return cancelled()
            args.timeout = task_deadline - time.monotonic()
            if args.timeout <= 0:
                return finish({**base, "status": "failed", "error_kind": "timeout", "retryable": False,
                               "error": "Task time budget exhausted", "attempts": attempt,
                               id_field: resumable(state["thread_id"] if attempt else thread_id),
                               "duration_s": round(time.time() - started, 1), **changes(), **diff()})
            attempt += 1
            if not gemini:
                runner_event(run_dir, attempt, "router_check", last_error_kind)
                probe_started = time.monotonic()
                if router_reachable is _DEFAULT_ROUTER_REACHABLE:
                    probe_budget = min(ROUTER_PROBE_TIMEOUT, max(0.05, task_deadline - probe_started),
                                       max(0.05, ROUTER_PROBE_BUDGET - router_budget_used))
                    probe = probe_router(timeout=probe_budget)
                else:
                    probe = {"ok": bool(router_reachable()),
                             "elapsed_ms": round(max(0.0, time.monotonic() - probe_started) * 1000, 1)}
                probe_elapsed = max(0.0, time.monotonic() - probe_started)
            else:
                probe = {"ok": True}
                probe_elapsed = 0.0
            if not gemini and not probe["ok"]:
                router_budget_used += probe_elapsed
                probe_record = {"attempt": attempt, **{k: v for k, v in probe.items() if k != "ok"}}
                router_probes.append(probe_record)
                summary_parts = [p for p in (
                    probe_record.get("method"),
                    probe_record.get("target"),
                    probe_record.get("failure"),
                    f"{probe_record['elapsed_ms']}ms" if "elapsed_ms" in probe_record else None,
                ) if p]
                detail_msg = f" ({' '.join(summary_parts)}; probes={len(router_probes)})" if summary_parts else ""
                state = {"end_reason": "router_down",
                         "error": "Local model router is not reachable" + detail_msg,
                         "thread_id": thread_id,
                         "router_probe": probe_record,
                         "router_probes": list(router_probes)}
                kind, retryable = "router_down", True
                if baseline is not None and tree_changed():
                    baseline = None
            else:
                resumed = bool(thread_id)  # a read-only retry drops the resumed thread and starts fresh
                phase = "gemini_running" if gemini else "codex_running"
                if gemini and getattr(args, "agy_pool", None):
                    phase = "lease_wait"
                runner_event(run_dir, attempt, phase, last_error_kind)
                args._release_slot = release_slot
                args._has_write_locks = bool(locks)
                args._attempt = attempt
                if gemini and getattr(args, "agy_pool", None):
                    import agy_runner
                    lock_timeout = getattr(args, "lock_timeout", None)
                    args._account_wait_seconds = min(
                        lock_timeout if lock_timeout is not None else agy_runner.LEASE_WAIT_MS / 1000,
                        args.timeout,
                    )
                try:
                    (run_dir / "last_message.txt").unlink(missing_ok=True)
                    if IS_WIN and worktree:
                        args._short_names = short_names
                    state = run_attempt(args, prompt, run_dir, thread_id, repeat_guard)
                except WindowsJobCleanupError as error:
                    state = {**attempt_state(thread_id), "end_reason": "process_cleanup_failed", "error": str(error)}
                finally:
                    for attr in ("_release_slot", "_has_write_locks", "_short_names"):
                        if hasattr(args, attr):
                            delattr(args, attr)
                if gemini:
                    base["task_options"] = task_options(vars(args))  # the leased account replaces the requested one
                    if getattr(args, "agy_home", None) and state.get("thread_id"):
                        agy_scratch_roots.add(os.path.join(
                            local_path(args.agy_home), ".gemini", "antigravity-cli", "brain", str(state["thread_id"]),
                        ))
                if baseline is not None and (not state.get("fallback_stream_safe") or state["file_changes"] or
                                             tree_changed()):
                    baseline = None
                followup_thread = resumable(state["thread_id"])
                if not gemini and args.sandbox == "read-only":
                    followup_thread = thread_id
                thread_id = state["thread_id"]
                event_changes += state["file_changes"]
                observed_links.update(state.get("through_links", ()))
                if delivery is not None:
                    delivery["commands"].extend(state.get("command_evidence", ()))
                    delivery["patches"].update(state.get("patch_times", {}))
                    if state.get("unresolved_short"):
                        delivery["unresolved_short"] = state["unresolved_short"]
                base["commands_run"] = base.get("commands_run", 0) + (state.get("commands") or 0)
                commands_seen += max(state.get("tools_seen") or 0, state.get("commands") or 0)
                if (run_dir / CANCEL_REQUEST).exists() and state.get("end_reason") != "process_cleanup_failed":
                    return cancelled()
                if state.get("repeat_block") and not report_only and followup_thread:
                    block = state["repeat_block"]
                    failures = block["prior_failures"]
                    prompt = (f"runner 拦下了第 {failures + 1} 次运行同一个失败步骤（前 {failures} 次都失败，"
                              f"共 {round(block['prior_seconds'])} 秒，期间没有观察到文件改动）。"
                              "不要再运行这个步骤，也不要换个写法运行它。现在只整理并输出最终报告："
                              "依赖这一步的验收项标 blocked，blockers 写一条 environment（需要用户处理时用 user_input），"
                              "说明失败现象和已经尝试过的做法；其余已完成的验收照常汇报。")
                    thread_id = followup_thread
                    report_only = True
                    last_error_kind = "repeat_block"
                    continue
                if state.get("end_reason") == "command_hung" and not report_only and followup_thread:
                    prompt = hung_followup(getattr(args, "command_idle_timeout", COMMAND_IDLE_TIMEOUT))
                    thread_id = followup_thread
                    report_only = True
                    last_error_kind = "command_hung"
                    base["command_hung"] = True
                    continue
                if state["completed"] and not state["failed"]:
                    break
                kind, retryable = classify(state, run_dir)
                if kind == "model_refused":
                    last_error_kind = kind
                    break
                # A read-only brief that names an output file sends Gemini to write it; agy denies the write and the
                # findings were lost with the run (twice on 11-24/25). Ask once for them in the report instead.
                if (gemini and kind == "permission_denied" and not writes and not report_only and followup_thread
                        and '"write_file"' in (state.get("error") or "")):
                    prompt = READ_ONLY_WRITE_FOLLOWUP
                    thread_id = followup_thread
                    report_only = True
                    last_error_kind = kind
                    base["write_denied_followup"] = True
                    continue
            if time.monotonic() >= task_deadline and kind not in ("timeout", "router_down", "process_cleanup_failed"):
                kind, retryable = "timeout", False
                state["error"] = "Task time budget exhausted"
            last_error_kind = kind
            # A fresh job whose leased account ran out of quota starts over on the next account: dsh-agy-link cooled
            # this one down on release. A continuation cannot, its conversation lives in this account's HOME; neither
            # can a run without a lease, nor a refused lease (no_account ends the job here).
            account_ids = getattr(args, "agy_account_ids", None)
            unsupported = (account_ids and (not model_known(state) or agy_model_list_loaded(state.get("error") or ""))
                           and not commands_seen and not event_changes
                           and AGY_MODEL_UNRESOLVED.search(state.get("error") or ""))
            if (gemini and getattr(args, "agy_pool", None) and not args.resume and not report_only
                    and (not account_ids or len(account_ids) > 1)
                    and kind == "provider_permanent" and (unsupported or state.get("gemini_quota_kind") == "provider_permanent")
                    and state.get("agy_leased") and not state.get("lease_error") and switches < ACCOUNT_SWITCHES):
                if account_ids:
                    account_ids.pop(0)
                switches += 1
                runner_event(run_dir, attempt, "account_switch", kind)
                prompt = (ACCOUNT_SWITCH_NOTE + original_prompt) if state["prompt_delivered"] and not unsupported else original_prompt
                thread_id = None
                args.agy_home = None
                continue
            # A refused lease is safe to retry only when the provider provably never started; a read timeout
            # may leave an accepted request behind, even for read-only or resumed jobs.
            non_router_attempts = attempt - switches - router_retries - proxy_retries
            if kind == "router_down":
                can_retry = not report_only and retryable and args.retries > 0
            else:
                can_retry = (not report_only and retryable and non_router_attempts <= args.retries and
                             ((state.get("provider_not_started") and not state.get("commands") and not state.get("tools_seen")
                               and not state.get("file_changes")) or
                              (not state.get("lease_error") and
                               (args.sandbox == "read-only" or thread_id))))
            details = provider_failure_fields(state)
            proxy_back = False
            # Without its proxy agy did nothing, so a job that shows no activity may start over even when it writes.
            if (state.get("proxy_down") and kind == "transient" and not report_only and args.retries > 0
                    and (args.sandbox == "read-only" or thread_id or not (
                        state.get("commands") or state.get("tools_seen") or state.get("file_changes")))):
                wait_started = time.monotonic()
                proxy_back = wait_for_proxy(run_dir, attempt, kind, state["proxy_down"],
                                            min(PROXY_WAIT_BUDGET - proxy_waited, task_deadline - wait_started))
                if proxy_back is None:
                    return cancelled()
                proxy_waited += time.monotonic() - wait_started
                if proxy_back:
                    proxy_retries += 1
                else:
                    can_retry = False
                    details["retry_budget_exhausted"] = True
                    host, port = state["proxy_down"]
                    state["error"] = (f"Local proxy {host}:{port} stayed unreachable for {round(proxy_waited)}s; "
                                      f"{state.get('error') or 'agy could not reach the Google API'}")
                    if time.monotonic() >= task_deadline:
                        kind, retryable = "timeout", False
            if proxy_back:
                can_retry, delay = True, 0
            elif kind == "router_down":
                delay = min(ROUTER_PROBE_INTERVAL, max(0.0, args.backoff))
                remaining_budget = min(task_deadline - time.monotonic(), ROUTER_PROBE_BUDGET - router_budget_used)
                if can_retry and (delay >= remaining_budget
                                  or (delay == 0 and router_retries + 1 >= ROUTER_MAX_ZERO_DELAY_PROBES)):
                    can_retry = False
                    details["retry_budget_exhausted"] = True
            else:
                delay = max(min(60, args.backoff * 3 ** max(0, non_router_attempts - 1)) * random.uniform(0.8, 1.2),
                            (details.get("retry_after_ms") or 0) / 1000)
                if can_retry and delay >= task_deadline - time.monotonic():
                    can_retry = False
                    details["retry_budget_exhausted"] = True
            if not can_retry:
                infra = infra_failure(kind, state)
                # Preserve provider retry and account switching before exposing a typed verification failure.
                if verification and state.get("quota_exhausted") and kind in ("permanent", "provider_permanent", "incomplete"):
                    kind, infra = "quota_exhausted", True
                if baseline is not None and infra:
                    base["fallback_safe"] = True
                runner_event(run_dir, attempt, "finalizing", kind, **details)
                changed = changes()
                return finish({**base, "status": "failed", "error_kind": kind, "error": state.get("error"), "retryable": retryable,
                        "attempts": attempt, id_field: resumable(thread_id), "duration_s": round(time.time() - started, 1),
                        **details,
                        # The plugin does not count such a round as rework nor ask for its verification.
                        **({"infra_failure": True} if infra and not commands_seen and not changed.get("files_changed_total") else {}),
                        **changed, **diff(), "repeat_guard": repeat_guard.summary()})
            if kind == "router_down":
                router_retries += 1
            if not proxy_back:
                runner_event(run_dir, attempt, "retry_wait", kind, time.time() + delay, **details)
            sleep_started = time.monotonic()
            if wait_for_cancel(run_dir, delay):
                return cancelled()
            if kind == "router_down":
                router_budget_used += max(delay, time.monotonic() - sleep_started)
            if thread_id and (gemini or args.sandbox != "read-only") and kind != "router_down" and state["prompt_delivered"]:
                prompt = ("The previous attempt was interrupted. Inspect the current state of the workspace, "
                          "then finish the original task without repeating completed work.")
            elif not gemini and args.sandbox == "read-only" and kind != "router_down":
                thread_id = None

        message_file = run_dir / "last_message.txt"
        if (gemini or _job_redactor.get()) and state["last_text"] is not None:
            final = state["last_text"].strip()
            message_file.write_text(redact_output(state["last_text"], "final_message"), encoding="utf-8", errors="replace")
        else:
            final = message_file.read_text("utf-8", "replace").strip() if message_file.exists() else ""
            final = final or state["last_text"] or ""
        safe_final = redact_output(final, "final_message")
        result = {**base, "status": "completed", "attempts": attempt, id_field: resumable(thread_id),
                  "final_message": safe_final[:8000],
                  "truncated": len(safe_final) > 8000,
                  "forced_exit": state["forced_exit"], "duration_s": round(time.time() - started, 1),
                  "repeat_guard": repeat_guard.summary()}
        report = None
        if args.schema or final.lstrip().startswith("{"):
            try:
                report, repaired = parse_final_message(final)
                if gemini and not valid_report(report):
                    raise ValueError("Final message does not match the task report schema")
                if args.schema:
                    result["structured"] = report
                    if repaired:
                        result["final_message_repaired"] = repaired
            except ValueError as error:
                message = str(error) if gemini and not isinstance(error, json.JSONDecodeError) else "Final message is not valid JSON"
                if isinstance(error, json.JSONDecodeError):
                    message += f": {error.msg} (line {error.lineno}, column {error.colno})"
                if args.schema:
                    result.update(status="failed", error_kind="schema_invalid", error=message, retryable=False)
        refused = refusal_evidence({**state, "last_text": final}, gemini, report)
        filtered = last_error_kind == "model_refused"
        if not refused and gemini and result.get("error_kind") == "schema_invalid" and (match := GEMINI_REFUSAL.search(final)):
            refused = {"reason": "reply", "matched": match.group(0), "excerpt": final[match.start():match.start() + 300],
                       "blockers": [], "commands_run": state["commands"]}
        if filtered or refused:
            scope_name = "filtered" if filtered or refused["reason"] == "filter" else "full"
            if valid_report(report):
                result["structured"] = report
                if report["files_changed"] or report.get("items_obtained") or any(
                        row["status"] == "met" for row in report["criteria"]):
                    scope_name = "partial"
            if refused:
                result["refusal"] = {**refused, "commands_run": result["commands_run"]}
            if filtered:
                detail = state["error"]
            elif refused["reason"] == "filter" or result.get("error_kind") == "schema_invalid":
                detail = refused["matched"]
            else:
                detail = f"{refused['reason']}: {refused['matched']}"
            result.update(status="failed", error_kind="model_refused", retryable=False, error=f"{detail}（未验收）",
                          refusal_scope=scope_name, turn_completed=state["completed"], verification_status="unreviewed")
        runner_event(run_dir, attempt, "finalizing", "model_refused" if filtered or refused else last_error_kind)
        result.update(changes(result.get("structured")))
        result.update(diff())
        if result["status"] == "completed" and delivery and delivery.get("unresolved_short"):
            reason, original = delivery["unresolved_short"]
            message = f"文件事件的短名无法唯一确认对应原文件：{original}，未自动提交，需人工复核"
            result.update(status="failed", retryable=False, error_kind=reason, error=message,
                          worktree_commit_error=message, needs_manual_review=True, manual_review_reason=reason)
        if result["status"] == "completed" and writer(args.sandbox, context):
            commit_worktree(context, run_dir, result, args=args, baseline=commit_baseline, delivery=delivery)
        return finish(result)
    finally:
        if short_names:
            short_names.close()
        for lock in reversed(locks):
            lock.close()
        if slot is not None:
            slot.close()


def positive_float(value):
    number = float(value)
    if not 0 < number < float("inf"):
        raise argparse.ArgumentTypeError("must be a positive finite number")
    return number


def positive_int(value):
    number = int(value)
    if number < 1:
        raise argparse.ArgumentTypeError("must be a positive integer")
    return number


def parse_model_ab(value):
    try:
        models, share = json.loads(value)
        if (isinstance(models, list) and len(models) == 2 and
                all(isinstance(model, str) and model.strip() for model in models) and models[0] != models[1] and
                type(share) in (int, float) and 0 <= share <= 1):
            return models, share
    except (TypeError, ValueError):
        pass
    raise argparse.ArgumentTypeError("model A/B requires [two distinct models, share from 0 to 1]")


def select_ab_model(job_id, models, share):
    bucket = int.from_bytes(hashlib.sha256(job_id.encode("utf-8")).digest()[:4], "big") / (1 << 32)
    return models[0] if bucket < share else models[1]


def add_task_arguments(p):
    p.add_argument("--context-json", action="store_true", help="Read a prompt/context JSON envelope from stdin")
    p.add_argument("--cwd", required=True)
    p.add_argument("--engine", choices=("codex", "gemini"), default="codex")
    p.add_argument("--agy-command", help="Antigravity executable for Gemini")
    p.add_argument("--agy-proxy", help="Proxy for Antigravity")
    p.add_argument("--agy-home", help="Windows directory used as HOME/USERPROFILE for Antigravity (one pooled account)")
    p.add_argument("--agy-pool", help="DSH agy-link pool.json: lease the agy sign-in from dsh-agy-link for every agy run")
    p.add_argument("--agy-account-id", action="append", dest="agy_account_ids", help="Prechecked agy pool account, in preference order")
    p.add_argument("--agy-primary-home", help="The DSH host's home directory: the primary account's HOME for agy")
    p.add_argument("--gemini-fallback-check", action="store_true", help="Check whether a failed Codex task left its worktree untouched")
    # danger-full-access is for host-access runs: the Codex sandbox blocks WSL interop, so Windows programs need it.
    p.add_argument("--sandbox", choices=["read-only", "workspace-write", "danger-full-access"], default="read-only")
    p.add_argument("--model", help="Model override; omitted keeps the Codex config default")
    p.add_argument("--effort", help="Reasoning effort override; omitted keeps the Codex config default")
    p.add_argument("--service-tier", help='Codex service tier, e.g. "fast" for Fast mode; omitted keeps the config value')
    p.add_argument("--schema")
    p.add_argument("--resume", help="Continue a Codex thread or Gemini conversation by provider ID")
    p.add_argument("--scope", action="append",
                   help="File or directory (relative to --cwd) to snapshot when cwd is too big to walk; repeatable")
    p.add_argument("--writable-root", dest="writable_roots", action="append",
                   help="Additional writable directory for workspace-write; repeatable")
    p.add_argument("--ignore", action="append",
                   help="Regex for cwd-relative paths other processes write; such changes are left out; repeatable")
    p.add_argument("--use-user-config", action="store_true", help="Inherit ~/.codex/config.toml, MCP servers and hooks")
    p.add_argument("--no-diff", action="store_true", help="Do not record a writer's changes as diff.patch")
    p.add_argument("--timeout", type=float, default=3600)
    p.add_argument("--lock-timeout", type=positive_float, help="Maximum seconds waiting for write locks; omitted waits indefinitely")
    p.add_argument("--max-storage-mb", type=positive_float, help="Best-effort jobs/runs storage limit in MiB; omitted is unlimited")
    # The Windows sandbox setup alone was silent for about 60s, so keep this well above that.
    p.add_argument("--idle-timeout", type=float, default=600)
    p.add_argument("--command-idle-timeout", type=positive_float, default=COMMAND_IDLE_TIMEOUT,
                   help="Seconds a command may stay open with no event at all before the run is stopped as hung")
    p.add_argument("--reconnect-timeout", type=float, default=180)
    p.add_argument("--exit-grace", type=float, default=EXIT_GRACE_SECONDS)
    p.add_argument("--retries", type=int, default=2)
    p.add_argument("--backoff", type=float, default=5)
    p.add_argument("--repeat-min-seconds", type=positive_float, default=REPEAT_MIN_SECONDS)
    p.add_argument("--repeat-failures", type=positive_int, default=REPEAT_FAILURES)
    p.add_argument("--repeat-window-hours", type=positive_float, default=REPEAT_WINDOW_HOURS)
    p.add_argument("--repeat-guard", choices=("off", "on"), default="on",
                   help="Block repeated long failures; completed file_change events reset counts (shell edits are invisible)")
    p.add_argument("--allow-rerun", action="store_true", help="Clear this cwd's repeated failures at job start")


def read_prompt(strict=False):
    try:
        prompt = sys.stdin.buffer.read().decode("utf-8", "strict" if strict else "replace")
    except UnicodeDecodeError:
        emit({"status": "failed", "error_kind": "bad_arguments", "error": "stdin must be UTF-8", "retryable": False})
        sys.exit(2)
    if not prompt.strip():
        emit({"status": "failed", "error_kind": "bad_arguments", "error": "Prompt must be supplied on stdin", "retryable": False})
        sys.exit(2)
    return prompt


def stage_result(job_dir, result, *, activity=None):
    _withhold_unsafe_delivery(result)
    tmp = job_dir / "result.json.tmp"
    if activity is None:
        activity = runner_activity(job_dir / "events.jsonl")
    value = {**result, **activity}
    if "repeat_guard" not in value:
        value["repeat_guard"] = job_repeat_guard(job_dir)
    value = redact_output(value)
    try:
        data = json.dumps(value, ensure_ascii=False).encode("utf-8")
    except UnicodeEncodeError:
        # A report can carry an unpaired surrogate escape (\ud83d); keep it escaped instead of losing the result.
        data = json.dumps(value).encode("ascii")
    tmp.write_bytes(data)
    return tmp


METRICS_SCHEMA_V = 1


def _account_basename(agy_home):
    if not isinstance(agy_home, str):
        return None
    cleaned = agy_home.strip().rstrip("/\\")
    if not cleaned:
        return None
    parts = re.split(r"[/\\]", cleaned)
    return parts[-1] or None


def extract_phase_timings(events_path, finished_at=None):
    """Parse runner.phase durations, account switches and agy update_steps events from events.jsonl."""
    path = Path(events_path)
    if not path.is_file():
        return None
    phases = []
    update_steps_events = 0
    step_indices = set()
    account_switches = 0
    lease_wait_s = 0.0
    with open(path, "r", encoding="utf-8", errors="replace") as handle:
        for order, raw in enumerate(handle):
            if not raw.strip():
                continue
            try:
                ev = json.loads(raw)
            except ValueError:
                continue
            if not isinstance(ev, dict):
                continue
            ev_type = ev.get("type")
            if ev_type == "runner.phase":
                phase = ev.get("phase")
                ts = ev.get("time")
                if isinstance(phase, str):
                    if phase == "account_switch":
                        account_switches += 1
                    if phase == "engine_wait" and ev.get("reason") == "no_account":
                        phase = "lease_wait"
                    if phase in ("gemini_running", "lease_failed") and isinstance(ev.get("lease_wait_s"), (int, float)):
                        lease_wait_s += ev["lease_wait_s"]
                    if isinstance(ts, (int, float)) and not isinstance(ts, bool):
                        phases.append((float(ts), order, phase))
            elif (ev_type == "agy.progress" and ev.get("event") == "step_update"
                  and ev.get("tool") == "update_steps"):
                update_steps_events += 1
                idx = ev.get("step_index")
                if isinstance(idx, int) and not isinstance(idx, bool):
                    step_indices.add(idx)

    phases.sort(key=lambda item: (item[0], item[1]))
    lock_wait_s = 0.0
    engine_wait_s = 0.0
    retry_wait_s = 0.0
    running_s = 0.0
    finalizing_s = 0.0
    cleanup_wait_s = 0.0
    first_running_at = None

    for i, (t_start, _, phase) in enumerate(phases):
        if phase in ("codex_running", "gemini_running") and first_running_at is None:
            first_running_at = t_start
        t_end = phases[i + 1][0] if i + 1 < len(phases) else finished_at
        dt = max(0.0, float(t_end) - t_start) if isinstance(t_end, (int, float)) else 0.0
        if phase == "lock_wait":
            lock_wait_s += dt
        elif phase == "engine_wait":
            engine_wait_s += dt
        elif phase in ("retry_wait", "waiting_proxy"):
            retry_wait_s += dt
        elif phase in ("codex_running", "gemini_running", "codex_reconnecting"):
            running_s += dt
        elif phase == "cleanup_wait":
            cleanup_wait_s += dt
        elif phase == "finalizing":
            finalizing_s += dt

    return {
        "first_running_at": first_running_at,
        "lock_wait_s": round(lock_wait_s, 3),
        "engine_wait_s": round(engine_wait_s, 3),
        "retry_wait_s": round(retry_wait_s, 3),
        "running_s": round(running_s, 3),
        "finalizing_s": round(finalizing_s, 3),
        "cleanup_wait_s": round(cleanup_wait_s, 3),
        "lease_wait_s": round(lease_wait_s, 3),
        "account_switches": account_switches,
        "update_steps_events": update_steps_events,
        "update_steps_calls": len(step_indices) if step_indices else None,
    }


def _metrics_dir_for(job_dir):
    path = Path(job_dir)
    if path.parent.name != "jobs":
        return None
    if path.parent == HOME / "jobs":
        return HOME / "metrics"
    return path.parent.parent / "metrics"


def _append_metrics_line(metrics_dir, filename, record):
    append_metrics_rows(metrics_dir, filename, (record,))


def append_metrics_rows(metrics_dir, filename, rows):
    metrics_dir.mkdir(parents=True, exist_ok=True)
    lock_path = metrics_dir / "ledger.lock"
    deadline = time.monotonic() + 2.0
    lock = None
    while lock is None:
        lock = acquire_file_lock(lock_path, blocking=False)
        if lock is not None:
            break
        if time.monotonic() >= deadline:
            raise TimeoutError("Timed out waiting for metrics ledger lock")
        time.sleep(0.005)
    with lock, open(metrics_dir / filename, "a+b") as handle:
        if handle.seek(0, os.SEEK_END):
            handle.seek(-1, os.SEEK_END)
            if handle.read(1) != b"\n":
                handle.write(b"\n")
        for record in rows:
            try:
                line = json.dumps(record, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
            except UnicodeEncodeError:
                line = json.dumps(record, separators=(",", ":")).encode("ascii")
            handle.write(line + b"\n")


def build_job_metrics_record(job_dir, result, *, activity=None, source="live"):
    job_dir = Path(job_dir)
    task = {}
    args_file = job_dir / "args.json"
    with suppress(OSError, ValueError, TypeError):
        raw_task = json.loads(args_file.read_text("utf-8"))
        if isinstance(raw_task, dict):
            task = raw_task

    context = task.get("context") if isinstance(task.get("context"), dict) else None
    if context is None and isinstance(result.get("context"), dict):
        context = result.get("context")
    context = context or {}
    routing = context.get("routing") if isinstance(context.get("routing"), dict) else {}
    continuation = context.get("continuation") if isinstance(context.get("continuation"), dict) else {}
    dispatcher = context.get("dispatcher") if isinstance(context.get("dispatcher"), dict) else {}
    task_opts = result.get("task_options") if isinstance(result.get("task_options"), dict) else {}

    started_at = result.get("started_at") if isinstance(result.get("started_at"), (int, float)) else None
    if started_at is None:
        with suppress(OSError):
            started_at = args_file.stat().st_mtime
    finished_at = result.get("finished_at") if isinstance(result.get("finished_at"), (int, float)) else None
    if finished_at is None:
        result_file = job_dir / "result.json"
        try:
            finished_at = result_file.stat().st_mtime
        except OSError:
            finished_at = time.time()

    runner_duration_s = result.get("duration_s") if isinstance(result.get("duration_s"), (int, float)) else None
    if isinstance(started_at, (int, float)) and isinstance(finished_at, (int, float)):
        wall_duration_s = round(max(0.0, float(finished_at) - float(started_at)), 3)
    else:
        wall_duration_s = round(float(runner_duration_s), 3) if runner_duration_s is not None else None

    timings = extract_phase_timings(job_dir / "events.jsonl", finished_at=finished_at)
    if timings is not None and wall_duration_s is not None:
        exec_duration_s = round(
            max(0.0, wall_duration_s - timings["lock_wait_s"] - timings["engine_wait_s"]
                - timings["lease_wait_s"] - timings["retry_wait_s"]),
            3,
        )
    else:
        exec_duration_s = None

    if activity is None:
        activity = runner_activity(job_dir / "events.jsonl")
    activity = activity if isinstance(activity, dict) else {}

    status = result.get("execution_status") or result.get("status")
    last_error_kind = result.get("last_error_kind") or activity.get("last_error_kind")
    error_kind = result.get("error_kind")
    if status == "failed" and not error_kind:
        error_kind = last_error_kind or "unknown"

    engine = task_opts.get("engine") or task.get("engine") or result.get("engine") or "codex"
    model = task_opts.get("model") or task.get("model") or routing.get("model")
    effort = task_opts.get("effort") or task.get("effort")
    service_tier = task_opts.get("service_tier") or task.get("service_tier")
    agy_home = task_opts.get("agy_home") or task.get("agy_home")
    agy_account = _account_basename(agy_home)
    accounts_used = [agy_account] if agy_account else []

    verification_of = context.get("verification_of")
    write_flag = context.get("write") if isinstance(context.get("write"), bool) else None
    job_kind = "verify" if (verification_of and write_flag is False) else "exec"

    speculative_raw = context.get("speculative_on") or routing.get("speculative_on")
    speculative_on = [s for s in speculative_raw if isinstance(s, str)] if isinstance(speculative_raw, list) else []

    commands_raw = result.get("commands_run")
    if isinstance(commands_raw, int) and not isinstance(commands_raw, bool):
        commands_run = commands_raw
    elif isinstance(commands_raw, list):
        commands_run = len(commands_raw)
    else:
        commands_run = None

    usage = result.get("usage") if isinstance(result.get("usage"), dict) else {}
    criteria = result.get("criteria_counts") if isinstance(result.get("criteria_counts"), dict) else None

    skip_meta = {}
    skip_file = job_dir / "risk_tier_skip.json"
    with suppress(OSError, ValueError, TypeError):
        raw_skip = json.loads(skip_file.read_text("utf-8"))
        if isinstance(raw_skip, dict):
            skip_meta = raw_skip
    risk_tier_skipped = bool(
        skip_meta.get("risk_tier_skipped") is True
        or result.get("risk_tier_skipped") is True
        or routing.get("risk_tier_skipped") is True
        or context.get("risk_tier_skipped") is True
    )
    risk_tier_skip_reason = (
        skip_meta.get("reason")
        or result.get("risk_tier_skip_reason")
        or routing.get("risk_tier_skip_reason")
        or context.get("risk_tier_skip_reason")
    )
    if not isinstance(risk_tier_skip_reason, str) or not risk_tier_skip_reason.strip():
        risk_tier_skip_reason = None

    return {
        "schema_v": METRICS_SCHEMA_V,
        "job_id": job_dir.name,
        "source": source,
        "owner": context.get("owner"),
        "cwd": result.get("cwd") or task.get("cwd"),
        "job_kind": job_kind,
        "write": write_flag,
        "engine": engine,
        "model": model,
        "effort": effort,
        "service_tier": service_tier,
        "agy_account": agy_account,
        "accounts_used": accounts_used,
        "account_switches": timings["account_switches"] if timings is not None else None,
        "dispatcher_version": dispatcher.get("version"),
        "dispatcher_revision": dispatcher.get("revision"),
        "max_engine_running": task.get("max_engine_running"),
        "parent_job_id": continuation.get("parent_job_id") or routing.get("parent_job_id") or result.get("parent_job_id"),
        "verification_of": verification_of,
        "verification_version_reason": result.get("verification_version_reason"),
        "fallback_of": context.get("fallback_of"),
        "thread_id": result.get("conversation_id") or result.get("thread_id") or task.get("resume"),
        "speculative_on": speculative_on,
        "ab": bool(routing.get("ab") is True),
        "risk_tier_sampled": bool(routing.get("risk_tier_sampled") is True or context.get("risk_tier_sampled") is True),
        "risk_tier_skipped": risk_tier_skipped,
        "risk_tier_skip_reason": risk_tier_skip_reason,
        "started_at": started_at,
        "finished_at": finished_at,
        "first_running_at": timings["first_running_at"] if timings is not None else None,
        "wall_duration_s": wall_duration_s,
        "runner_duration_s": runner_duration_s,
        "lock_wait_s": timings["lock_wait_s"] if timings is not None else None,
        "engine_wait_s": timings["engine_wait_s"] if timings is not None else None,
        "retry_wait_s": timings["retry_wait_s"] if timings is not None else None,
        "running_s": timings["running_s"] if timings is not None else None,
        "finalizing_s": timings["finalizing_s"] if timings is not None else None,
        "cleanup_wait_s": timings["cleanup_wait_s"] if timings is not None else None,
        "lease_wait_s": timings["lease_wait_s"] if timings is not None else None,
        "exec_duration_s": exec_duration_s,
        "status": status,
        "error_kind": error_kind,
        "last_error_kind": last_error_kind,
        "infra_failure": bool(result.get("infra_failure") is True),
        "attempts": result.get("attempts") if result.get("attempts") is not None else activity.get("attempt"),
        "report_status": result.get("report_status"),
        "criteria_counts": criteria,
        "commands_run": commands_run,
        "files_changed_total": result.get("files_changed_total"),
        "update_steps_events": timings["update_steps_events"] if timings is not None else None,
        "update_steps_calls": timings["update_steps_calls"] if timings is not None else None,
        "input_tokens": usage.get("input_tokens"),
        "output_tokens": usage.get("output_tokens"),
        "thinking_tokens": usage.get("thinking_tokens", usage.get("reasoning_output_tokens")),
        "cache_read_tokens": usage.get("cache_read_tokens", usage.get("cached_input_tokens")),
        "total_tokens": usage.get("total_tokens"),
        "usage_scope": result.get("usage_scope"),
        **({"usage_thread_id": result["usage_thread_id"]} if "usage_thread_id" in result else {}),
        **({"thread_usage": result["thread_usage"]} if "thread_usage" in result else {}),
    }


def _mark_metrics_pending(job_dir, key, error):
    pending = Path(job_dir) / "metrics.pending"
    detail = type(error).__name__
    if isinstance(error, TimeoutError):
        detail += " waiting for metrics ledger lock"
    elif isinstance(error, OSError):
        detail += f" errno={error.errno}"
    try:
        pending.mkdir(exist_ok=True)
        if not pending.resolve().is_relative_to(pending.parent.resolve()):
            raise OSError("metrics pending directory outside job")
        with suppress(FileExistsError), (pending / key).open("x", encoding="utf-8") as marker:
            marker.write(detail)
    except OSError as failure:
        detail += f"; pending marker failed: {type(failure).__name__} errno={failure.errno}"
    with suppress(OSError, ValueError):
        print(f"metrics pending {pending.parent.name}/{key}: {detail}", file=sys.stderr)


def _metrics_key(record):
    return json.dumps((record["job_id"], record["status"], record.get("review_index"), record.get("reviewed_at"),
                       record.get("reviewer"), bool(record.get("risk_tier_skipped")), record.get("risk_tier_skip_reason")))


def _store_metrics(job_dir, metrics_dir, filename, record, prune, *, inferred_month=False):
    key = _metrics_key(record)
    if prune is not None:
        if key in prune.receipts:
            return True
        if prune.busy:
            return False
        if prune.recorded(metrics_dir / filename, key):
            return True
        if inferred_month and not (job_dir / "metrics.pending" / "job").exists():
            if any(prune.recorded(path, key) for path in sorted(metrics_dir.glob("jobs-*.jsonl"), reverse=True)):
                return True
    try:
        _append_metrics_line(metrics_dir, filename, record)
    except TimeoutError:
        if prune is not None:
            prune.busy = True
        raise
    receipt = Path(job_dir) / "metrics.recorded"
    with suppress(OSError):
        if not receipt.is_symlink():
            with receipt.open("a", encoding="ascii") as handle:
                handle.write(key + "\n")
    return True


def append_job_metrics(job_dir, result, *, activity=None, prune=None):
    try:
        metrics_dir = _metrics_dir_for(job_dir)
        if metrics_dir is None:
            return
        record = redact_output(build_job_metrics_record(job_dir, result, activity=activity, source="live"))
        ts = record.get("finished_at") if isinstance(record.get("finished_at"), (int, float)) else time.time()
        month = time.strftime("%Y%m", time.localtime(ts))
        return _store_metrics(job_dir, metrics_dir, f"jobs-{month}.jsonl", record, prune,
                              inferred_month=not isinstance(result.get("finished_at"), (int, float)))
    except Exception as error:
        _mark_metrics_pending(job_dir, "job", error)
        return False


def record_risk_skip_job(job_id, reason=""):
    job_dir = job_directory(job_id)
    if not job_dir.is_dir():
        return {"status": "failed", "job_id": job_id, "error_kind": "unknown_job", "error": f"Unknown job: {job_id}", "retryable": False}
    skip_file = job_dir / "risk_tier_skip.json"
    if skip_file.exists():
        existing = {}
        with suppress(OSError, ValueError, TypeError):
            raw = json.loads(skip_file.read_text("utf-8"))
            if isinstance(raw, dict):
                existing = raw
        return {
            "status": "already_recorded",
            "job_id": job_id,
            "risk_tier_skipped": True,
            "reason": existing.get("reason") or reason or "",
        }
    payload = {
        "risk_tier_skipped": True,
        "reason": str(reason or ""),
        "recorded_at": time.time(),
    }
    tmp_path = job_dir / f".risk_tier_skip.{os.getpid()}.tmp"
    tmp_path.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
    os.replace(tmp_path, skip_file)
    result = {}
    with suppress(OSError, ValueError, TypeError):
        raw_res = json.loads((job_dir / "result.json").read_text("utf-8"))
        if isinstance(raw_res, dict):
            result = raw_res
    if result:
        append_job_metrics(job_dir, result)
    return {
        "status": "recorded",
        "job_id": job_id,
        "risk_tier_skipped": True,
        "reason": payload["reason"],
    }


def append_review_metrics(job_dir, job_id, entry, review_index, *, prune=None):
    try:
        metrics_dir = _metrics_dir_for(job_dir)
        if metrics_dir is None:
            return
        reviewed_at = entry.get("time") if isinstance(entry.get("time"), (int, float)) else time.time()
        record = {
            "schema_v": METRICS_SCHEMA_V,
            "job_id": job_id,
            "source": "live",
            "reviewed_at": reviewed_at,
            "reviewer": entry.get("reviewer"),
            "status": entry.get("status"),
            "review_index": review_index,
        }
        month = time.strftime("%Y%m", time.localtime(reviewed_at))
        return _store_metrics(job_dir, metrics_dir, f"reviews-{month}.jsonl", record, prune)
    except Exception as error:
        _mark_metrics_pending(job_dir, f"review-{review_index}", error)
        return False


def write_result(job_dir, result, *, activity=None):
    os.replace(stage_result(job_dir, result, activity=activity), job_dir / "result.json")
    append_job_metrics(job_dir, result, activity=activity)


def mark_task_cancelled(job_dir, result, engine):
    result.update(retryable=False, log_dir=str(job_dir))
    if result.get("cleanup_pending") or result.get("error_kind") == "process_cleanup_failed":
        result.update(status="failed", error_kind="process_cleanup_failed", cleanup_pending=True)
    elif result.get("error_kind") == "runner_error" and (job_dir / "codex.pid").exists():
        # Cleanup removes this record only after process termination has been confirmed.
        result.update(status="failed", error_kind="process_cleanup_failed", cleanup_pending=True)
    elif result.get("error_kind") == "verification_tree_changed":
        result.update(status="cancelled", verification_integrity="verification_tree_changed")
    else:
        result["status"] = "cancelled"
        result.pop("error_kind", None)
        result.pop("error", None)
    if engine == "planner":
        result.update(PLANNER_INTERRUPTED)
    if "diff_status" not in result:
        with suppress(OSError):
            result.update(diff_end(job_dir))
    if "evidence_dir" not in result and (job_dir / "evidence").is_dir():
        result["evidence_dir"] = str(job_dir / "evidence")


def write_task_result(args, run_dir, result):
    job = getattr(args, "windows_job", None) if IS_WIN else None
    try:
        with acquire_file_lock(run_dir / "process.lock", blocking=True):
            # Serialize publication with cancel, including exceptions and late cancellation after execute().
            if (run_dir / "result.json").exists():
                return
            if (run_dir / CANCEL_REQUEST).exists():
                mark_task_cancelled(run_dir, result, getattr(args, "engine", None))
                result.update(review_summary(result))
            if job is None:
                write_result(run_dir, result)
                return
            if result["status"] == "completed" and result.get("report_status") != "invalid":
                pending = stage_result(run_dir, result)
                released = False
                try:
                    set_windows_job_kill_on_close(job, False)
                    released = True
                    os.replace(pending, run_dir / "result.json")
                except OSError as error:
                    if released:
                        with suppress(OSError):  # Explicit termination follows even if rearming fails.
                            set_windows_job_kill_on_close(job, True)
                    result.update(status="failed", error_kind="process_cleanup_failed", error=str(error), retryable=False)
                else:
                    with suppress(OSError):  # A terminal receipt already makes the PID record inert.
                        clear_attempt_record(run_dir)
                    append_job_metrics(run_dir, result)
                    return
            try:
                stop_windows_job(job)
            except OSError as error:
                result.update(status="failed", error_kind="process_cleanup_failed", error=str(error), retryable=False)
            else:
                clear_attempt_record(run_dir)
            if result.get("error_kind") == "process_cleanup_failed":
                result["cleanup_pending"] = True
                result.update(review_summary(result))
            write_result(run_dir, result)
    finally:
        if job is not None:
            _winapi.CloseHandle(job)


def last_activity(events):
    """Describe the newest meaningful Codex item so a poller can see progress, not just 'running'."""
    try:
        with open(events, "rb") as f:
            f.seek(max(0, events.stat().st_size - 65536))
            lines = f.read().decode("utf-8", "replace").splitlines()
    except OSError:
        return None
    newest = True
    for line in reversed(lines):
        try:
            ev = json.loads(line)
        except ValueError:
            continue
        if newest:
            newest = False
            message = ev.get("message")
            if ev.get("type") == "error" and isinstance(message, str) and message.startswith("Reconnecting"):
                return "reconnecting"
        item = ev.get("item") or {}
        kind = item.get("type")
        started = ev.get("type") == "item.started"
        if kind == "command_execution":
            cmd = re.sub(r"^(/usr)?/bin/(ba)?sh -l?c ", "", item.get("command") or "").strip("\"'").replace("\n", " / ")[:160]
            return f"running: {cmd}" if started else f"ran: {cmd} (exit {item.get('exit_code')})"
        if kind == "agent_message":
            return "message: " + (item.get("text") or "")[:160]
        if kind == "file_change":
            return "editing: " + ", ".join(Path(c.get("path", "")).name for c in item.get("changes", [])[:5])
        if kind == "mcp_tool_call":
            return f"mcp: {item.get('server')}.{item.get('tool')}"
        if kind == "collab_tool_call":
            return f"subagent: {item.get('tool')}"
    return None


VERIFY_FALLBACK_FIELDS = {"verify_fallback_from", "verify_fallback_target", "verify_fallback_reason",
                          "verify_fallback_attempted", "verify_fallback_history"}
VERIFY_FALLBACK_REASONS = ("model_refused", "task_conflict_blocked", "quota_exhausted", "permission_denied")


def valid_fallback_history(history):
    return isinstance(history, list) and all(
        isinstance(row, dict) and set(row) <= {"target", "reason", "job_id", "skipped"} and
        isinstance(row.get("target"), str) and row.get("reason") in VERIFY_FALLBACK_REASONS and
        ("skipped" not in row or isinstance(row["skipped"], bool)) and
        ("job_id" not in row or isinstance(row["job_id"], str)) for row in history)


def task_context(value):
    fields = {"owner", "task", "acceptance", "write"}
    optional = {"continuation", "dispatcher", "verification_of", "fallback_of", "routing", "must_verify"}
    if not isinstance(value, dict) or not fields <= set(value) or set(value) - fields - optional:
        raise ValueError("context must contain owner, task, acceptance and write")
    if value["owner"] is not None and (not isinstance(value["owner"], str) or not value["owner"].strip()):
        raise ValueError("context.owner must be a nonempty string or null")
    if not isinstance(value["task"], str) or not value["task"].strip():
        raise ValueError("context.task must be a nonempty string")
    if not isinstance(value["acceptance"], list) or not value["acceptance"] or any(
            not isinstance(a, str) or not a.strip() for a in value["acceptance"]):
        raise ValueError("context.acceptance must be a nonempty array of nonempty strings")
    if not isinstance(value["write"], bool):
        raise ValueError("context.write must be a boolean")
    if "must_verify" in value and (not isinstance(value["must_verify"], list) or any(
            type(index) is not int or not 1 <= index <= len(value["acceptance"]) for index in value["must_verify"])):
        raise ValueError("context.must_verify must be a list of 1-based acceptance indices")
    for field in ("verification_of", "fallback_of"):
        if field not in value:
            continue
        if not isinstance(value[field], str):
            raise ValueError(f"context.{field} must be a job identifier")
        try:
            job_identifier(value[field])
        except argparse.ArgumentTypeError as e:
            raise ValueError(f"context.{field}: {e}") from e
    # routing: how the plugin dispatched this job (fresh/resume, parent thread, verify_previous), for later analysis.
    if "routing" in value and (not isinstance(value["routing"], dict) or any(
            not valid_fallback_history(v) if k == "verify_fallback_history" else
            not isinstance(k, str) or not (v is None or isinstance(v, (str, int, bool)) or
                                           (isinstance(v, list) and all(isinstance(i, str) for i in v)))
            for k, v in value["routing"].items())):
        raise ValueError("Invalid context.routing value or verification fallback history")
    if "dispatcher" in value:
        dispatcher = value["dispatcher"]
        if (not isinstance(dispatcher, dict) or set(dispatcher) != {"version", "revision", "pid"} or
                type(dispatcher["pid"]) is not int or dispatcher["pid"] <= 0 or
                any(dispatcher[k] is not None and (not isinstance(dispatcher[k], str) or not dispatcher[k].strip())
                    for k in ("version", "revision"))):
            raise ValueError("context.dispatcher requires a positive pid and version/revision strings or null")
    if "continuation" in value:
        continuation = value["continuation"]
        required = {"parent_job_id", "answers", "resolution"}
        metadata = {"decided_by", "decision_basis", "decided_at", "resolves"}
        if not isinstance(continuation, dict) or set(continuation) not in (required, required | metadata):
            raise ValueError("continuation must contain parent_job_id, answers and resolution")
        if not isinstance(continuation["parent_job_id"], str):
            raise ValueError("continuation.parent_job_id must be a job identifier")
        try:
            job_identifier(continuation["parent_job_id"])
        except argparse.ArgumentTypeError as e:
            raise ValueError(str(e)) from e
        if not isinstance(continuation["resolution"], str) or not isinstance(continuation["answers"], list):
            raise ValueError("continuation requires a resolution string and answers array")
        ids = set()
        for answer in continuation["answers"]:
            if (not isinstance(answer, dict) or set(answer) != {"id", "answer"} or
                    any(not isinstance(answer[k], str) or not answer[k].strip() for k in ("id", "answer")) or
                    answer["id"] in ids):
                raise ValueError("continuation answers require unique nonempty id and answer strings")
            ids.add(answer["id"])
        if "decided_by" in continuation:
            decided_at, resolves = continuation["decided_at"], continuation["resolves"]
            if (continuation["decided_by"] != "planner" or continuation["decision_basis"] != "standing_authorization" or
                    type(decided_at) not in (int, float) or not 0 < decided_at < float("inf") or
                    not isinstance(resolves, list) or not resolves or
                    any(not isinstance(blocker, str) or not blocker.strip() for blocker in resolves) or
                    len(set(resolves)) != len(resolves) or
                    (not continuation["resolution"].strip() and not set(resolves) <= ids)):
                raise ValueError("continuation has invalid planner decision metadata")
    return value


SECRET_NAME = re.compile(r"DSH_SECRET_(?!DIR$|FILE_)[A-Z0-9_]{1,64}")
# One worker handles one job. Keep the filter active through result serialization and its failure fallback.
_job_redactor = ContextVar("job_redactor", default=None)


def validate_secrets(values):
    if not isinstance(values, dict) or any(
            not SECRET_NAME.fullmatch(key) or not isinstance(value, str) or not value.strip()
            or "\0" in value or re.search(r"[\ud800-\udfff]", value) for key, value in values.items()):
        raise ValueError("Invalid secrets: expected DSH_SECRET_* names and nonempty string values")
    return values


class SecretRedactor:
    # Protocol fields are compared verbatim by status, continuation, and verification.
    CONTROL_FIELDS = {
        "id", "owner", "type", "event", "kind", "tool", "phase", "state", "severity", "status",
        "outcome", "ok", "code", "retryable", "exit_code", "lease_code", "usage_scope", "end_reason",
        "engine", "model", "effort", "sandbox", "service_tier", "quota_kind",
        "error_kind", "last_error_kind", "verification_of", "fallback_of", "resolves",
        "decided_by", "decision_basis", "worktree_commit", "verification_version", "resume",
        "cwd", "log_dir", "evidence_dir", "evidence_dir_windows", "agy_home", "scope", "scope_paths",
        "dispatcher", "routing", "task_options",
    }

    def __init__(self, values):
        forms = set()
        for value in values:
            forms.update((value, quote(value, safe=""), quote_plus(value),
                          base64.b64encode(value.encode()).decode(), base64.urlsafe_b64encode(value.encode()).decode(),
                          json.dumps(value)[1:-1], json.dumps(value, ensure_ascii=False)[1:-1]))
        self.pattern = re.compile("|".join(map(re.escape, sorted(forms, key=len, reverse=True))))
        self.overlap = max(map(len, forms)) - 1

    def redact(self, value, field=None):
        if isinstance(value, str):
            if field in ("text", "final_message") and value.lstrip().startswith("{"):
                with suppress(ValueError):
                    report, _ = parse_final_message(value)
                    if valid_report(report):
                        return json.dumps(self.redact(report), ensure_ascii=False)
            return self.pattern.sub("<REDACTED>", value)
        if isinstance(value, dict):
            return {key: item if key in self.CONTROL_FIELDS or key.endswith(("_id", "_status"))
                    or (key == "reason" and value.get("type") == "runner.phase")
                    else self.redact(item, key) for key, item in value.items()}
        if isinstance(value, (list, tuple)):
            return [self.redact(item) for item in value]
        return value

    def copy_stderr(self, source, target, state):
        # Preserve possible partial matches across reads, including newlines in a secret.
        with source, target.open("ab") as log:
            decode = codecs.getincrementaldecoder("utf-8")("replace")
            pending = ""
            while True:
                chunk = source.read1(16384)
                decoded = decode.decode(chunk, final=not chunk)
                state["_stderr_tail"] = (state.get("_stderr_tail", "") + decoded)[-2000:]
                pending += decoded
                if not chunk:
                    log.write(self.redact(pending).encode())
                    return
                end = len(pending) - self.overlap
                if end <= 0:
                    continue
                for match in self.pattern.finditer(pending):
                    if match.start() >= end:
                        break
                    end = max(end, match.end())
                log.write(self.redact(pending[:end]).encode())
                log.flush()
                pending = pending[end:]


def redact_output(value, field=None):
    redactor = _job_redactor.get()
    return redactor.redact(value, field) if redactor else value


def private_secret_file(path, value):
    with os.fdopen(os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), "wb") as stream:
        stream.write(value.encode("utf-8"))


def erase_secret_file(path):
    with suppress(FileNotFoundError):
        with os.fdopen(os.open(path, os.O_WRONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "wb") as stream:
            info = os.fstat(stream.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                raise ValueError("Unsafe secret file")
            remaining = info.st_size
            while remaining:
                remaining -= stream.write(bytes(min(remaining, 65536)))
            stream.flush()
            os.fsync(stream.fileno())
        path.unlink()


def cleanup_job_secrets(job_id):
    root = HOME / "secrets"
    if IS_WIN or not root.exists() or root.is_symlink():
        return
    directory = root / job_id
    if directory.is_symlink():
        raise ValueError("Unsafe secret directory")
    erase_secret_file(root / (job_id + ".json"))
    marker = directory / ".windows"
    if marker.exists():
        import agy_runner
        agy_runner.cleanup_secrets(job_id)
        marker.unlink(missing_ok=True)
    with suppress(FileNotFoundError):
        for entry in directory.iterdir():
            if SECRET_NAME.fullmatch(entry.name):
                erase_secret_file(entry)
        directory.rmdir()


def secret_cleanup_warning(job_id):
    try:
        cleanup_job_secrets(job_id)
    except Exception:  # Cleanup must never replace an executed job's terminal result.
        return {"secret_cleanup_error": "Credential cleanup failed. The next sweep will retry."}
    return {}


def sweep_secrets():
    root = HOME / "secrets"
    if IS_WIN or not root.is_dir() or root.is_symlink():
        return
    for path in root.iterdir():
        job_id = path.name.removesuffix(".json")
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]*", job_id):
            continue
        with suppress(OSError, ValueError, subprocess.SubprocessError):
            job = HOME / "jobs" / job_id
            pid = job / "worker.pid"
            if (job / "result.json").exists() or (
                    (pid.exists() or time.time() - path.lstat().st_mtime >= 4 * 3600) and recorded_pid(pid) is None):
                cleanup_job_secrets(job_id)


def load_job_secrets(task, job_id):
    directory = HOME / "secrets" / job_id
    package = directory.with_suffix(".json")
    with os.fdopen(os.open(package, os.O_RDONLY | os.O_NOFOLLOW), "rb") as handle:
        values = validate_secrets(json.load(handle))
    if not values:
        raise ValueError("Missing job credentials")
    erase_secret_file(package)
    directory.mkdir(mode=0o700)
    if task.engine == "gemini" and windows_agy(task.agy_command):
        (directory / ".windows").touch(mode=0o600)
        task._secret_env = values
    else:
        env = {**values, "DSH_SECRET_DIR": str(directory.absolute())}
        for name, value in values.items():
            path = directory / name
            private_secret_file(path, value)
            env["DSH_SECRET_FILE_" + name.removeprefix("DSH_SECRET_")] = str(path.absolute())
        task._secret_env = env
    return SecretRedactor(values.values())


def read_task_input(args, parser):
    prompt = read_prompt(strict=args.context_json)
    if args.context_json:
        try:
            envelope = json.loads(prompt)
            if not isinstance(envelope, dict) or set(envelope) - {"secrets"} != {"prompt", "context"}:
                raise ValueError("stdin must contain prompt and context")
            secrets = validate_secrets(envelope.pop("secrets", {}))
            if secrets:
                if IS_WIN or getattr(args, "command", "start") != "start":
                    raise ValueError("Secrets require WSL runner start")
                if SecretRedactor(secrets.values()).redact(envelope) != envelope:
                    raise ValueError("Secret value found in task prompt or context")
                args._secrets = secrets
            if not isinstance(envelope["prompt"], str) or not envelope["prompt"].strip():
                raise ValueError("prompt must be a nonempty string")
            args.context = task_context(envelope["context"])
            # JSON can carry an unpaired surrogate that UTF-8 cannot: neither prompt.txt nor Codex's stdin takes it.
            prompt = re.sub("[\ud800-\udfff]", "\ufffd", envelope["prompt"])
        except (ValueError, argparse.ArgumentTypeError) as e:
            parser.error("Invalid context envelope: " + str(e))
    return prompt


def job_identifier(value):
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]*", value):
        raise argparse.ArgumentTypeError("job_id must be a runner job identifier, not a path")
    return value


def job_directory(job_id):
    job_identifier(job_id)
    root = (HOME / "jobs").resolve()
    path = root / job_id
    if not path.resolve().is_relative_to(root):
        raise ValueError("job directory is outside runner jobs")
    return path


def task_record(job_dir):
    path = job_dir / ("write-lock.json" if job_dir.parent == HOME / "runs" else "args.json")
    if not path.exists():
        return {}
    task = json.loads(path.read_text("utf-8"))
    if not isinstance(task, dict):
        raise ValueError(f"{path.name} must be an object")
    if task.get("context") is not None:
        task_context(task["context"])
    return task


def job_repeat_guard(job_dir, *, blocking=True):
    # A damaged ledger must not prevent publishing another result, such as a cancellation or runner error.
    with suppress(OSError, ValueError, TypeError, KeyError):
        task = task_record(job_dir)
        if task.get("cwd"):
            return RepeatGuard(task["cwd"], task, job_dir).summary(blocking=blocking)
    return {"blocks": [], "standing": []}


def task_options(task):
    options = {"writable_roots": task.get("writable_roots"),
               "use_user_config": task.get("use_user_config", False), "effort": task.get("effort")}
    if task.get("has_secrets"):
        options["has_secrets"] = True
    options.update({key: task[key] for key in ("model", "service_tier") if task.get(key) is not None})
    routing = (task.get("context") or {}).get("routing") or {}
    if task.get("engine") == "planner" or (task.get("engine") == "codex" and
                                           (routing.get("planner_verify_parent") or routing.get("refusal_permit_at"))):
        options["engine"] = task["engine"]
    if task.get("engine") == "gemini":
        options.update(engine="gemini", model=task.get("model"))
        options.pop("service_tier", None)
        # agy keeps conversations under HOME, so a continuation must return to the same account directory.
        if task.get("agy_home"):
            options["agy_home"] = task["agy_home"]
    return options


def job_metadata(job_dir, task=None, finished_at=None, thread_id=None, *, conversation_id=None, agy_home=None, resolve=None):
    resolve = resolve or os.path.realpath
    task = task_record(job_dir) if task is None else task
    meta = {"context": task.get("context"), "sandbox": task.get("sandbox"), "scope": task.get("scope")}
    meta["task_options"] = task_options(task)
    if agy_home:
        meta["task_options"]["agy_home"] = agy_home
    if task.get("cwd"):
        meta["cwd"] = resolve(local_path(task["cwd"]))
        if task.get("scope"):
            meta.update(scope=task["scope"], scope_paths=[scope_path(meta["cwd"], s, resolve=resolve) for s in task["scope"]])
    gemini = task.get("engine") == "gemini"
    id_field = "conversation_id" if gemini else "thread_id"
    provider_id = conversation_id if gemini else thread_id
    if not provider_id and (gemini or task.get("sandbox") not in (None, "read-only")):
        provider_id = started_thread(job_dir / "events.jsonl", id_field, (agy_home or task.get("agy_home")) if gemini else None)
    meta[id_field] = provider_id or task.get("resume")
    args_file = job_dir / "args.json"
    if finished_at is not None and args_file.exists():
        meta["duration_s"] = round(max(0, finished_at - args_file.stat().st_mtime), 1)
    return meta


def valid_blockers(blockers):
    fields = {"id", "kind", "message", "question", "resolution"}
    return isinstance(blockers, list) and all(
        isinstance(b, dict) and set(b) == fields and all(isinstance(b[k], str) for k in fields) and
        b["id"].strip() and b["message"].strip() and
        b["kind"] in ("user_input", "task_conflict", "environment", "implementation", "model_refused") and
        (b["kind"] not in ("user_input", "task_conflict") or b["question"].strip())
        for b in blockers) and len({b["id"] for b in blockers}) == len(blockers)


def valid_report(report):
    fields = {"summary", "criteria", "files_changed", "deviations", "unresolved"}
    # items_obtained is optional: reports written before it existed stay valid.
    count = report.get("items_obtained") if isinstance(report, dict) else None
    if (not isinstance(report, dict) or not fields <= set(report) or set(report) - fields - {"blockers", "items_obtained"} or
            not isinstance(report["summary"], str) or not valid_blockers(report.get("blockers", [])) or
            not (count is None or (type(count) is int and count >= 0))):
        return False
    if any(not isinstance(report[k], list) or any(not isinstance(v, str) for v in report[k])
           for k in ("files_changed", "deviations", "unresolved")):
        return False
    return isinstance(report["criteria"], list) and all(
        isinstance(c, dict) and set(c) - {"severity"} == {"criterion", "status", "evidence"} and
        ("severity" not in c or (c["status"] == "not_met" and c["severity"] in ("substantive", "minor"))) and
        isinstance(c["criterion"], str) and isinstance(c["evidence"], str) and
        isinstance(c["status"], str) and c["status"] in ("met", "not_met", "blocked")
        for c in report["criteria"])


def outside_paths(scope_paths, paths):
    roots = [normalized_path(path).rstrip(os.sep) + os.sep for path in scope_paths]
    return [path for full, path in paths
            if not any(full == root.rstrip(os.sep) or full.startswith(root) for root in roots)]


def out_of_scope_paths(value):
    outside = list(value.get("out_of_scope") or [])
    if value.get("cwd") and value.get("scope_paths"):
        # Historical paths must not follow symlinks created after execution.
        paths = ((normalized_path(os.path.join(value["cwd"], local_path(_strip_remote_host_annotation(change["path"])))), change["path"])
                 for change in value.get("files_changed") or []
                 if isinstance(change, dict) and isinstance(change.get("path"), str))
        outside.extend(outside_paths(value["scope_paths"], paths))
    return list(dict.fromkeys(outside))


def minor_verification_issue(value, criterion):
    context = value.get("context")
    return (criterion.get("status") == "not_met" and criterion.get("severity") == "minor" and
            isinstance(context, dict) and bool(context.get("verification_of")) and
            not (context.get("routing") or {}).get("planner_verify_parent"))


def review_summary(value):
    status = "completed" if value.get("error_kind") == "schema_invalid" else value.get("status")
    if value.get("error_kind") in ("bridge_error", "unknown_job", "invalid_record") or value.get("status") == "monitor_failed":
        status = "unknown"
    report = value.get("structured")
    present = "structured" in value
    if status == "running":
        report_status = "pending"
    elif value.get("error_kind") == "schema_invalid":
        report_status = "invalid"
    elif not present:
        report_status = "missing"
    else:
        report_status = "valid" if valid_report(report) else "invalid"
    counts = {"met": 0, "not_met": 0, "blocked": 0}
    minor_count = 0
    if isinstance(report, dict) and isinstance(report.get("criteria"), list):
        for criterion in report["criteria"]:
            if isinstance(criterion, dict) and isinstance(criterion.get("status"), str) and criterion["status"] in counts:
                counts[criterion["status"]] += 1
                if minor_verification_issue(value, criterion):
                    minor_count += 1
    outside = bool(out_of_scope_paths(value))
    context = value.get("context")
    uncovered = (isinstance(context, dict) and isinstance(context.get("acceptance"), list) and
                 isinstance(report, dict) and isinstance(report.get("criteria"), list) and
                 len(context["acceptance"]) != len(report["criteria"]))
    flagged = (uncovered or status in ("failed", "cancelled", "unknown") or report_status in ("invalid", "missing") or
               counts["not_met"] > minor_count or counts["blocked"] or outside or
               bool(value.get("worktree_commit_error")) or bool(value.get("needs_manual_review")) or
               bool(value.get("unexpected_deletions")) or
               (isinstance(report, dict) and (report.get("unresolved") or report.get("deviations") or
                report.get("blockers"))))
    return {"execution_status": status, "report_status": report_status,
            "review_status": "pending" if status == "running" else "needs_attention" if flagged else "needs_verification",
            "criteria_counts": counts, **({"minor_count": minor_count} if minor_count else {})}


def blocking_summary(value):
    report = value.get("report") if "report" in value else value.get("structured")
    valid = valid_report(report)
    blockers = report.get("blockers", []) if valid else []
    verification = value.get("verification")
    verification = verification if isinstance(verification, dict) else {}
    status = value.get("verification_status") or verification.get("status")
    closed = status in ("verified", "report_accepted", "accepted_deviations")
    review_blockers = "blockers" in verification
    invalid_blockers = review_blockers and not valid_blockers(verification["blockers"])
    if closed or status == "needs_changes":
        blockers = []
    if review_blockers and not invalid_blockers and not closed:
        blockers = verification["blockers"]
    execution = ("unknown" if value.get("error_kind") in ("bridge_error", "unknown_job", "invalid_record") else
                 value.get("execution_status", value.get("status")))
    state, action = "clear", "verify"
    if execution == "running":
        state, action = "running", "wait"
    elif execution not in ("completed", "failed", "cancelled") or status in ("unknown", "invalid") or invalid_blockers:
        state, action = "unclassified", "inspect_report"
    elif closed:
        state, action = "clear", "done"
    elif value.get("error_kind") == "model_refused" or not valid or value.get("report_status") == "invalid":
        state, action = "unclassified", "inspect_report"
    elif any(b["kind"] in ("user_input", "task_conflict") for b in blockers):
        state, action = "needs_input", "ask_user"
    elif any(b["kind"] == "environment" for b in blockers):
        state, action = "waiting_environment", "wait_condition"
    elif blockers or status == "needs_changes":
        state, action = "needs_fix", "resume_fix"
    elif any(c["status"] == "blocked" for c in report["criteria"]):
        state, action = "unclassified", "inspect_report"
    elif any(c["status"] == "not_met" and not minor_verification_issue(value, c) for c in report["criteria"]):
        state, action = "needs_fix", "resume_fix"
    elif (execution != "completed" or report["unresolved"] or
          (isinstance(value.get("context"), dict) and isinstance(value["context"].get("acceptance"), list) and
           len(report["criteria"]) != len(value["context"]["acceptance"]))):
        state, action = "unclassified", "inspect_report"
    return {"state": state, "blockers": blockers,
            "questions": [{"id": b["id"], "question": b["question"]} for b in blockers
                          if b["kind"] in ("user_input", "task_conflict")],
            "next_action": action}


def refusal_snapshot(value):
    # Keep this projection in sync with decisionSnapshot in index.mjs. Missing JS array elements serialize as null.
    context = value["context"]
    report = value.get("structured") or value.get("report") or {}
    fields = [value.get(k) for k in ("job_id", "started_at", "finished_at", "attempt", "thread_id", "conversation_id")]
    fields.extend([context["acceptance"], context.get("must_verify"), report.get("criteria"), report.get("deviations"),
                   value.get("out_of_scope") or [], context["owner"], context["task"],
                   (context.get("routing") or {}).get("intent_id"), value.get("refusal_scope"), value.get("refusal"),
                   value.get("worktree_commit"), value.get("files_changed"), report.get("blockers")])
    fields = [int(n) if isinstance(n, float) and n.is_integer() else n for n in fields]
    return hashlib.sha256(json.dumps(fields, ensure_ascii=False, separators=(",", ":")).encode()).hexdigest()


def check_host_grant(action, payload, *, consume=False):
    """The key lives in the host-controlled runner state, never in the request or job."""
    grant = payload.get("host_grant")
    if (not isinstance(grant, dict) or not isinstance(grant.get("id"), str) or
            not re.fullmatch(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", grant["id"]) or
            type(grant.get("expires")) is not int or grant["expires"] <= time.time() * 1000 or
            not isinstance(grant.get("mac"), str) or not re.fullmatch("[0-9a-f]{64}", grant["mac"])):
        raise ValueError("missing or expired host grant")
    key_file = HOME / "host-grants" / grant["id"]
    try:
        if first_link(key_file) or first_link(HOME / "jobs") or key_file.stat().st_nlink != 1:
            raise ValueError("invalid host grant file")
        key = key_file.read_bytes()
        body = {k: v for k, v in payload.items() if k != "host_grant"}
        text = json.dumps([action, grant["expires"], body], ensure_ascii=False, separators=(",", ":"))
        if len(key) != 32 or not hmac.compare_digest(hmac.digest(key, text.encode(), "sha256").hex(), grant["mac"]):
            raise ValueError("invalid host grant signature")
        if consume:
            key_file.unlink()
    except OSError as error:
        raise ValueError("host grant revoked or unavailable") from error
    return True


def confirm_planner_commit(request):
    """Require a live host decision for this grant before publishing the prepared ref."""
    check_host_grant("start-planner-patch", request)
    key = HOME / "host-grants" / request["host_grant"]["id"]
    pending = key.with_suffix(".check")
    approved = key.with_suffix(".approved")
    deadline = time.monotonic() + 10
    pending.touch(exist_ok=False)
    try:
        while not approved.exists():
            if not key.exists() or time.monotonic() >= deadline:
                raise ValueError("planner commit authorization revoked or unavailable")
            time.sleep(0.025)
        return check_host_grant("start-planner-patch", request, consume=True)
    finally:
        pending.unlink(missing_ok=True)
        approved.unlink(missing_ok=True)


def check_refusal_confirmation(value, confirmation):
    owner = value["context"]["owner"]
    if (not isinstance(confirmation, dict) or not owner or confirmation.get("owner") != owner or
            confirmation.get("job_id") != value["job_id"] or
            not isinstance(confirmation.get("event_id"), str) or not re.fullmatch("[0-9a-f]{64}", confirmation["event_id"]) or
            confirmation.get("snapshot") != refusal_snapshot(value) or
            type(confirmation.get("event_at")) not in (int, float) or
            not max(value["finished_at"], (value.get("verification") or {}).get("time", 0)) < confirmation["event_at"] <= time.time()):
        raise ValueError("refusal requires the original owner's post-job confirmation for this exact snapshot")
    reservation = job_directory(value["job_id"]) / "planner-child.json"
    delivery = confirmation.get("delivery")
    if not reservation.exists() and delivery is None:
        return
    record = json.loads(reservation.read_text("utf-8"))
    if (not isinstance(delivery, dict) or record.get("owner") != owner or delivery.get("child_id") != record["job_id"]
            or (delivery.get("report_accepted") is not True and not isinstance(delivery.get("verification_id"), str))):
        raise ValueError("refusal confirmation must identify the reserved planner child and its verification")
    child = job_status(record["job_id"])
    expected = (planner_paused_delivery(value, child) if delivery.get("report_accepted") is True
                else planner_delivery(value, child))
    if delivery != expected or not expected["verified_at"] < confirmation["event_at"]:
        raise ValueError("refusal confirmation does not match the independent verification")


def planner_check(parent, child):
    owner = parent["context"]["owner"]
    checks = matching_jobs(argparse.Namespace(command="list", owner=owner, verification_of=child["job_id"],
                                             needs_attention=False, cwd=None, status=None, job_id=None))
    if not checks:
        raise ValueError("planner child requires independent verification")
    check = job_status(checks[0]["job_id"])
    commit = child.get("worktree_commit")
    if (child["status"] != "completed" or not commit or child.get("worktree_head") != commit or
            child["context"]["owner"] != owner or child["context"]["routing"].get("planner_parent_job_id") != parent["job_id"] or
            check["context"].get("owner") != owner or check["context"].get("verification_of") != child["job_id"] or
            check["context"].get("write") is not False or check["context"]["routing"].get("planner_verify_parent") != parent["job_id"] or
            check["context"]["routing"].get("intent_id") != child["context"]["routing"]["intent_id"] or
            check["context"]["routing"].get("worktree_verify_commit") != commit or
            check["task_options"].get("engine") != "codex" or check["task_options"].get("model") != "codex/gpt-6.3-astra" or
            check["status"] not in ("completed", "failed") or not child["finished_at"] < check["finished_at"]):
        raise ValueError("planner check must belong to this commit and session")
    return check


def planner_delivery(parent, child):
    check = planner_check(parent, child)
    report = check.get("structured")
    if (not check.get("verification_version") or verification_version(child) != check["verification_version"] or
            check["status"] != "completed" or check.get("verification_integrity") or check.get("refusal_scope") or
            check.get("error_kind") or check.get("files_changed_total") or check.get("files_changed") or
            not valid_report(report) or report.get("blockers") or report["deviations"] or report["unresolved"] or report["files_changed"] or
            [row["criterion"] for row in report["criteria"]] != check["context"]["acceptance"] or
            any(row["status"] != "met" or not row["evidence"].strip() for row in report["criteria"])):
        raise ValueError("planner delivery requires a passing independent verification of this commit")
    return {"child_id": child["job_id"], "commit": child["worktree_commit"], "verification_id": check["job_id"],
            "verification_version": check["verification_version"], "verified_at": check["finished_at"]}


def planner_paused_delivery(parent, child):
    owner = parent["context"]["owner"]
    commit = child.get("worktree_commit")
    report = child.get("structured")
    routing = (child.get("context") or {}).get("routing") or {}
    parent_routing = (parent.get("context") or {}).get("routing") or {}
    if (child.get("status") != "completed" or not commit or child.get("worktree_head") != commit or
            child.get("worktree_commit_error") or child.get("needs_manual_review") or
            (child.get("context") or {}).get("owner") != owner or
            (child.get("task_options") or {}).get("engine") != "planner" or
            routing.get("planner_parent_job_id") != parent["job_id"] or
            routing.get("intent_id") != parent_routing.get("intent_id") or
            type(child.get("finished_at")) not in (int, float) or
            not valid_report(report) or report.get("blockers") or report["deviations"] or report["unresolved"] or
            [row["criterion"] for row in report["criteria"]] != child["context"]["acceptance"] or
            any(row["status"] != "met" or not row["evidence"].strip() for row in report["criteria"])):
        raise ValueError("paused planner delivery requires a completed child with a valid all-met execution report")
    return {"child_id": child["job_id"], "commit": commit, "report_accepted": True,
            "verified_at": child["finished_at"]}


def refusal_evidence_valid(value):
    refusal = value.get("refusal") if isinstance(value.get("refusal"), dict) else {}
    scope_name = value.get("refusal_scope")
    has_evidence = any(isinstance(text, str) and text.strip()
                       for text in (refusal.get("excerpt"), refusal.get("matched"), value.get("error")))
    scope_ok = scope_name in ("full", "filtered", "partial") or (scope_name is None and has_evidence)
    return scope_ok and has_evidence


def direct_refusal_eligible(value):
    context = value.get("context") or {}
    return bool(
        value.get("status") == "failed" and value.get("error_kind") == "model_refused" and
        (value.get("task_options") or {}).get("engine") == "gemini" and
        context.get("owner") and not context.get("verification_of") and
        refusal_evidence_valid(value)
    )


REWORK_PERMIT = "rework_exhausted"
# A finished Gemini job that is stuck without a verifiable delivery, or on the same outcome twice: the planner takes it over.
STALL_PERMIT = "stalled"


def rework_failure_check(value, check_id):
    """The named check must be a finished, owned verification of this job that still reports substantive or blocked items."""
    if not isinstance(check_id, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]*", check_id):
        return None
    try:
        check = job_status(check_id)
        context = check.get("context") or {}
        report = check.get("structured")
        if (check.get("status") != "completed" or check.get("report_status") != "valid" or check.get("error_kind") or
                task_record(job_directory(check_id)).get("context") != context or
                context.get("owner") != (value.get("context") or {}).get("owner") or
                context.get("verification_of") != value.get("job_id") or context.get("write") is not False or
                (context.get("routing") or {}).get("planner_verify_parent") or
                (context.get("routing") or {}).get("refusal_permit_at") or
                type(check.get("finished_at")) not in (int, float) or
                type(value.get("finished_at")) not in (int, float) or not value["finished_at"] < check["finished_at"] or
                not valid_report(report)):
            return None
    except (OSError, ValueError, TypeError, KeyError):
        return None
    failed = report.get("blockers") or any(
        row["status"] == "blocked" or (row["status"] == "not_met" and row.get("severity") != "minor")
        for row in report["criteria"])
    return check if failed else None


def direct_rework_eligible(value, check_id):
    context = value.get("context") or {}
    routing = context.get("routing") or {}
    return bool(
        context.get("owner") and not context.get("verification_of") and
        value.get("error_kind") != "model_refused" and
        (value.get("task_options") or {}).get("engine") == "gemini" and
        not routing.get("planner_parent_job_id") and not context.get("planner_parent_job_id") and
        value.get("status") in ("completed", "failed") and
        value.get("verification_status") in ("unreviewed", "needs_changes") and
        rework_failure_check(value, check_id)
    )


def direct_stall_eligible(value):
    context = value.get("context") or {}
    routing = context.get("routing") or {}
    report = value.get("structured")
    unmet = (not valid_report(report) or report.get("blockers") or
             any(row["status"] != "met" for row in report["criteria"]) or
             value.get("verification_status") == "needs_changes")
    return bool(
        context.get("owner") and not context.get("verification_of") and
        value.get("error_kind") != "model_refused" and
        (value.get("task_options") or {}).get("engine") == "gemini" and
        not routing.get("planner_parent_job_id") and not context.get("planner_parent_job_id") and
        value.get("status") in ("completed", "failed") and
        value.get("verification_status") in ("unreviewed", "needs_changes") and unmet
    )


def permit_eligible(value, permit):
    if permit.get("kind") == REWORK_PERMIT:
        return direct_rework_eligible(value, permit.get("verification_id"))
    if permit.get("kind") == STALL_PERMIT:
        return direct_stall_eligible(value)
    return direct_refusal_eligible(value)


MAX_PERMIT_LIFETIME_HOURS = 720


def read_refusal_permit(job_dir, value):
    permit_path = job_dir / "refusal-permit.json"
    try:
        if not permit_path.exists() or first_link(permit_path):
            return None
        if not permit_path.resolve().is_relative_to(job_dir.resolve()):
            return None
        record = json.loads(permit_path.read_text("utf-8"))
        context = value.get("context") or {}
        owner = context.get("owner")
        if (not isinstance(record, dict) or record.get("job_id") != value.get("job_id") or
                not owner or record.get("owner") != owner or record.get("session") != owner or
                type(record.get("issued_ms")) is not int):
            return None
        if record.get("snapshot") != refusal_snapshot(value):
            return None
        # The kind follows the job itself: a refused job only carries a refusal permit, any other job only a direct (rework or stall) permit.
        kind = record.get("kind")
        if kind is None:
            valid = value.get("error_kind") == "model_refused"
        else:
            valid = (kind in (REWORK_PERMIT, STALL_PERMIT) and value.get("error_kind") != "model_refused" and
                     (kind == REWORK_PERMIT) == isinstance(record.get("verification_id"), str))
        if not valid:
            return None
        lifetime_s = record.get("lifetime_s")
        if lifetime_s is not None and (
                type(lifetime_s) not in (int, float) or not isfinite(lifetime_s) or
                not (0 < lifetime_s <= MAX_PERMIT_LIFETIME_HOURS * 3600)):
            return None
    except (OSError, ValueError, TypeError, KeyError):
        return None
    permit = {
        "job_id": record["job_id"],
        "owner": record["owner"],
        "session": record["session"],
        "issued_ms": record["issued_ms"],
        "snapshot": record["snapshot"],
    }
    if lifetime_s is not None:
        permit["lifetime_s"] = int(round(lifetime_s))
    if kind:
        permit["kind"] = kind
    if kind == REWORK_PERMIT:
        permit["verification_id"] = record["verification_id"]
    return permit


def issue_refusal_permit(job_id, payload):
    if not isinstance(payload, dict):
        raise ValueError("invalid refusal permit payload")
    job_dir = job_directory(job_id)
    if not job_dir.is_dir():
        raise ValueError("unknown job")
    with _review_guard(job_dir, blocking=True), acquire_file_lock(job_dir / "planner-child.lock", blocking=True):
        check_host_grant("refusal-permit", payload, consume=True)
        value = job_status(job_id)
        context = value.get("context") or {}
        owner = context.get("owner")
        kind = payload.get("kind")
        check_id = payload.get("verification_id")
        lifetime_hours = payload.get("lifetime_hours")
        lifetime_s = None
        if lifetime_hours is not None:
            if (type(lifetime_hours) not in (int, float) or not isfinite(lifetime_hours) or
                    not (0 < lifetime_hours <= MAX_PERMIT_LIFETIME_HOURS)):
                raise ValueError("invalid refusal permit lifetime_hours")
            lifetime_s = int(round(lifetime_hours * 3600))
        if kind == REWORK_PERMIT:
            eligible = direct_rework_eligible(value, check_id) and latest_plain_verification(value) == check_id
        elif kind == STALL_PERMIT:
            eligible = check_id is None and direct_stall_eligible(value)
        else:
            eligible = kind is None and check_id is None and direct_refusal_eligible(value)
        if (not eligible or value.get("verification_status") not in ("unreviewed", "needs_changes") or
                (job_dir / "planner-child.json").exists() or not owner or
                payload.get("owner") != owner or payload.get("session") != owner):
            raise ValueError("job is not eligible for a refusal permit")
        permit_path = job_dir / "refusal-permit.json"
        if first_link(permit_path) or not permit_path.resolve().is_relative_to(job_dir.resolve()):
            raise ValueError("refusal permit path is invalid")
        if permit_path.exists():
            existing = read_refusal_permit(job_dir, value)
            if not existing:
                raise ValueError("existing refusal permit is invalid")
            if payload.get("renew") is not True or existing.get("kind") != kind or existing.get("verification_id") != check_id:
                return {"status": "completed", "permit": existing, "existing": True}
            renewed_ms = max(int(time.time() * 1000), existing["issued_ms"])
            record = {**existing, "issued_ms": renewed_ms}
            if lifetime_s is not None:
                record["lifetime_s"] = lifetime_s
            tmp = job_dir / "refusal-permit.json.tmp"
            if first_link(tmp) or not tmp.resolve().is_relative_to(job_dir.resolve()):
                raise ValueError("refusal permit temporary file is invalid")
            tmp.write_text(json.dumps(record, ensure_ascii=False), "utf-8")
            os.replace(tmp, permit_path)
            return {"status": "completed", "permit": record, "existing": False, "renewed": True}
        finished = value.get("finished_at")
        if type(finished) not in (int, float) or not isfinite(finished):
            raise ValueError("refused job lacks a valid finished_at timestamp")
        issued_ms = max(int(time.time() * 1000), ceil(finished * 1000))
        record = {
            "job_id": job_id,
            "owner": owner,
            "session": owner,
            "issued_ms": issued_ms,
            "snapshot": refusal_snapshot(value),
        }
        if lifetime_s is not None:
            record["lifetime_s"] = lifetime_s
        if kind == REWORK_PERMIT:
            record.update(kind=kind, verification_id=check_id)
        elif kind == STALL_PERMIT:
            record["kind"] = kind
        tmp = job_dir / "refusal-permit.json.tmp"
        if first_link(tmp) or not tmp.resolve().is_relative_to(job_dir.resolve()):
            raise ValueError("refusal permit temporary file is invalid")
        tmp.write_text(json.dumps(record, ensure_ascii=False), "utf-8")
        os.replace(tmp, permit_path)
        return {"status": "completed", "permit": record, "existing": False}


def latest_plain_verification(value):
    """The most recently finished verification of this job that was not run under a permit."""
    owner = (value.get("context") or {}).get("owner")
    checks = matching_jobs(argparse.Namespace(command="list", owner=owner, verification_of=value["job_id"],
                                             needs_attention=False, cwd=None, status=None, job_id=None))
    finished = [c for c in checks if c.get("status") == "completed" and type(c.get("finished_at")) in (int, float) and
                not ((c.get("context") or {}).get("routing") or c.get("context") or {}).get("refusal_permit_at")]
    return max(finished, key=lambda c: c["finished_at"])["job_id"] if finished else None


def permit_criteria_match(rows, acceptance):
    # Mirror permitFindings: only a bound Astra check can use positional wording.
    if not rows or len(rows) != len(acceptance):
        return False
    prefix = re.compile(r"^(?:第\s*)?\(?([0-9]+)\s*(?:条|[.):、])")

    def label(text):
        return prefix.sub("", unicodedata.normalize("NFKC", text).strip(), count=1).strip()

    originals = [label(text) for text in acceptance]
    seen = set()
    for index, row in enumerate(rows):
        text = unicodedata.normalize("NFKC", row["criterion"]).strip()
        key = label(row["criterion"])
        if not key or key in seen or not row["evidence"].strip():
            return False
        seen.add(key)
        anchor = f"【{acceptance[index]}】"
        evidence = row["evidence"].strip()
        quoted = evidence.startswith(anchor)
        if quoted:
            if not evidence[len(anchor):].strip():
                return False
        elif any(evidence.startswith(f"【{original}】") for original in acceptance):
            return False
        if row["criterion"] != acceptance[index]:
            number = prefix.match(text)
            if number and number[1].lstrip("0") != str(index + 1):
                return False
            if key != originals[index] and key in originals:
                return False
            # A free paraphrase needs the original in the evidence, not just a matching row count.
            if key != originals[index] and not quoted:
                return False
    return True


def check_direct_resolution(value, review, resolution):
    job_id = value["job_id"]
    owner = value["context"]["owner"]
    permit = read_refusal_permit(job_directory(job_id), value)
    if not permit or permit["owner"] != owner or permit.get("session") != owner:
        raise ValueError("missing or mismatched refusal permit")
    issued = permit["issued_ms"]
    lifetime_s = permit.get("lifetime_s") or 4 * 3600
    outcome = resolution["outcome"]
    if (resolution.get("issued_ms") != issued or
            not permit_eligible(value, permit) or value.get("verification_status") not in ("unreviewed", "needs_changes") or
            (job_directory(job_id) / "planner-child.json").exists() or type(issued) is not int or
            not value["finished_at"] <= issued / 1000 <= time.time() < issued / 1000 + lifetime_s or
            not review["notes"].strip()):
        raise ValueError("invalid or expired refusal permit")
    criteria = sorted(review["criteria"], key=lambda row: row["index"])
    if outcome == "direct_abandoned":
        if (not isinstance(resolution.get("reason"), str) or not resolution["reason"].strip() or
                resolution["reason"] not in review["notes"] or
                any(row["status"] != "blocked" for row in criteria)):
            raise ValueError("abandonment must record the unresolved delivery and reason")
        return
    if outcome == "direct_delivered" and resolution.get("report_accepted") is True:
        if (resolution.get("verification_ids") or
                "未核验（核验已暂停）" not in review["notes"] or
                any(row["status"] != "met" or not row["evidence"].strip() for row in criteria)):
            raise ValueError("paused direct delivery requires all original criteria met and verification pause notice")
        return
    if outcome == "direct_verifier_refused":
        check_ids = resolution.get("verification_ids")
        if (not isinstance(check_ids, list) or len(check_ids) != 1 or
                not isinstance(check_ids[0], str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]*", check_ids[0]) or
                not isinstance(resolution.get("reason"), str) or not resolution["reason"].strip() or
                resolution["reason"] not in review["notes"] or
                any(row["status"] != "blocked" for row in criteria)):
            raise ValueError("verifier refusal must record the refused Astra check, reason and blocked criteria")
        checks = matching_jobs(argparse.Namespace(command="list", owner=owner, verification_of=job_id,
                                                 needs_attention=False, cwd=None, status=None, job_id=None))
        if not checks or checks[0]["job_id"] != check_ids[0]:
            raise ValueError("verifier refusal requires the latest verification of this refusal")
        check = job_status(check_ids[0])
        context = check.get("context") or {}
        if (task_record(job_directory(check_ids[0])).get("context") != context or
                context.get("owner") != owner or context.get("verification_of") != job_id or
                context.get("write") is not False or context.get("acceptance") != value["context"]["acceptance"] or
                (context.get("routing") or {}).get("refusal_permit_at") != issued or
                check.get("cwd") != value.get("cwd") or check["task_options"].get("engine") != "codex" or
                check["task_options"].get("model") != "codex/gpt-6.3-astra" or
                type(check.get("started_at")) not in (int, float) or
                not issued / 1000 < check["started_at"] <= time.time() or
                not (check.get("error_kind") == "model_refused" or check.get("refusal_scope"))):
            raise ValueError("verifier refusal check does not match a refused Astra verification for this permit")
        return

    check_ids = resolution.get("verification_ids")
    if (not isinstance(check_ids, list) or not check_ids or
            not all(isinstance(i, str) and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]*", i) for i in check_ids)):
        raise ValueError("missing direct verification")
    checks = matching_jobs(argparse.Namespace(command="list", owner=owner, verification_of=job_id,
                                             needs_attention=False, cwd=None, status=None, job_id=None))
    if not checks or checks[0]["job_id"] != check_ids[-1]:
        raise ValueError("direct review requires the latest verification of this refusal")
    previous = issued / 1000
    roots = (value.get("task_options") or {}).get("writable_roots") or []
    for check_id in check_ids:
        check = job_status(check_id)
        context = check.get("context") or {}
        report = check.get("structured")
        if (check.get("status") != "completed" or check.get("report_status") != "valid" or
                task_record(job_directory(check_id)).get("context") != context or
                context.get("owner") != owner or context.get("verification_of") != job_id or
                context.get("write") is not False or context.get("acceptance") != value["context"]["acceptance"] or
                (context.get("routing") or {}).get("refusal_permit_at") != issued or
                (roots and context["routing"].get("refusal_writable_roots") != roots) or
                check.get("cwd") != value.get("cwd") or check["task_options"].get("engine") != "codex" or
                check["task_options"].get("model") != "codex/gpt-6.3-astra" or
                type(check.get("started_at")) not in (int, float) or type(check.get("finished_at")) not in (int, float) or
                not previous < check["started_at"] <= check["finished_at"] <= time.time() or
                check.get("verification_integrity") or check.get("error_kind") or check.get("refusal_scope") or
                check.get("files_changed_total") or check.get("files_changed") or not valid_report(report) or
                report["files_changed"] or not permit_criteria_match(report["criteria"], context["acceptance"])):
            raise ValueError("direct verification does not match the original refusal and owner")
        previous = check["finished_at"]
        passed = not (report.get("blockers") or report["deviations"] or report["unresolved"]) and all(
            row["status"] == "met" for row in report["criteria"])
        if outcome == "direct_exhausted":
            takeover = permit.get("kind") in (REWORK_PERMIT, STALL_PERMIT)
            if passed or (not takeover and not any(
                    row["status"] == "not_met" and row.get("severity") != "minor" for row in report["criteria"])):
                raise ValueError("rework requires unresolved verification findings")
    if outcome == "direct_delivered":
        if len(check_ids) != 1 or not passed:
            raise ValueError("direct delivery requires all original criteria met")
    elif type(resolution.get("max_rework")) is not int or not 0 < resolution["max_rework"] < len(check_ids):
        raise ValueError("direct rework limit has not been reached")
    for row, finding in zip(criteria, report["criteria"]):
        if row["status"] != finding["status"] or row["evidence"] != finding["evidence"]:
            raise ValueError("direct review must preserve the verification findings")


def check_planner_resolution(value, review, resolution):
    owner = value["context"]["owner"]
    job_id = value["job_id"]
    if (not isinstance(resolution, dict) or resolution.get("job_id") != job_id or
            resolution.get("snapshot") != refusal_snapshot(value)):
        raise ValueError("planner review must match the original refusal")
    if resolution.get("outcome") in ("direct_delivered", "direct_exhausted", "direct_abandoned", "direct_verifier_refused"):
        return check_direct_resolution(value, review, resolution)
    if value.get("error_kind") != "model_refused":
        raise ValueError("only a refused job can be closed by a planner delivery")
    planner_parent(job_id, owner, "model_refused")
    reservation = job_directory(job_id) / "planner-child.json"
    outcome = resolution.get("outcome")
    if outcome != "delivered" and (not review["notes"].strip() or any(
            row["status"] == "met" or not row.get("accepted") for row in review["criteria"])):
        raise ValueError("a delivery gap must record the unmet criteria and reason")
    if not reservation.exists():
        if outcome == "empty" and not resolution.get("child_id"):
            return
        raise ValueError("missing reserved planner child")
    record = json.loads(reservation.read_text("utf-8"))
    child = job_status(record["job_id"])
    if (record["owner"] != owner or child["context"]["owner"] != owner or
            child["task_options"].get("engine") != "planner" or
            child["context"]["routing"].get("planner_parent_job_id") != job_id):
        raise ValueError("planner review requires the reserved child")
    if outcome == "delivered":
        delivery = resolution.get("delivery")
        if isinstance(delivery, dict) and delivery.get("report_accepted") is True:
            if (child["verification_status"] == "report_accepted" and
                    "未核验（核验已暂停）" in review["notes"] and
                    delivery == planner_paused_delivery(value, child) and
                    all(row["status"] == "met" for row in review["criteria"])):
                return
        elif (child["verification_status"] == "verified" and delivery == planner_delivery(value, child)
                and all(row["status"] == "met" for row in review["criteria"])):
            return
    elif resolution.get("child_id") == child["job_id"] and child["verification_status"] not in ("verified", "report_accepted"):
        if outcome == "child_failed" and child["status"] == "failed":
            return
        if outcome == "verification_failed":
            check = planner_check(value, child)
            report = check.get("structured")
            if check["job_id"] == resolution.get("verification_id") and (
                    check["status"] == "failed" or check.get("error_kind") == "model_refused" or
                    check.get("refusal_scope") or (valid_report(report) and (
                        report.get("blockers") or report["unresolved"] or report["deviations"] or
                        any(row["status"] != "met" for row in report["criteria"])))):
                return
    raise ValueError("planner review does not match the current delivery outcome")


def validate_review(review, value, submitting=False):
    fields = {"status", "criteria", "notes", "accepted_deviations"}
    optional = {"blockers", "report_rows", "verify_fallback_reads"} | VERIFY_FALLBACK_FIELDS
    if (not isinstance(review, dict) or not fields <= set(review) or set(review) - fields - optional or
            not isinstance(review["status"], str) or
            review["status"] not in ("verified", "report_accepted", "needs_changes", "accepted_deviations") or
            not isinstance(review["notes"], str) or not valid_blockers(review.get("blockers", []))):
        raise ValueError("Invalid review fields, status, notes or blockers")
    if any(key.startswith("verify_fallback_") for key in review):
        if (not isinstance(review.get("verify_fallback_from"), str) or
                not isinstance(review.get("verify_fallback_target"), str) or
                review.get("verify_fallback_reason") not in VERIFY_FALLBACK_REASONS or
                not valid_fallback_history(review.get("verify_fallback_history")) or
                not isinstance(review.get("verify_fallback_attempted"), list) or
                not all(isinstance(item, str) for item in review["verify_fallback_attempted"]) or
                not isinstance(review.get("verify_fallback_reads", []), list) or
                not all(isinstance(path, str) and path.strip() for path in review.get("verify_fallback_reads", []))):
            raise ValueError("Invalid verification fallback audit fields")
    if submitting and value.get("error_kind") == "model_refused":
        if review["status"] not in ("needs_changes", "accepted_deviations"):
            raise ValueError("A model refusal cannot be verified or accepted as a completed report")
    report = value.get("structured")
    context = value.get("context")
    if review["status"] == "report_accepted" and (
            not valid_report(report) or "未核验（核验已暂停）" not in review["notes"]):
        raise ValueError("Report-only acceptance requires an execution report and a verification pause notice")
    acceptance = context["acceptance"] if isinstance(context, dict) else (
        report["criteria"] if valid_report(report) else None)
    if acceptance is None:
        raise ValueError("Review requires context acceptance or a valid legacy report")

    def valid_owner_only(entry):
        return "owner_only" not in entry or ("accepted" in entry and entry["owner_only"] in OWNER_ONLY_REASONS)

    def valid_historical_gap(entry):
        return "historical_gap" not in entry or (
            entry["historical_gap"] in ("missing_snapshot", "historical_redaction", "historical_runtime_record") and
            "accepted" in entry and "owner_only" not in entry and
            entry.get("index") not in (context or {}).get("must_verify", []))

    criteria = review["criteria"]
    if not isinstance(criteria, list):
        raise ValueError("review.criteria must be an array")
    indexes = []
    for criterion in criteria:
        # "accepted" (optional) records an open criterion that accepted_deviations accepts although it is not met.
        if (not isinstance(criterion, dict) or not {"index", "status", "evidence"} <= set(criterion) or
                set(criterion) - {"index", "status", "evidence", "accepted", "owner_only", "historical_gap"} or
                not valid_owner_only(criterion) or not valid_historical_gap(criterion) or
                type(criterion["index"]) is not int or
                not isinstance(criterion["status"], str) or criterion["status"] not in ("met", "not_met", "blocked") or
                not isinstance(criterion["evidence"], str) or not criterion["evidence"].strip() or
                ("accepted" in criterion and (criterion["status"] == "met" or
                                              (review["status"] != "accepted_deviations" and "historical_gap" not in criterion) or
                                              not isinstance(criterion["accepted"], str) or not criterion["accepted"].strip()))):
            raise ValueError("Review criteria require valid 1-based indexes, status and nonempty evidence; "
                             "accepted is only for a not_met/blocked criterion of an accepted_deviations review; owner_only requires valid reason and accepted")
        indexes.append(criterion["index"])
    # "report_rows" (optional): report rows flagged not_met/blocked that match no acceptance criterion
    # (the report has a different number of rows); same status, evidence and "accepted" rules as criteria.
    rows = review.get("report_rows", [])
    row_count = len(report["criteria"]) if valid_report(report) else 0
    if (not isinstance(rows, list) or any(
            not isinstance(r, dict) or not {"row", "status", "evidence"} <= set(r) or
            set(r) - {"row", "status", "evidence", "accepted", "owner_only", "historical_gap"} or
            not valid_owner_only(r) or not valid_historical_gap(r) or
            type(r["row"]) is not int or not 1 <= r["row"] <= row_count or
            not isinstance(r["status"], str) or r["status"] not in ("met", "not_met", "blocked") or
            not isinstance(r["evidence"], str) or not r["evidence"].strip() or
            ("accepted" in r and (r["status"] == "met" or (review["status"] != "accepted_deviations" and "historical_gap" not in r) or
                                  not isinstance(r["accepted"], str) or not r["accepted"].strip()))
            for r in rows) or len({r["row"] for r in rows}) != len(rows)):
        raise ValueError("report_rows entries require a unique report row number, status and nonempty evidence; "
                         "accepted is only for a not_met/blocked row of an accepted_deviations review; owner_only requires valid reason and accepted")
    if sorted(indexes) != list(range(1, len(acceptance) + 1)):
        counts = Counter(indexes)
        expected = set(range(1, len(acceptance) + 1))
        missing = sorted(expected - counts.keys())
        missing_criteria = {i: (acceptance[i - 1]["criterion"] if isinstance(acceptance[i - 1], dict)
                                else acceptance[i - 1])[:60] for i in missing}
        raise ValueError("Review must cover every acceptance criterion exactly once"
                         f"; acceptance_count={len(acceptance)}, out_of_range={sorted(counts.keys() - expected)}, "
                         f"duplicates={sorted(i for i, count in counts.items() if count > 1)}, "
                         f"missing={missing}, missing_criteria={missing_criteria}")
    reported = report.get("deviations", []) if isinstance(report, dict) else []
    if not isinstance(reported, list) or any(not isinstance(d, str) for d in reported):
        raise ValueError("Reported deviations cannot be indexed")
    outside = out_of_scope_paths(value)
    expected = {("reported", i + 1) for i in range(len(reported))} | {("scope", i + 1) for i in range(len(outside))}
    acknowledged = set()
    if not isinstance(review["accepted_deviations"], list):
        raise ValueError("accepted_deviations must be an array")
    submitted = {(d["kind"], d["index"]) for d in review["accepted_deviations"]
                 if isinstance(d, dict) and isinstance(d.get("kind"), str) and type(d.get("index")) is int}
    deviation_hint = (f"; allowed={sorted(expected)}, missing={sorted(expected - submitted)}, "
                      f"extra={sorted(submitted - expected)}")
    for deviation in review["accepted_deviations"]:
        if (not isinstance(deviation, dict) or set(deviation) != {"kind", "index", "evidence"} or
                not isinstance(deviation["kind"], str) or type(deviation["index"]) is not int or
                (deviation["kind"], deviation["index"]) not in expected or
                not isinstance(deviation["evidence"], str) or not deviation["evidence"].strip() or
                (deviation["kind"], deviation["index"]) in acknowledged):
            raise ValueError("Deviation acknowledgements require real unique indexes and nonempty evidence" + deviation_hint)
        acknowledged.add((deviation["kind"], deviation["index"]))
    if review["status"] != "needs_changes":
        if (any(c["status"] != "met" and "accepted" not in c for c in criteria + rows) or acknowledged != expected or review.get("blockers")):
            raise ValueError("Passing review requires all criteria met, all deviations acknowledged and no active blockers" + deviation_hint)
    # Only new submissions: older stored reviews may already hold this contradiction and must stay readable.
    elif submitting and all(c["status"] == "met" or c.get("historical_gap") for c in criteria + rows) and not review.get("blockers") and not expected:
        raise ValueError("所有验收项都 met 且无阻塞/偏差时不能记 needs_changes；"
                         "被审对象（正文、产品）的缺陷写进 notes 或结论，审计任务本身记 verified；"
                         "若确有执行缺口，把对应 criterion 标 not_met 或加 blocker 并给出证据。")
    return review


def read_reviews(job_dir, value):
    path = job_dir / "reviews.json"
    if not path.resolve().is_relative_to(job_dir.resolve()):
        raise ValueError("reviews artifact is outside job directory")
    if not path.exists():
        return {"history": [], "latest": None}
    data = json.loads(path.read_text("utf-8"))
    if (not isinstance(data, dict) or set(data) != {"history", "latest"} or
            not isinstance(data["history"], list) or not data["history"] or data["latest"] != data["history"][-1]):
        raise ValueError("Invalid review history/latest")
    for entry in data["history"]:
        if (not isinstance(entry, dict) or not {"reviewer", "time"} <= set(entry) or
                not isinstance(entry["reviewer"], str) or not entry["reviewer"].strip() or
                type(entry["time"]) not in (int, float) or not 0 <= entry["time"] < float("inf")):
            raise ValueError("Invalid review reviewer/time")
        if "planner_resolution" in entry and (entry.get("status") != "accepted_deviations" or
                not isinstance(entry["planner_resolution"], dict) or
                entry["planner_resolution"].get("job_id") != job_dir.name):
            raise ValueError("Invalid planner review record")
        validate_review({k: v for k, v in entry.items() if k not in ("reviewer", "time", "planner_resolution")}, value)
    return data


def verification_summary(job_dir, value):
    try:
        reviews = read_reviews(job_dir, value)
        latest = reviews["latest"]
        result = {"verification_status": latest["status"] if latest else "unreviewed", "verification": latest}
        # A later closeout must not erase the review that prompted a previous rework.
        if len(reviews["history"]) > 1:
            result["review_timeline"] = [{"status": r["status"], "time": r["time"]} for r in reviews["history"]]
        return result
    except (OSError, ValueError, TypeError) as e:
        return {"verification_status": "invalid", "verification": None, "verification_error": str(e)}


def _review_guard(job_dir, *, blocking=False):
    locks = HOME / "locks"
    locks.mkdir(parents=True, exist_ok=True)
    bucket = hashlib.sha1(job_dir.name.lower().encode("utf-8")).hexdigest()[:2]
    return acquire_file_lock(locks / f"reviews-{bucket}.lock", blocking=blocking)


def review_job(args, review):
    job_dir = job_directory(args.job_id)
    with _review_guard(job_dir, blocking=True):
        if isinstance(review, dict) and "planner_resolution" in review:
            with acquire_file_lock(job_dir / "planner-child.lock", blocking=True):
                return _review_locked(job_dir, args, review)
        return _review_locked(job_dir, args, review)


def _review_locked(job_dir, args, review):
    value = job_status(args.job_id)
    if value.get("execution_status") in (None, "running", "unknown") or not job_dir.is_dir():
        raise ValueError("Cannot review a running or unknown job")
    if not isinstance(args.reviewer, str) or not args.reviewer.strip():
        raise ValueError("reviewer must be nonempty")
    approved = resolution = None
    if (isinstance(review, dict) and review.get("status") == "accepted_deviations" and
            (value.get("error_kind") == "model_refused" or "planner_resolution" in review)):
        if args.reviewer != (value.get("context") or {}).get("owner"):
            raise ValueError("refusal confirmation must come from the original session")
        check_host_grant("review", review)
        approved = review
        review = review.copy()
        review.pop("host_grant")
        if "planner_resolution" not in review:
            check_refusal_confirmation(value, review.pop("owner_confirmation", None))
        else:
            resolution = review.pop("planner_resolution")
    validate_review(review, value, submitting=True)
    if approved is not None and "planner_resolution" in approved:
        check_planner_resolution(value, review, resolution)
    if (value.get("task_options") or {}).get("engine") == "planner" and review["status"] != "needs_changes":
        parent = job_status(value["context"]["routing"]["planner_parent_job_id"])
        if review["status"] == "report_accepted":
            if parent.get("context", {}).get("owner") != args.reviewer:
                raise ValueError("only the original session can verify a planner child")
            planner_paused_delivery(parent, value)
        else:
            if review["status"] != "verified" or parent.get("context", {}).get("owner") != args.reviewer:
                raise ValueError("only the original session can verify a planner child")
            planner_delivery(parent, value)
    lock_path = job_dir / "reviews.lock"
    if not lock_path.resolve().is_relative_to(job_dir.resolve()):
        raise ValueError("reviews lock is outside job directory")
    with acquire_file_lock(lock_path, blocking=True):
        data = read_reviews(job_dir, value)
        entry = {**review, "reviewer": args.reviewer, "time": time.time()}
        if resolution:
            entry["planner_resolution"] = resolution
        data["history"].append(entry)
        data["latest"] = entry
        tmp = job_dir / "reviews.json.tmp"
        if not tmp.resolve().is_relative_to(job_dir.resolve()):
            raise ValueError("reviews temporary artifact is outside job directory")
        tmp.write_text(json.dumps(data, ensure_ascii=False), "utf-8")
        if approved is not None:
            check_host_grant("review", approved, consume=True)
        os.replace(tmp, job_dir / "reviews.json")
        review_index = len(data["history"])
        append_review_metrics(job_dir, args.job_id, entry, review_index)
        return job_status(args.job_id)


PROVIDER_FAILURE_FIELDS = ("provider_not_started", "lease_code", "lease_reason", "retry_after_ms", "recovery_at",
                           "retry_budget_exhausted", "router_probe", "router_probes")


def provider_failure_fields(state):
    return {key: state[key] for key in PROVIDER_FAILURE_FIELDS if state.get(key) is not None}


def runner_event(run_dir, attempt, phase, reason=None, retry_at=None, error=None, **details):
    event = {"type": "runner.phase", "attempt": attempt, "phase": phase, "reason": reason,
             "time": time.time(), "retry_at": retry_at, **details}
    if error is not None:
        event["error"] = error
    event = redact_output(event)
    with open(run_dir / "events.jsonl", "ab") as f:
        f.write((json.dumps(event) + "\n").encode("utf-8"))
    tmp = run_dir / "phase.json.tmp"
    tmp.write_text(json.dumps(event), "utf-8")
    os.replace(tmp, run_dir / "phase.json")


def runner_activity(events):
    activity = {"phase": None, "attempt": None, "last_error_kind": None, "retry_at": None}
    try:
        event = json.loads(events.with_name("phase.json").read_text("utf-8"))
        if isinstance(event, dict) and event.get("type") == "runner.phase":
            return {"phase": event.get("phase"), "attempt": event.get("attempt"),
                    "last_error_kind": event.get("reason"), "retry_at": event.get("retry_at"),
                    **provider_failure_fields(event)}
    except (OSError, ValueError):
        pass
    try:
        with open(events, "rb") as f:
            position = f.seek(0, os.SEEK_END)
            pending = b""
            while position:
                size = min(position, 65536)
                position -= size
                f.seek(position)
                lines = (f.read(size) + pending).split(b"\n")
                pending = lines.pop(0) if position else b""
                for raw in reversed(lines):
                    if not raw.startswith(b'{"type": "runner.phase",'):
                        continue
                    try:
                        event = json.loads(raw)
                    except ValueError:
                        continue
                    activity.update(phase=event.get("phase"), attempt=event.get("attempt"),
                                    last_error_kind=event.get("reason"), retry_at=event.get("retry_at"),
                                    **provider_failure_fields(event))
                    return activity
    except OSError:
        pass
    return activity


def enriched_status(job_id, job_dir, value, record=None):
    finished = (job_dir / "result.json").stat().st_mtime if (job_dir / "result.json").exists() else None
    metadata = record["metadata"] if record is not None else job_metadata(job_dir, finished_at=finished,
                                                                         thread_id=value.get("thread_id"),
                                                                         conversation_id=value.get("conversation_id"),
                                                                         agy_home=(value.get("task_options") or {}).get("agy_home"))
    result = {**metadata, **diff_fields(job_dir), **value, "job_id": job_id}
    _withhold_unsafe_delivery(result)
    if finished is None and "repeat_guard" not in result:
        result["repeat_guard"] = job_repeat_guard(job_dir)
    # Same timestamps as the job listing: a review needs to know when this round finished.
    args_file = job_dir / "args.json"
    result.setdefault("started_at", args_file.stat().st_mtime if args_file.exists() else None)
    result.setdefault("finished_at", finished)
    for key in ("engine", "model", "service_tier"):
        if key in metadata["task_options"]:
            result["task_options"] = {**result["task_options"], key: metadata["task_options"][key]}
    result.update(review_summary(result))
    result.update(verification_summary(job_dir, result))
    if result.get("error_kind") == "model_refused":
        result["direct_refusal_eligible"] = direct_refusal_eligible(result)
        permit = read_refusal_permit(job_dir, result)
        if permit:
            result["refusal_permit"] = permit
    result["blocking"] = blocking_summary(result)
    if result.get("scope_paths"):
        result["out_of_scope"] = out_of_scope_paths(result)
    # Read after out_of_scope: the permit snapshot was taken over the complete status.
    if result.get("error_kind") != "model_refused" and (job_dir / "refusal-permit.json").exists():
        permit = read_refusal_permit(job_dir, result)
        if permit:
            result["direct_rework_eligible"] = permit_eligible(result, permit)
            result["refusal_permit"] = permit
    keys = ("phase", "attempt", "last_error_kind", "retry_at")
    activity = {k: value[k] for k in keys} if all(k in value for k in keys) else runner_activity(job_dir / "events.jsonl")
    if activity["attempt"] is None:
        activity["attempt"] = result.get("attempts")
    activity["last_error_kind"] = result.get("error_kind") or activity["last_error_kind"]
    if result.get("error_kind") == "worker_died":
        activity.update(phase="interrupted", retry_at=None)
    elif activity["phase"] == "codex_running" and result.get("last_activity") == "reconnecting":
        activity["phase"] = "codex_reconnecting"
    elif result.get("status") == "running" and "error" not in result and activity["phase"] == "cleanup_wait":
        with suppress(OSError, ValueError):
            phase_data = json.loads((job_dir / "phase.json").read_text("utf-8"))
            if isinstance(phase_data, dict) and isinstance(phase_data.get("error"), str) and phase_data["error"]:
                result["error"] = phase_data["error"]
    return {**result, **activity}


def recorded_process_exited(pid_file):
    pid = int(pid_file.read_text())
    if pid <= 0:
        return False
    try:
        actual = proc_start(pid)
    except FileNotFoundError:
        return True
    except ProcessLookupError:
        if IS_WIN:
            return True
        raise
    expected = pid_file.with_suffix(".start").read_text().strip()
    return actual.isdecimal() and expected.isdecimal() and int(actual) != int(expected)


def executor_loss(job_dir, started_at, lost_after):
    try:
        current = uuid.UUID(kernel_boot_id())
        try:
            previous = uuid.UUID((job_dir / "boot_id").read_text().partition(":")[0].strip())
        except FileNotFoundError:
            previous = current
        mtimes = []
        for name in ("events.jsonl", "phase.json"):
            with suppress(FileNotFoundError):
                mtimes.append((job_dir / name).stat().st_mtime)
        last_activity = max(mtimes) if mtimes else None
        if previous != current:
            return "boot_changed", started_at if last_activity is None else last_activity
        if last_activity is not None and time.time() - last_activity >= lost_after and all(
                recorded_process_exited(job_dir / name) for name in ("worker.pid", "codex.pid")):
            return "worker_exited", last_activity
    except (OSError, ValueError, IndexError):
        pass  # A failed read or malformed identity is not evidence that an executor exited.
    return None


def reconcile_lost_executor(job_dir, result_file, task, lost_after):
    try:
        started_at = (job_dir / "args.json").stat().st_mtime
    except FileNotFoundError:
        return
    if executor_loss(job_dir, started_at, lost_after) is None:
        return
    lock = acquire_file_lock(job_dir / "process.lock")  # Admission must not wait on cancel or late diff.
    if lock is None:
        return
    with lock:
        if result_file.exists():
            return
        loss = executor_loss(job_dir, started_at, lost_after)
        if loss is None:
            return
        reason, last_activity = loss
        finished_at = time.time()
        attempts = runner_activity(job_dir / "events.jsonl")["attempt"] or 0
        value = {**job_metadata(job_dir, task=task, finished_at=finished_at), "status": "failed",
                 "error_kind": "executor_lost", "lost_reason": reason, "retryable": False,
                 "log_dir": str(job_dir), "attempts": attempts, "started_at": started_at,
                 "finished_at": finished_at, "last_activity_at": last_activity,
                 "repeat_guard": job_repeat_guard(job_dir, blocking=False)}
        if reason == "worker_exited" and interrupted_windows_finalization(job_dir):
            value.update(worker_finalization_failure())
        if value["task_options"].get("engine") == "planner":
            value.update(PLANNER_INTERRUPTED)
        value.update(review_summary(value))
        activity = {"phase": "lost", "attempt": attempts, "last_error_kind": value["error_kind"], "retry_at": None}
        write_result(job_dir, value, activity=activity)
        with suppress(OSError):  # The result is authoritative even if the terminal event cannot be logged.
            runner_event(job_dir, attempts, "lost", value["error_kind"])


CLEANUP_RECHECK_SECONDS = 30 * 60


def recheck_terminal_cleanup(job_dir, value):
    if value.get("error_kind") != "process_cleanup_failed" or value.get("status") not in ("failed", "cancelled"):
        return value
    value = {**value, "cleanup_pending": True}
    # Never wait behind a live worker (or a cancel call already holding process.lock).
    lock = acquire_file_lock(job_dir / "process.lock")
    if lock is None:
        return {**value, "cleanup_diagnostic": "Cleanup recheck deferred: process.lock is held"}
    # Keep the original failure receipt immutable; persist the throttle across runner invocations/restarts.
    with lock:
        confirmation_file = job_dir / "cleanup-confirmation.json"
        confirmation = json.loads(confirmation_file.read_text("utf-8")) if confirmation_file.exists() else {}
        now = time.time()
        if confirmation.get("cleanup_confirmed_at") or now - confirmation.get("cleanup_checked_at", 0) < CLEANUP_RECHECK_SECONDS:
            return {**value, **confirmation}
        confirmation = {"cleanup_checked_at": now}
        task = task_record(job_dir)
        try:
            if task.get("engine") != "gemini" or not windows_agy(task.get("agy_command")):
                raise ValueError("Terminal cleanup recheck requires a Windows Antigravity Job Object")
            if confirm_agy_stopped(job_dir, recheck=True, diagnostics=confirmation):
                # The provider Job is empty. Stop the identity-checked worker too, releasing its OS write locks.
                if same_boot(job_dir):
                    if IS_WIN:
                        stop_windows_task(job_dir)
                    else:
                        for name in ("codex.pid", "worker.pid"):
                            pid = recorded_pid(job_dir / name)
                            if pid is not None:
                                kill_tree(pid)
                confirmation.update(cleanup_pending=False, cleanup_confirmed_at=time.time(),
                                    cleanup_method="agy_job_object_and_process_tree")
        except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
            confirmation["cleanup_diagnostic"] = f"{type(error).__name__}: {error}"
            print(confirmation["cleanup_diagnostic"], file=sys.stderr)
        tmp = confirmation_file.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(confirmation), "utf-8")
        os.replace(tmp, confirmation_file)
        return {**value, **confirmation}


def job_status(job_id, record=None, *, lost_after=LOST_AFTER):
    try:
        job_dir = job_directory(job_id)
        if not job_dir.exists():
            value = {"job_id": job_id, "status": "failed", "error_kind": "unknown_job", "retryable": False}
            return {**value, **review_summary(value), "blocking": blocking_summary(value),
                    "verification_status": "unreviewed", "verification": None}
        result = job_dir / "result.json"
        if result.exists():
            value = record["result"] if record is not None else None
            value = value if value is not None else json.loads(result.read_text("utf-8"))
            try:
                value = recheck_terminal_cleanup(job_dir, value)
            except (OSError, ValueError, TypeError) as error:
                value = {**value, "cleanup_pending": True, "cleanup_diagnostic": f"{type(error).__name__}: {error}"}
            return enriched_status(job_id, job_dir, value, record)
        pid_file = job_dir / "worker.pid"
        if recorded_pid(pid_file) is not None:
            events = job_dir / "events.jsonl"
            idle = round(time.time() - events.stat().st_mtime, 1) if events.exists() else None
            return enriched_status(job_id, job_dir, {"status": "running", "seconds_since_last_event": idle,
                                                    "last_activity": last_activity(events) if events.exists() else None}, record)
        if not result.exists():
            reconcile_lost_executor(job_dir, result, record["task"] if record is not None else None, lost_after)
        if result.exists():
            return enriched_status(job_id, job_dir, json.loads(result.read_text("utf-8")), record)
        if not pid_file.exists() and time.time() - job_dir.stat().st_ctime < WORKER_START_GRACE_SECONDS:
            return enriched_status(job_id, job_dir, {"status": "running", "seconds_since_last_event": None}, record)
        return enriched_status(job_id, job_dir, worker_died(job_id, job_dir, record["task"] if record else None), record)
    except (OSError, ValueError, TypeError) as e:
        value = {"job_id": job_id, "status": "failed", "error_kind": "invalid_record",
                 "error": str(e), "retryable": False}
        return {**value, **review_summary(value), "blocking": blocking_summary(value),
                "verification_status": "invalid", "verification": None}


def wait_for_windows_receipt(job_dir):
    # Keep the one-second full status cadence. Between checks, look only for the published receipt.
    receipt = job_dir / "result.json"
    deadline = time.monotonic() + 1
    while (remaining := deadline - time.monotonic()) > 0:
        time.sleep(min(.1, remaining))
        with suppress(OSError):
            if receipt.is_file():
                return


def job_details(job, args):
    if "_details" not in job:
        job["_details"] = job_status(job["job_id"], job["_record"], lost_after=getattr(args, "lost_after", LOST_AFTER))
    return {**job, **job["_details"]}


def job_directories(job_ids=None):
    root = HOME / "jobs"
    for job_dir in root.iterdir() if root.exists() else []:
        if job_ids and job_dir.name not in job_ids:
            continue
        if not job_dir.is_dir():
            continue
        try:
            job_identifier(job_dir.name)
        except argparse.ArgumentTypeError:
            continue
        yield job_dir


def job_listing_times(job_dir, started_at=None):
    args_file, result_file = job_dir / "args.json", job_dir / "result.json"
    if started_at is None:
        started_at = args_file.stat().st_mtime if args_file.exists() else None
    return {"job_id": job_dir.name, "started_at": started_at,
            "finished_at": result_file.stat().st_mtime if result_file.exists() else None,
            "updated_at": max(p.stat().st_mtime for p in (job_dir, args_file, result_file, job_dir / "events.jsonl",
                                                        job_dir / "reviews.json") if p.exists())}


def job_listing_order(job):
    return (job["started_at"] or job["updated_at"], job["job_id"])


JOB_FILTER_CACHE = "job-filter-cache.json"
TASK_LIST_PREFIX = re.compile(r"(?:^|(?<=[\r\n\u2028\u2029]))[ \t]*(?:[-*+]|\(?[0-9]+[.):、])[ \t]*")
JS_WHITESPACE_EXTRA = frozenset("\t\n\v\f\r\ufeff")


def normalized_task_identity(text):
    normalized = unicodedata.normalize("NFKC", "" if text is None else str(text))
    normalized = TASK_LIST_PREFIX.sub("", normalized)
    cleaned = "".join(
        ch for ch in normalized
        if ch not in JS_WHITESPACE_EXTRA and unicodedata.category(ch)[0] not in ("Z", "P", "S")
    )
    return hashlib.sha256(cleaned.encode("utf-8", "surrogatepass")).hexdigest()


def normalize_task_key(value):
    if not isinstance(value, str) or not value:
        return None
    return value.lower() if re.fullmatch(r"[0-9a-fA-F]{64}", value) else normalized_task_identity(value)


def job_filter_fields(task):
    """The args.json fields list filters read. args.json is written once when a job starts, so they never change."""
    context = task.get("context") if isinstance(task.get("context"), dict) else {}
    text = context.get("task", "")
    task_hash = f"nfkc:{normalized_task_identity(text)}" if isinstance(text, str) else None
    return [context.get("owner"), context.get("verification_of"), task_hash]


def load_job_filter_cache():
    try:
        value = json.loads((HOME / JOB_FILTER_CACHE).read_text("utf-8"))
    except (OSError, ValueError):
        return {}
    return value if isinstance(value, dict) else {}


def save_job_filter_cache(fields):
    # Concurrent writers may drop each other's new entries; a missing entry only means args.json is read again.
    with suppress(OSError):
        fd, tmp = tempfile.mkstemp(dir=HOME, prefix=".job-filter-cache.", suffix=".tmp")
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                json.dump(fields, f)
            os.replace(tmp, HOME / JOB_FILTER_CACHE)
        except (OSError, TypeError, ValueError):
            with suppress(OSError):
                os.unlink(tmp)


LISTING_CACHE = "listing-cache"


@cache
def listing_version():
    # A cached listing is only valid for the code that computed it.
    return hashlib.sha256(Path(__file__).read_bytes()).hexdigest()[:16]


def job_signature(job_dir):
    """Name, size and mtime of every entry in a job directory. A finished job's listing is computed from these
    files alone, so a review, a repaired result or a rollback changes the signature."""
    rows = []
    with os.scandir(job_dir) as entries:
        for entry in entries:
            info = entry.stat(follow_symlinks=False)
            rows.append([entry.name, info.st_size, info.st_mtime])
    return sorted(rows)


def signature_times(job_dir, signature):
    """job_listing_times from a signature's mtimes; only the directory itself is stat'ed again."""
    mtimes = {name: mtime for name, _, mtime in signature}
    return {"job_id": job_dir.name, "started_at": mtimes.get("args.json"), "finished_at": mtimes.get("result.json"),
            "updated_at": max([job_dir.stat().st_mtime, *(mtimes[name] for name in
                               ("args.json", "result.json", "events.jsonl", "reviews.json") if name in mtimes)])}


def load_listing(job_id, signature):
    try:
        data = json.loads((HOME / LISTING_CACHE / f"{job_id}.json").read_text("utf-8"))
    except (OSError, ValueError):
        return None
    if not (isinstance(data, dict) and data.get("version") == listing_version() and data.get("signature") == signature and
            isinstance(data.get("value"), dict) and isinstance(data.get("changed"), dict) and
            isinstance(data.get("dropped"), list)):
        return None
    details = {**data["value"], **data["changed"]}
    for key in data["dropped"]:
        details.pop(key, None)
    if details.get("error_kind") == "process_cleanup_failed" and not details.get("cleanup_confirmed_at"):
        return None  # Retry is time-based; a cached failure must not suppress the throttled recheck.
    return data["value"], details


def save_listing(job_id, signature, value, details):
    # Like the filter cache: a lost or failed write only means the job is computed again.
    # shortcut: entries of deleted job directories are never pruned; add pruning if job directories start being removed.
    value = {k: v for k, v in value.items() if k not in ("_record", "_details")}
    # details repeats most of value; keep only the difference.
    changed = {k: v for k, v in details.items() if k not in value or value[k] != v}
    directory = HOME / LISTING_CACHE
    with suppress(OSError):
        directory.mkdir(exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=directory, prefix=f".{job_id}.", suffix=".tmp")
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                json.dump({"version": listing_version(), "signature": signature, "value": value, "changed": changed,
                           "dropped": [k for k in value if k not in details]}, f)
            os.replace(tmp, directory / f"{job_id}.json")
        except (OSError, TypeError, ValueError):
            with suppress(OSError):
                os.unlink(tmp)


def matching_jobs(args, *, page_dates=None, unreadable=None):
    scope_conflicts = getattr(args, "scope_conflicts", False)
    started_between = getattr(args, "started_between", None)
    needs_attention = args.needs_attention or scope_conflicts
    resolve = os.path.realpath
    # Reuse canonical paths only within this list query. Scope-conflict checks keep fresh resolution.
    if getattr(args, "command", None) == "list" and not scope_conflicts:
        resolve = query_resolver()[0]

    wanted_task_key = normalize_task_key(getattr(args, "task_key", None))

    def matches_metadata(value, job_id, task_hash=None, check_cwd=True):
        context = value.get("context")
        # --also-owner adds predecessor sessions handed over to --owner; it never applies without --owner.
        owners = {args.owner, *(getattr(args, "also_owner", None) or [])}
        if args.owner and not ((isinstance(context, dict) and context.get("owner") in owners) or
                               job_id in (args.job_id or [])):
            return False
        verification_of = getattr(args, "verification_of", None)
        if verification_of and (context or {}).get("verification_of") != verification_of:
            return False
        if wanted_task_key:
            resolved_hash = task_hash[5:] if isinstance(task_hash, str) and task_hash.startswith("nfkc:") else None
            raw_task = (context or {}).get("task", "")
            if (resolved_hash or (normalized_task_identity(raw_task) if isinstance(raw_task, str) else None)) != wanted_task_key:
                return False
        return not (check_cwd and args.cwd) or bool(value.get("cwd") and
                                    tree_key(args.cwd, resolve=resolve) == tree_key(value["cwd"], resolve=resolve))

    jobs = []
    # Owner, verification and task filters come from args.json alone: skip non-matching jobs from the cache
    # instead of parsing every job's args.json and result.json (thousands of jobs made each query take seconds).
    # cwd is left to the full record: result.json's resolved cwd overrides the one in args.json.
    prefilter = bool(args.owner or getattr(args, "verification_of", None) or wanted_task_key)
    cached = load_job_filter_cache() if prefilter else {}
    added = False
    directories = job_directories(args.job_id if not args.owner else None) if page_dates is None else page_dates
    for job_dir in directories:
        args_file, result_file = job_dir / "args.json", job_dir / "result.json"
        started_at = None
        if started_between is not None:
            try:
                started_at = args_file.stat().st_mtime
            except FileNotFoundError:
                continue
            if not started_between[0] <= started_at <= started_between[1]:
                continue
        task = None
        if prefilter:
            fields = cached.get(job_dir.name)
            if not (isinstance(fields, list) and len(fields) == 3 and
                    (not wanted_task_key or fields[2] is None or
                     (isinstance(fields[2], str) and fields[2].startswith("nfkc:")))):
                fields = None
                with suppress(OSError, ValueError, TypeError):
                    task = task_record(job_dir)
                    if task:  # args.json not written yet: leave the decision to the full record below
                        fields = cached[job_dir.name] = job_filter_fields(task)
                        added = True
            if fields is not None:
                owner, verification_of, task_hash = fields
                if not matches_metadata({"context": {"owner": owner, "verification_of": verification_of}},
                                        job_dir.name, task_hash=task_hash, check_cwd=False):
                    continue
        # Only terminal jobs publish result.json.
        finished = result_file.exists()
        if args.status == "running" and finished:
            continue
        # A finished job's record and status are reused while its directory is unchanged: recomputing them took
        # ~2 ms per job, and a 2,000-job handover chain is listed whole several times per dispatch (2026-11-24).
        # The signature is taken before the files are read, so a change made meanwhile is recomputed next time.
        signature = None
        if finished:
            with suppress(OSError):
                signature = job_signature(job_dir)
        listing = load_listing(job_dir.name, signature) if signature is not None else None
        if listing is not None:
            value, record = {**listing[0], "_details": listing[1]}, None
            if not matches_metadata(value, job_dir.name):
                continue
        else:
            try:
                task = task_record(job_dir) if task is None else task  # reuse the prefilter's read
                result = json.loads(result_file.read_text("utf-8")) if finished else None
                value = {**task, **(result if result is not None else {})}
                record = {"task": task, "result": result}
            except (OSError, ValueError, TypeError):
                # The owner prefilter already excluded other sessions. Losing a result here
                # could make an earlier verification look like the latest one.
                if unreadable is not None:
                    unreadable.append(job_dir.name)
                value, record = {}, None
            if not matches_metadata(value, job_dir.name):
                continue
            if record is not None:
                try:
                    record["metadata"] = job_metadata(job_dir, task=record["task"],
                                                     finished_at=result_file.stat().st_mtime if result_file.exists() else None,
                                                     thread_id=value.get("thread_id"),
                                                     conversation_id=value.get("conversation_id"),
                                                     agy_home=(value.get("task_options") or {}).get("agy_home"), resolve=resolve)
                    value = {**record["metadata"], **(record["result"] if record["result"] is not None else {})}
                except (OSError, ValueError, TypeError):
                    record = None
                    value = job_status(job_dir.name, lost_after=getattr(args, "lost_after", LOST_AFTER))
                    if unreadable is not None and value.get("error_kind") == "invalid_record":
                        unreadable.append(job_dir.name)
                    value["_details"] = dict(value)
                    if not matches_metadata(value, job_dir.name):
                        continue
            if signature is not None and record is not None and record["result"] is not None:
                value["_details"] = job_status(job_dir.name, record, lost_after=getattr(args, "lost_after", LOST_AFTER))
                save_listing(job_dir.name, signature, value, value["_details"])
        context = value.get("context") or {}
        parent = (context.get("routing", {}).get("planner_parent_job_id") or
                  context.get("fallback_of") or context.get("continuation", {}).get("parent_job_id") or
                  context.get("routing", {}).get("parent_job_id"))
        if getattr(args, "thread_id", None) and value.get("thread_id") != args.thread_id:
            continue
        if getattr(args, "parent_job", None) and parent != args.parent_job:
            continue
        value.update(job_id=job_dir.name, _record=record)
        if args.status or needs_attention:
            value = job_details(value, args)
        if args.status and value["execution_status"] != args.status:
            continue
        verification = value.get("verification_status", "unreviewed")
        attention = verification in ("needs_changes", "invalid") or (
            verification == "unreviewed" and value.get("review_status") == "needs_attention")
        if needs_attention and not attention:
            continue
        if scope_conflicts:
            blocking = value["blocking"]
            if blocking["next_action"] != "ask_user" or not any(b["kind"] == "task_conflict" for b in blocking["blockers"]):
                continue
        dates = (page_dates[job_dir] if page_dates is not None else
                 signature_times(job_dir, signature) if signature is not None else job_listing_times(job_dir, started_at))
        jobs.append({**value, "parent_job_id": parent, **dates})
    if added:
        save_job_filter_cache(cached)
    jobs.sort(key=job_listing_order, reverse=True)
    return jobs


def product_listing(changes):
    paths = [c["path"] if isinstance(c, dict) else c for c in changes]
    paths = [p.replace("\\", "/") for p in paths if isinstance(p, str) and p]
    if not paths:
        return {}
    listing = {"product_paths": paths[:50]}
    if len(paths) > 50:
        listing["product_dirs"] = list(dict.fromkeys(p.rsplit("/", 1)[0] for p in paths if "/" in p))[:50]
    return listing


def verification_scan_row(job):
    fields = ("job_id", "parent_job_id", "status", "started_at", "finished_at", "execution_status",
              "report_status", "verification_status", "worktree_commit_error", "needs_manual_review", "refusal_scope")
    row = {key: job[key] for key in fields if key in job}
    if "conversation_id" not in job and job.get("thread_id"):
        row["thread_id"] = job["thread_id"]
    context = job.get("context") or {}
    row["context"] = {key: context[key] for key in ("owner", "write", "verification_of") if key in context}
    route = context.get("routing") or {}
    row["context"].update({key: route[key] for key in VERIFY_FALLBACK_FIELDS if key in route})
    if parent := (context.get("routing") or {}).get("planner_parent_job_id"):
        row["context"]["planner_parent_job_id"] = parent
        row["task_options"] = job.get("task_options")
    return row


def list_jobs(args):
    requested = slice(args.offset, args.offset + args.limit)
    target = getattr(args, "rework_for", None)
    unreadable = [] if args.owner and (target or getattr(args, "started_between", None)) else None
    filters = ("cwd", "owner", "status", "job_id", "thread_id", "parent_job", "needs_attention",
               "scope_conflicts", "started_between", "verification_of", "task_key")
    if any(getattr(args, key, None) for key in filters):
        jobs = matching_jobs(args, unreadable=unreadable)
        if target:
            # One owner-scoped scan, including pre-upgrade rounds. Only the target needs the report text.
            history = []
            for job in jobs:
                detail = job_details(job, args)
                context = detail.get("context") or {}
                route = context.get("routing") or {}
                row = verification_scan_row(detail)
                for key in ("criteria_counts", "minor_count", "error_kind", "infra_failure", "attempts",
                            "conversation_id", "review_timeline"):
                    if key in detail:
                        row[key] = detail[key]
                if detail.get("verification"):
                    row["verification"] = {"time": detail["verification"]["time"]}
                if context.get("fallback_of"):
                    row["context"]["fallback_of"] = context["fallback_of"]
                for key in ("supersedes_job_id", "speculative_on"):
                    if key in route:
                        row["context"][key] = route[key]
                if context.get("verification_of") == target:
                    row["structured"] = detail.get("structured")
                history.append(row)
            return {"status": "completed", "jobs": history, "total": len(history), "eof": not unreadable}
        total = len(jobs)
        page = jobs[requested]
    else:
        # Ordering and totals for an unfiltered page need timestamps only.
        dates = {p: job_listing_times(p) for p in job_directories()}
        ordered = sorted(dates, key=lambda p: job_listing_order(dates[p]), reverse=True)
        total = len(ordered)
        page = matching_jobs(args, page_dates={p: dates[p] for p in ordered[requested]})
    page = [job_details(j, args) for j in page]
    predispatch = None
    if args.owner and getattr(args, "thread_id", None) and args.offset == 0 and page:
        report = page[0].get("structured")
        acceptance = (page[0].get("context") or {}).get("acceptance")
        if (isinstance(acceptance, list) and valid_report(report) and
                any(blocker["kind"] == "environment" for blocker in report.get("blockers", []))):
            predispatch = {"acceptance": acceptance, "criteria": [
                {"criterion": row["criterion"], "status": row["status"]} for row in report["criteria"]]}
    fields = ("job_id", "cwd", "scope", "scope_paths", "thread_id", "parent_job_id", "sandbox", "task_options", "status", "error_kind", "duration_s",
              "started_at", "finished_at", "updated_at", "execution_status", "report_status", "review_status",
              "criteria_counts", "blocking", "verification_status", "verification", "phase", "attempt",
              "last_error_kind", "retry_at")
    page = [verification_scan_row(j) if getattr(args, "verification_scan", False) else
            {**{k: j.get(k) for k in fields if k != "thread_id" or "conversation_id" not in j},
             "context": {"owner": j["context"].get("owner"),
                         **({"write": j["context"]["write"]} if "write" in j["context"] else {}),
                         "task": j["context"]["task"].strip().splitlines()[0][:160],
                         **({"dispatcher": j["context"]["dispatcher"]} if "dispatcher" in j["context"] else {}),
                         **{key: j["context"][key] for key in ("verification_of", "fallback_of") if key in j["context"]},
                         # Pipelined tasks: the unverified tasks this one was dispatched on top of (plugin close-out guard).
                         **{key: (j["context"].get("routing") or {})[key] for key in (
                            "speculative_on", "concurrent_with", "worktree_conv_branch", "worktree_intent_branch", "worktree_lock_base",
                            "worktree_job_id", "worktree_path", "worktree_branch", "worktree_repo", "worktree_base", "worktree_lock_all",
                            "verification_base", "worktree_trusted_merge_refs", "worktree_selection",
                            "worktree_conflict_head", "worktree_retained_head",
                            *VERIFY_FALLBACK_FIELDS, "verify_fallback_job", "verify_fallback_until",
                            "worktree_verify_owner", "worktree_verify_slot", "intent_id",
                            "auto_resolve", "auto_resolve_conflict_key", "auto_resolve_kind", "auto_resolve_attempt",
                            "auto_resolve_target_branch", "auto_resolve_source_job_id", "auto_resolve_source_slot_id",
                            "auto_resolve_source_commit", "supersedes_job_id",
                            "planner_parent_job_id", "planner_reason", "planner_actor", "planner_base", "planner_authorized",
                            "dag_id", "dag_node_id", "dag_dispatch_token")
                            if (j["context"].get("routing") or {}).get(key) or
                            (key == "planner_authorized" and (j["context"].get("routing") or {}).get(key) is False)}}
             if j.get("context") else None,
             # Changed files, so the plugin can tell which unverified jobs a new task builds on: the first 50, and past
             # that the folders of all of them, so a brief naming a folder still matches.
             **product_listing(j.get("files_changed") or []),
             **({"final_message_repaired": j["final_message_repaired"]} if j.get("final_message_repaired") else {}),
             **({"last_activity": j.get("last_activity")} if j.get("status") == "running" else {}),
             **{k: j[k] for k in ("minor_count", "review_timeline", "conversation_id", "fallback_safe", "infra_failure", "attempts", "diff_status", "diff_files", "rolled_back_at",
                                  "refusal_scope", "turn_completed", "commands_run",
                                  "cleanup_pending", "cleanup_checked_at", "cleanup_confirmed_at", "cleanup_method", "cleanup_diagnostic",
                                  "verification_version", "verification_scope", "verification_version_reason", "files_changed_total",
                                  "worktree_commit", "worktree_commits", "worktree_head", "worktree_commit_error",
                                  "unexpected_changes", "unexpected_changes_total",
                                  "unexpected_deletions", "needs_manual_review", "manual_review_reason") if k in j},
             **({"verification_error": j["verification_error"]} if "verification_error" in j else {})} for j in page]
    next_offset = args.offset + len(page)
    if predispatch is not None:
        page[0]["predispatch"] = predispatch
    listing = {"status": "completed", "jobs": page, "total": total, "offset": args.offset, "limit": args.limit,
               "next_offset": next_offset if next_offset < total else None, "eof": next_offset >= total and not unreadable}
    # Owner filtering already fetched the metadata. Only signal a longer approval history when needed.
    if args.owner and next_offset < total and any(
            (job.get("_details") or job).get("error_kind") == "model_refused" or
            ((job.get("context") or {}).get("routing") or {}).get("planner_parent_job_id")
            for job in jobs[next_offset:]):
        listing["older_delivery_review"] = True
    return listing


def query_resolver():
    """realpath and isdir for one query. Off Windows each directory is resolved once: every /mnt lstat crosses into
    Windows, and one realpath per path took 10s of a 4k-job query (2026-11-23). The answers stay the same."""
    if IS_WIN:
        return cache(os.path.realpath), cache(os.path.isdir)
    known = {}

    def resolve(path):
        if not os.path.isabs(path) or os.path.normpath(path) != path:
            return os.path.realpath(path)
        if path not in known:
            parent, name = os.path.split(path)
            if not name:
                known[path] = (path, True)
                return path
            real = os.path.join(resolve(parent), name)
            try:
                mode = os.lstat(real).st_mode
            except OSError:
                mode = 0
            if stat.S_ISLNK(mode):
                real = os.path.realpath(real)
                known[path] = (real, os.path.isdir(real))
            else:
                known[path] = (real, stat.S_ISDIR(mode))
            known.setdefault(real, known[path])
        return known[path][0]

    def isdir(path):
        return known[path][1] if path in known else os.path.isdir(path)

    return resolve, isdir


def products(args):
    paths, truncated = {}, False
    resolve, isdir = query_resolver()

    def add(cwd, path):
        nonlocal truncated
        if not isinstance(path, str) or not path.strip() or "\0" in path:
            raise ValueError("Product paths must be nonempty strings")
        if truncated:
            return
        absolute = scope_path(cwd, path, resolve=resolve)
        key = tree_key(absolute, resolve=resolve)
        # Directory grants would expose unrelated raw material beneath cwd or a write scope.
        if isdir(absolute) or key in (tree_key(cwd, resolve=resolve), tree_key(str(HOME), resolve=resolve)):
            return
        if key not in paths:
            if len(paths) < args.limit:
                paths[key] = absolute
            else:
                truncated = True

    # The list filter cache only skips other owners' jobs: an included job's owner is still read from its args.json,
    # so a stale or edited entry can withhold a product but never grant one. Parsing every job's args.json took
    # 0.9 s warm and 10-12 s cold with 4,500 jobs, and the planner's read guard waits for it (2026-11-24).
    owners = {name: fields[0] for name, fields in load_job_filter_cache().items()
              if isinstance(fields, list) and len(fields) == 3}
    # Newest first: once --limit is reached, the paths dropped are the oldest, not the reports the planner reads next.
    for job_dir in sorted(job_directories(), key=lambda d: d.name, reverse=True):
        if owners.get(job_dir.name, args.owner) != args.owner:
            continue
        if job_dir.is_symlink() or not job_dir.resolve().is_relative_to((HOME / "jobs").resolve()):
            continue
        args_file, result_file = job_dir / "args.json", job_dir / "result.json"
        if not result_file.exists() or args_file.is_symlink():
            continue
        try:
            task = json.loads(args_file.read_text("utf-8"))
        except (OSError, ValueError):
            continue  # No trustworthy owner is available.
        context = task.get("context") if isinstance(task, dict) else None
        if not isinstance(context, dict) or context.get("owner") != args.owner:
            continue
        try:
            task_context(context)
            if result_file.is_symlink():
                raise ValueError("result.json must be a regular job file")
            result = json.loads(result_file.read_text("utf-8"))
            if not isinstance(result, dict):
                raise ValueError("result.json must be an object")
            if "context" in result and result["context"] != context:
                raise ValueError("result context does not match args.json")
            if result.get("status") in ("running", "unknown"):
                continue
            if result.get("status") not in ("completed", "failed", "cancelled"):
                raise ValueError("result.json has an invalid status")
            cwd = task.get("cwd")
            if not isinstance(cwd, str) or not os.path.isabs(local_path(cwd)):
                raise ValueError("Task cwd must be an absolute path")
            cwd = resolve(local_path(cwd))
            changes = result.get("files_changed", [])
            if not isinstance(changes, list):
                raise ValueError("files_changed must be an array")
            for change in changes:
                if not isinstance(change, dict):
                    raise ValueError("files_changed entries must contain a path")
                add(cwd, change.get("path"))
            for record in (task, result):
                writes = record.get("write_paths", [])
                if not isinstance(writes, list):
                    raise ValueError("write_paths must be an array")
                for path in writes:
                    add(cwd, path)
            for name in ("args.json", "prompt.txt", "result.json", "last_message.txt", "reviews.json", "stderr.log", "events.jsonl"):
                artifact = job_dir / name
                if artifact.is_file() and not artifact.is_symlink():
                    add(str(job_dir), name)
        except (OSError, ValueError, TypeError) as e:
            raise ValueError(f"Invalid product record for {job_dir.name}: {e}") from e
        if truncated:
            break
    return {"status": "completed", "owner": args.owner, "paths": list(paths.values()), "truncated": truncated}


def usage_token_count(usage):
    return usage.get("total_tokens", usage.get("input_tokens", 0) + usage.get("output_tokens", 0))


def add_usage(total, usage):
    """Expose total_tokens only when supplied, counting input and output for entries without it."""
    if "total_tokens" in usage:
        total.setdefault("total_tokens", usage_token_count(total))
    elif "total_tokens" in total:
        total["total_tokens"] += usage_token_count(usage)
    for key, amount in usage.items():
        total[key] = total.get(key, 0) + amount


def summary_usage_rounds(rounds, key_of=None):
    """Count each billing thread once, retaining its known minimum when a later round is unreliable."""
    latest, unknown = {}, set()
    for job in rounds:
        thread = usage_thread_id(job)
        key = ("thread", thread) if thread else ("job", job.get("job_id"))
        group = key_of[job["job_id"]] if key_of else None
        usage = job.get("thread_usage", job.get("usage"))
        previous = latest.get(key)
        cumulative = "thread_usage" in job or job.get("usage_scope") == "thread_total"
        if (not valid_usage(usage) or (key in latest and not cumulative) or
                (previous and (usage_token_count(usage) < usage_token_count(previous) or
                               any(usage[field] < previous[field] for field in usage.keys() & previous.keys())))):
            unknown.add((group, key))
            latest.setdefault(key, None)
            continue
        latest[key] = usage
        unknown.discard((group, key))
    total = {}
    for usage in latest.values():
        if usage is not None:
            add_usage(total, usage)
    return total, {group for group, key in unknown}


def summary_usage(rounds):
    total, unknown = summary_usage_rounds(rounds)
    return None if unknown else total or None


def summarize_jobs(args):
    groups = {}
    error_kinds = {}
    listed = []
    for job in matching_jobs(args):
        if job["_record"] is None or job["_record"]["result"] is None:
            job = job_details(job, args)
        if job.get("error_kind"):
            kind = job["error_kind"]
            error_kinds[kind] = error_kinds.get(kind, 0) + 1
        listed.append(job)
    # A continuation that started a fresh thread stays in its parent's unit of work.
    key_of = {}
    for job in reversed(listed):
        own = ("thread", job["thread_id"]) if job.get("thread_id") else ("job", job["job_id"])
        key_of[job["job_id"]] = key_of.get(job.get("parent_job_id"), own)
    for job in listed:
        groups.setdefault(key_of[job["job_id"]], []).append(job)
    usage_total, unknown_groups = summary_usage_rounds(reversed(listed), key_of)
    result = []
    page = list(groups.items())[args.offset:args.offset + args.limit]
    for (kind, identifier), jobs in page:
        jobs = [job_details(j, args) for j in jobs]
        rounds = list(reversed(jobs))
        latest = jobs[0]
        report = latest.get("structured")
        report = report if valid_report(report) else {}
        verification = latest.get("verification")
        closed = latest.get("verification_status") in ("verified", "report_accepted", "accepted_deviations")
        criteria = verification["criteria"] if verification else report.get("criteria", [])
        finished = [j for j in rounds if j.get("finished_at") is not None]
        durations = [j.get("duration_s") for j in finished]
        files = []
        for job in rounds:
            for change in job.get("files_changed") or []:
                path = change.get("path") if isinstance(change, dict) else change
                if path and path not in files:
                    files.append(path)
            structured = job.get("structured")
            for path in structured.get("files_changed", []) if valid_report(structured) else []:
                if path not in files:
                    files.append(path)
        open_items = {"criteria": [c for c in criteria if c["status"] != "met" and not c.get("historical_gap")],
                      "unresolved": report.get("unresolved", []), "deviations": report.get("deviations", []),
                      "out_of_scope": out_of_scope_paths(latest),
                      "blockers": latest["blocking"]["blockers"]}
        if closed:
            open_items = {k: [] for k in open_items}
        # Criteria a closing review accepted although they are not met stay visible after close-out.
        accepted_open = ([{"index": c["index"], "status": c["status"]} for c in (verification or {}).get("criteria", []) if c.get("accepted")] +
                         [{"row": r["row"], "status": r["status"]} for r in (verification or {}).get("report_rows", []) if r.get("accepted")])
        result.append({"group_id": kind + ":" + identifier, "thread_id": latest.get("thread_id"),
                       "job_ids": [j["job_id"] for j in rounds], "total_rounds": len(rounds),
                       "rounds": [{"usage_thread_id": usage_thread_id(j),
                                   **{k: j.get(k) for k in ("job_id", "parent_job_id", "status", "execution_status",
                                      "verification_status", "started_at", "finished_at", "duration_s", "usage", "usage_scope", "thread_usage")}}
                                  for j in jobs[:args.round_limit]],
                       "rounds_truncated": len(rounds) > args.round_limit,
                       "latest_job_id": latest["job_id"],
                       "latest_job": {k: latest.get(k) for k in ("job_id", "thread_id", "parent_job_id", "status",
                                      "execution_status", "review_status", "report_status", "blocking", "context",
                                      "error_kind", "refusal_scope", "turn_completed", "commands_run", "criteria_counts")},
                       "repeat_guard": latest.get("repeat_guard", {"blocks": [], "standing": []}),
                       "summary": report.get("summary"), "verification_status": latest.get("verification_status"),
                       "verification": verification, "open_items": open_items, "accepted_open": accepted_open, "files_changed": files,
                       "finished_duration_s": round(sum(durations), 1) if all(type(d) in (int, float) for d in durations) else None,
                       "usage": None if (kind, identifier) in unknown_groups else summary_usage(rounds),
                       "usage_scope": "thread_total" if kind == "thread" else "job"})
    next_offset = args.offset + len(result)
    return {"status": "completed", "groups": result, "total": len(groups),
            "usage_total": usage_total, "usage_unknown_groups": len(unknown_groups),
            "total_jobs": sum(map(len, groups.values())), "error_kinds": error_kinds, "offset": args.offset, "limit": args.limit,
            "next_offset": next_offset if next_offset < len(groups) else None}


def job_output(args):
    job_dir = job_directory(args.job_id)
    if not job_dir.exists():
        value = {"job_id": args.job_id, "status": "failed", "error_kind": "unknown_job", "retryable": False}
        return {**value, **review_summary(value)}
    source = job_dir / {"report": "last_message.txt", "result": "result.json", "context": "args.json",
                        "review": "reviews.json", "stderr": "stderr.log", "events": "events.jsonl",
                        "diff": "diff.patch"}[args.artifact]
    if args.artifact == "diff":
        late_diff(job_dir)
    value = job_status(args.job_id)
    base = {"job_id": args.job_id, "artifact": args.artifact, "execution_status": value.get("execution_status", value["status"]),
            "source_path": str(source), "offset": args.offset, "limit": args.limit}
    if (args.artifact in ("report", "result") and (value.get("context") or {}).get("verification_of") and
            value.get("report_status") == "valid" and any("severity" in row for row in value["structured"]["criteria"])):
        groups = {"substantive": [], "minor": []}
        for index, row in enumerate(value["structured"]["criteria"], 1):
            if row["status"] == "not_met":
                groups[row.get("severity", "substantive")].append(index)
        base["verification_issues"] = groups
    if args.artifact == "diff":
        base["diff_status"] = value.get("diff_status")  # too_large: the text is the --stat list, not a patch
    if not source.resolve().is_relative_to(job_dir.resolve()):
        return {**base, "status": "failed", "error_kind": "invalid_artifact", "retryable": False}
    if args.artifact in ("report", "result", "diff") and value["status"] == "running":
        return {**base, "status": "pending", "error_kind": "artifact_pending", "retryable": True}
    if not source.exists():
        if args.artifact == "diff":
            reason = {"empty": "the task left no changes under its directory",
                      "not_git": "the task directory is not inside a git work tree",
                      "skipped": value.get("diff_reason")}.get(value.get("diff_status")) or \
                "none was recorded (a read-only task, or a job from before diffs were recorded)"
            return {**base, "status": "failed", "error_kind": "artifact_missing", "retryable": False,
                    "error": "No patch for this job: " + reason}
        return {**base, "status": "failed", "error_kind": "legacy_context_missing" if args.artifact == "context" else "artifact_missing", "retryable": False}
    try:
        if args.artifact == "context":
            context = task_record(job_dir).get("context")
            if context is None:
                return {**base, "status": "failed", "error_kind": "legacy_context_missing", "retryable": False}
            content = json.dumps(context, ensure_ascii=False)
            total_chars = len(content)
            has_content = bool(content.strip())
            text = content[args.offset:args.offset + args.limit]
        else:
            total_chars = 0
            has_content = False
            text = ""
            # A patch quotes the files' own bytes, which need not be UTF-8.
            with open(source, "r", encoding="utf-8", newline="", **({"errors": "replace"} if args.artifact == "diff" else {})) as f:
                while chunk := f.read(65536):
                    start = max(0, args.offset - total_chars)
                    stop = min(len(chunk), args.offset + args.limit - total_chars)
                    if start < stop:
                        text += chunk[start:stop]
                    total_chars += len(chunk)
                    has_content = has_content or bool(chunk.strip())
    except (OSError, ValueError):
        return {**base, "status": "failed", "error_kind": "artifact_read_failed", "retryable": False}
    if not has_content:
        return {**base, "status": "failed", "error_kind": "artifact_empty", "retryable": False}
    if args.offset >= total_chars:
        return {**base, "status": "failed", "error_kind": "offset_out_of_range", "retryable": False,
                "total_chars": total_chars, "next_offset": None, "eof": True}
    end = args.offset + len(text)
    return {**base, "status": "completed", "text": text, "total_chars": total_chars,
            "next_offset": end if end < total_chars else None, "eof": end >= total_chars}


def rollback_job(args):
    """Reverse a finished writer's diff.patch in the working tree; the user's index and commits are not touched."""
    fail = lambda kind, error, **extra: {"status": "failed", "job_id": args.job_id, "error_kind": kind, "error": error,
                                          "retryable": kind == "lock_busy", "rolled_back": False, **extra}
    job_dir = job_directory(args.job_id)
    if job_dir.exists():
        late_diff(job_dir)
    value = job_status(args.job_id)
    if value.get("error_kind") in ("unknown_job", "invalid_record"):
        return fail(value["error_kind"], value.get("error") or "No such job.")
    if value["status"] == "running" or value.get("residual_codex_pid"):
        return fail("still_running", "The job or its Codex process is still running; wait for it or cancel it first.")
    if value.get("rolled_back_at"):
        return fail("already_rolled_back", "This job was already rolled back.", rolled_back_at=value["rolled_back_at"])
    patch = job_dir / "diff.patch"
    if value.get("diff_status") != "captured" or not patch.is_file() or patch.is_symlink():
        return fail("no_diff", f"No patch to roll back: diff_status is {value.get('diff_status')!r}.",
                    diff_status=value.get("diff_status"))
    roots = write_lock_roots(value["cwd"], value.get("sandbox"), value["task_options"].get("writable_roots"))
    apply = lambda *options, seconds: git(value["diff_repo"], "apply", "-R", "--binary", "--whitespace=nowarn", *options,
                                         str(patch), deadline=time.monotonic() + seconds)
    reason = lambda error: "git apply timed out" if isinstance(error, subprocess.TimeoutExpired) else \
        "\n".join(str(error).splitlines()[:10])
    (HOME / "locks").mkdir(parents=True, exist_ok=True)
    locks = []
    try:
        # Admission stays held, so no writer on this or an overlapping directory starts while files are restored.
        with acquire_file_lock(HOME / "locks" / "admission.lock", blocking=True):
            busy = earlier_writer_waiting(job_dir, roots)
            for key in sorted(roots) if not busy else []:
                lock = acquire_write_lock(roots[key])
                if lock is None:
                    busy = True
                    break
                locks.append(lock)
            if busy:
                return fail("lock_busy", "Another writer holds or waits for this directory; try again once it has finished.")
            try:
                apply("--check", seconds=60)
            except (subprocess.TimeoutExpired, OSError, ValueError) as error:
                return fail("rollback_conflict", reason(error))
            if not args.check:
                try:
                    apply(seconds=300)
                except (subprocess.TimeoutExpired, OSError, ValueError) as error:
                    return fail("rollback_failed", reason(error))
                tmp = job_dir / "rollback.json.tmp"
                tmp.write_text(json.dumps({"rolled_back_at": time.time()}), "utf-8")
                os.replace(tmp, job_dir / "rollback.json")
    finally:
        for lock in locks:
            lock.close()
    return {"status": "completed", "job_id": args.job_id, "rolled_back": not args.check, "checked": True,
            "files": value.get("diff_files")}


def interrupted_windows_finalization(job_dir):
    return IS_WIN and (job_dir / "result.json.tmp").exists() and (job_dir / "codex.job").exists()


def worker_finalization_failure():
    return {"error_kind": "process_cleanup_failed", "retryable": False,
            "error": "The Windows worker exited before publishing its staged result. Background processes may "
                     "still be running. Check the previous task's processes before retrying."}


PLANNER_INTERRUPTED = {"retryable": False, "needs_manual_review": True, "manual_review_reason": "planner_patch_interrupted",
                       "worktree_commit_error": "补交中断，保留槽位待人工核对"}


def worker_died(job_id, job_dir, task=None):
    """The worker exited without a result (WSL restart, crash). A writer can still be resumed from its thread;
    a read-only run is --ephemeral, so only a writer thread it resumed can be."""
    if task is None:
        try:
            task = json.loads((job_dir / "args.json").read_text("utf-8"))
        except (OSError, ValueError):
            task = {}
    gemini = task.get("engine") == "gemini"
    id_field = "conversation_id" if gemini else "thread_id"
    provider_id = task.get("resume")
    if gemini or task.get("sandbox") != "read-only":
        provider_id = started_thread(job_dir / "events.jsonl", id_field, task.get("agy_home") if gemini else None) or provider_id
    result = {"job_id": job_id, "status": "failed", "error_kind": "worker_died", "retryable": True,
              "error": "The runner worker exited without writing a result (WSL restart or crash).",
              "sandbox": task.get("sandbox"), id_field: provider_id, "log_dir": str(job_dir)}
    pid = recorded_pid(job_dir / "codex.pid")
    if pid is not None:
        result.update({"residual_provider_pid" if gemini else "residual_codex_pid": pid}, retryable=False)
        result["error"] += f" {'Gemini' if gemini else 'Codex'} PID {pid} is still present. Do not retry until the residual process is stopped."
    if interrupted_windows_finalization(job_dir):
        result.update(worker_finalization_failure())
    if task.get("engine") == "planner":
        result.update(PLANNER_INTERRUPTED)
    return result


def started_thread(events, id_field="thread_id", agy_home=None):
    last = matching = None
    tagged = False
    try:
        with open(events, "rb") as f:
            for raw in f:
                try:
                    ev = json.loads(raw)
                except ValueError:
                    continue
                if isinstance(ev, dict) and ev.get("type") == "thread.started" and ev.get(id_field):
                    if id_field != "conversation_id":
                        return ev[id_field]
                    last = ev[id_field]
                    if home := ev.get("agy_home"):
                        tagged = True
                        if agy_home and normalized_path(home) == normalized_path(agy_home):
                            matching = last
    except OSError:
        pass
    return matching if agy_home and tagged else last


def gemini_admission(args):
    context = getattr(args, "context", None) or {}
    parent = context.get("fallback_of")
    owner = context.get("owner")
    if parent:
        try:
            source_dir = job_directory(parent)
            source = task_record(source_dir)
            result = json.loads((source_dir / "result.json").read_text("utf-8"))
            authorized = (source.get("engine", "codex") == "codex" and owner and
                          (source.get("context") or {}).get("owner") == owner and
                          result.get("status") == "failed" and result.get("error_kind") != "model_refused" and
                          not source.get("has_secrets") and result.get("fallback_safe") is True)
        except (OSError, ValueError, AttributeError):
            authorized = False
        if not authorized:
            return {"status": "failed", "error_kind": "invalid_fallback", "retryable": False,
                    "error": "fallback_of must identify a fallback-safe failed Codex job owned by this task's owner."}

    if not parent:
        return None
    for job_dir in job_directories():
        try:
            task = task_record(job_dir)
            if task.get("engine") != "gemini":
                continue
            prior = task.get("context") or {}
            if prior.get("fallback_of") == parent and prior.get("owner") == owner:
                child = job_status(job_dir.name)
                if child.get("error_kind") != "worker_start_failed":
                    return {"job_id": job_dir.name, "status": child["status"], "deduplicated": True}
        except (OSError, ValueError):
            continue
    return None


def wait_for_engine_slot(run_dir, limit, deadline):
    """Hold one of `limit` Gemini slots for the whole job. A slot is an OS file lock, so a worker that dies frees it.
    Jobs over the limit wait here (phase engine_wait) instead of failing at start: with every session on Gemini a
    third parallel task used to be refused outright. Returns None at the deadline or on cancellation."""
    # shortcut: no queue order, whoever polls first after a slot frees gets it; add a ticket file if waits get long.
    (HOME / "locks").mkdir(parents=True, exist_ok=True)
    waiting = False
    while not (run_dir / CANCEL_REQUEST).exists():
        slot = next(filter(None, (acquire_file_lock(HOME / "locks" / f"gemini-slot-{i}.lock") for i in range(limit))), None)
        if slot is not None or (deadline is not None and time.monotonic() >= deadline):
            return slot
        if not waiting:
            runner_event(run_dir, 0, "engine_wait")
            waiting = True
        if wait_for_cancel(run_dir, 1 if deadline is None else min(1, deadline - time.monotonic())):
            return None


def planner_path(path):
    """A literal repository-relative name with identical resolution on Linux and Windows."""
    if (not isinstance(path, str) or unicodedata.normalize("NFC", path) != path or
            re.search(r'[\x00-\x1f\\:*?"<>|\[\]{}~]', path)):
        raise ValueError("invalid planner path")
    for part in path.split("/"):
        if (not part or part != part.strip() or part.endswith(".") or part.casefold() == ".git"
                or re.fullmatch(r"(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\..*)?", part, re.I)):
            raise ValueError("ambiguous planner path")
    return path


def planner_relative(path, cwd, root, *, scope=False):
    name = local_path(path).replace("\\", "/")
    if ((name != "." and "." in name.split("/")) or ".." in name.split("/") or
            "//" in name or (not scope and name.endswith("/"))):
        raise ValueError("ambiguous parent path")
    relative = (cwd / name).relative_to(root).as_posix()
    return relative if scope and relative == "." else planner_path(relative)


def planner_candidate(context):
    flag = context.get("routing", {}).get("planner_authorized")
    # Match the host's 0.9.282 recheck, excluding dispatches with fallback off.
    return flag is True or (flag is False and context.get("dispatcher", {}).get("version") == "0.9.282")


def planner_parent(parent_id, owner, reason):
    directory = job_directory(parent_id)
    source = task_record(directory)
    context = source["context"]
    routing = context["routing"]
    if (not owner or owner != context["owner"] or source.get("engine") != "gemini" or not context["write"] or
            context.get("verification_of") or not source.get("scope") or source.get("writable_roots") or
            not planner_candidate(context) or not routing.get("worktree_job_id") or not routing.get("required_writes") or
            any(routing.get(k) for k in ("worktree_lock_all", "worktree_shared_ignored_roots", "auto_resolve",
                                         "dag_id", "dag_node_id", "planner_parent_job_id"))):
        raise ValueError("an eligible, owned Gemini writer with a private slot is required")
    value = job_status(parent_id)
    report = value.get("structured") or {}
    if (value.get("context") != context or value.get("files_changed") != [] or value.get("files_changed_total") != 0 or
            value.get("diff_status") != "empty" or value["verification_status"] not in ("unreviewed", "needs_changes") or
            value.get("worktree_head", routing["worktree_base"]) != routing["worktree_base"] or
            report.get("items_obtained") or report.get("files_changed") or value["criteria_counts"]["met"] or
            any(value.get(k) for k in ("diff_files", "output", "write_paths", "out_of_scope", "files_changed_elsewhere",
                                       "files_changed_elsewhere_total", "worktree_commit", "worktree_commits",
                                       "worktree_delivery_paths", "worktree_commit_error", "unexpected_deletions",
                                       "needs_manual_review", "manual_review_reason", "rolled_back_at", "cleanup_pending"))):
        raise ValueError("the original receipt no longer shows a clean, unresolved delivery gap")
    blockers = report.get("blockers", [])
    if reason == "model_refused":
        if (value["status"] != "failed" or value.get("error_kind") != "model_refused" or
                not refusal_evidence_valid(value)):
            raise ValueError("refusal requires independent assessment")
    elif (reason != "no_product" or value["status"] != "completed" or value.get("error_kind")
          or not valid_report(report) or not value["criteria_counts"]["blocked"] or not blockers
          or any(b["kind"] != "implementation" for b in blockers)
          or [row["criterion"] for row in report["criteria"]] != context["acceptance"]
          or not all(row["evidence"].strip() for row in report["criteria"])):
        raise ValueError("not an implementation-only gap")
    return source


def planner_task(request):
    fields = {"owner", "actor", "base", "parent_job_id", "reason", "routing", "changes", "criteria", "cwd", "host_grant"}
    if IS_WIN or not isinstance(request, dict) or set(request) != fields:
        raise ValueError("invalid planner envelope or unsupported platform")
    check_host_grant("start-planner-patch", request)
    parent_id, owner, reason = request["parent_job_id"], request["owner"], request["reason"]
    source = planner_parent(parent_id, owner, reason)
    context = source["context"]
    previous = context["routing"]
    route = request["routing"]
    actor = request["actor"]
    base = request["base"]
    if (not re.fullmatch(r"[0-9a-f]{40}(?:[0-9a-f]{24})?", base) or
            (actor != "magpie/group/deepseek" and not re.fullmatch(r"(?:deepseek/)?deepseek(?:[-.:][\w.-]+)?", actor, re.I)) or
            not isinstance(route.get("planner_policy_version"), str) or not route["planner_policy_version"].strip() or
            route.get("planner_actor") != actor or route.get("planner_base") != base or route.get("planner_reason") != reason or
            route.get("planner_parent_job_id") != parent_id or route.get("worktree_base") != base or
            previous["worktree_base"] != base or route.get("worktree_job_id") == previous["worktree_job_id"] or
            route.get("worktree_lock_all") or route.get("worktree_shared_ignored_roots") or
            route.get("writable_roots") or route.get("auto_resolve") or route.get("dag_id") or
            not re.fullmatch(r"j-[0-9a-f]{8}", route["worktree_job_id"]) or
            route["worktree_branch"] != f"job/{previous['worktree_conv_branch'].removeprefix('conv/')}/{route['worktree_job_id'][2:]}"):
        raise ValueError("invalid planner identity, slot or baseline")
    same = ("intent_id", "worktree_repo", "worktree_lock_base", "worktree_conv_branch", "worktree_intent_branch")
    if any(not route.get(key) or route[key] != previous[key] for key in same):
        raise ValueError("planner slot and parent intent or repository differ")
    old, slot = (Path(local_path(r["worktree_path"])) for r in (previous, route))
    old_cwd = Path(local_path(source["cwd"]))
    if not old.is_absolute() or not slot.is_absolute() or slot / old_cwd.relative_to(old) != Path(local_path(request["cwd"])):
        raise ValueError("planner cwd does not match its original slot")
    roots = [Path(planner_relative(s, old_cwd, old, scope=True)) for s in source["scope"]]
    names = [planner_relative(name, old_cwd, old) for name in previous["required_writes"]]
    children = [planner_relative(name, Path(local_path(request["cwd"])), slot) for name in route["required_writes"]]
    if (set(children) != set(names) or len(set(n.casefold() for n in names)) != len(names) or
            any(not any(Path(name).is_relative_to(root) for root in roots) for name in names)):
        raise ValueError("required targets are ambiguous or outside the original scope")
    changes = request["changes"]
    if (not isinstance(changes, list) or len(changes) != len(names) or
            any(set(row) != {"path", "text"} or not isinstance(row["text"], str) or not row["text"] or "\0" in row["text"]
                for row in changes) or {planner_path(row["path"]) for row in changes} != set(names)):
        raise ValueError("only the original, explicit set of required text files can be delivered")
    criteria = request["criteria"]
    if (not isinstance(criteria, list) or len(criteria) != len(context["acceptance"]) or
            any(set(row) != {"index", "status", "evidence"} or type(row["index"]) is not int or
                row["status"] != "met" or not row["evidence"].strip() for row in criteria) or
            [row["index"] for row in criteria] != list(range(1, len(criteria) + 1))):
        raise ValueError("planner results must cover every acceptance item exactly once")
    fields = (*same, "worktree_path", "worktree_branch", "worktree_job_id", "worktree_base", "required_writes",
              "input_isolation_version", "worktree_copy_paths", "planner_policy_version")
    routing = {k: route[k] for k in fields if k in route}
    routing.update(planner_actor=actor, planner_parent_job_id=parent_id, planner_reason=reason, planner_base=base)
    task = {k: context[k] for k in ("owner", "task", "acceptance", "must_verify", "write") if k in context}
    task["routing"] = routing
    if reason == "model_refused":
        routing["supersedes_job_id"] = parent_id
    else:
        if route.get("supersedes_job_id"):
            raise ValueError("completed parents require a continuation")
        task["continuation"] = {"parent_job_id": parent_id, "answers": [], "resolution": "补交原单未交付的必写文件"}
    return argparse.Namespace(engine="planner", model=actor, cwd=str(slot), scope=names,
                              sandbox="workspace-write", context=task_context(task))


def start_planner_patch(request):
    parent = job_directory(request["parent_job_id"])
    reservation = parent / "planner-child.json"
    with acquire_file_lock(parent / "planner-child.lock", blocking=True):
        task = planner_task(request)
        if (parent / "planner-alternative").exists():
            raise ValueError("a continuation or replacement has already claimed the original job")
        if reservation.exists():
            with suppress(OSError, ValueError, TypeError, KeyError, argparse.ArgumentTypeError):
                record = json.loads(reservation.read_text("utf-8"))
                child = job_status(record["job_id"])
                context = child.get("context") or {}
                if (record["owner"] == context.get("owner") == task.context["owner"] and
                        context.get("routing", {}).get("planner_parent_job_id") == parent.name):
                    return {"status": child["status"], "job_id": record["job_id"], "deduplicated": True}
            return {"status": "unknown", "error_kind": "start_unconfirmed", "retryable": False}
        return start_job(task, json.dumps(request), reservation=reservation)


def planner_slot(args, query):
    routing = args.context["routing"]
    root = Path(args.cwd)
    repo = Path(local_path(routing["worktree_repo"]))
    gitdir = Path(os.fsdecode(query("rev-parse", "--absolute-git-dir")).strip())
    if (root != root.resolve(strict=True) or first_link(root) or not (root / ".git").is_file() or
            first_link(root / ".git") or first_link(gitdir) or gitdir.parent != repo / ".git" / "worktrees" or
            (gitdir / (gitdir / "commondir").read_text().strip()).resolve() != repo / ".git" or
            Path(local_path((gitdir / "gitdir").read_text().strip())) != root / ".git" or
            Path(os.fsdecode(query("rev-parse", "--show-toplevel")).strip()) != root):
        raise ValueError("planner worktree does not belong to the registered repository")
    ref = "refs/heads/" + routing["worktree_intent_branch"]
    if query("rev-parse", "--verify", ref).decode().strip() != routing["worktree_base"]:
        raise ValueError("intent branch moved after authorization")
    paths = b"".join(os.fsencode(name) + b"\0" for name in args.scope)
    if query("check-ignore", "--no-index", "--stdin", "-z", input_bytes=paths, ok_codes=(0, 1)):
        raise ValueError("ignored paths cannot be patched")
    entries = query("--literal-pathspecs", "ls-tree", "-z", "HEAD", "--", *args.scope)
    modes = {}
    for item in entries.split(b"\0"):
        if item:
            metadata, name = item.split(b"\t", 1)
            mode, kind, oid = metadata.split()
            if mode not in (b"100644", b"100755") or kind != b"blob":
                raise ValueError("only regular files can be patched")
            modes[os.fsdecode(name)] = (mode, query("cat-file", "blob", oid))
    return modes


def planner_location(stack, root, name):
    """Keep the directory descriptors alive until the complete change set has been checked and committed."""
    parent = None
    path = root
    for part in (str(root), *name.split("/")[:-1]):
        path = path / part
        if parent is not None and part not in os.listdir(parent):
            raise ValueError("planner directory is missing or its case differs")
        parent = os.open(part, os.O_RDONLY | os.O_NOFOLLOW | os.O_DIRECTORY, dir_fd=parent)
        stack.callback(os.close, parent)
        if (not os.path.samestat(os.fstat(parent), path.lstat()) or
                (path != root and any(item.casefold() == ".git" for item in os.listdir(parent)))):
            raise ValueError("planner directory changed or crosses a repository")
    leaf = Path(name).name
    names = [item for item in os.listdir(parent) if item.casefold() == leaf.casefold()]
    if names and names != [leaf]:
        raise ValueError("ambiguous file name")
    return parent, leaf


def planner_file(parent, leaf):
    try:
        info = os.stat(leaf, dir_fd=parent, follow_symlinks=False)
    except FileNotFoundError:
        return None
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or not info.st_ino:
        raise ValueError("planner target must be a regular, unlinked file")
    return info


def planner_unchanged(before, after, *, renamed=False):
    if before is None or after is None:
        return before is after
    # Reading an NTFS file from WSL updates atime. Compare identity, permissions and change times instead.
    return (os.path.samestat(before, after) and before.st_nlink == after.st_nlink == 1 and
            before.st_mode == after.st_mode and before.st_size == after.st_size and
            (renamed or before.st_ctime_ns == after.st_ctime_ns) and before.st_mtime_ns == after.st_mtime_ns)


def planner_read(parent, leaf, original):
    fd = os.open(leaf, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
    with os.fdopen(fd, "rb") as stream:
        if not planner_unchanged(original, os.fstat(fd)):
            raise ValueError("planner target identity changed")
        return stream.read()


def planner_write(parent, leaf, original, data):
    # Replacing an existing file avoids writing through a hard link added after validation.
    dest = leaf if original is None else f".planner-{uuid.uuid4().hex}"
    fd = os.open(dest, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o644, dir_fd=parent)
    with os.fdopen(fd, "wb") as stream:
        if original is not None:
            os.fchmod(fd, stat.S_IMODE(original.st_mode))
        stream.write(data)
        stream.flush()
        info = os.fstat(fd)
    if original is not None:
        expected = planner_read(parent, leaf, original)
        # Capture the actual entry at rename time. An editor can replace it after the last stat.
        saved = dest + ".original"
        os.replace(leaf, saved, src_dir_fd=parent, dst_dir_fd=parent)
        displaced = planner_file(parent, saved)
        changed = (not planner_unchanged(original, displaced, renamed=True)
                   or planner_read(parent, saved, displaced) != expected)
        # linkat publishes or restores only if the name is still vacant, including on WSL/NTFS.
        try:
            os.link(saved if changed else dest, leaf, src_dir_fd=parent, dst_dir_fd=parent, follow_symlinks=False)
        except OSError as error:
            raise ValueError(f"cannot publish {leaf} without overwriting another save; original kept at {saved}") from error
        os.unlink(dest, dir_fd=parent)
        if not changed and not planner_unchanged(displaced, planner_file(parent, saved)):
            raise ValueError(f"concurrent edit preserved at {saved}")
        os.unlink(saved, dir_fd=parent)
        if changed:
            raise ValueError("planner target changed during publication")
    written = planner_file(parent, leaf)
    if not os.path.samestat(info, written):
        raise ValueError("planner target was replaced")
    return written


def execute_planner_patch(args, prompt, job_dir):
    request = json.loads(prompt)
    routing = args.context["routing"]
    root = Path(args.cwd)
    result = {"status": "failed", "retryable": False, "cwd": args.cwd, "scope": args.scope,
              "log_dir": str(job_dir), "commands_run": 0, "attempts": 1}
    try:
        with ExitStack() as stack:
            roots = write_lock_roots(args.cwd, args.sandbox, [], args.context, args.scope)
            locks = HOME / "locks"
            locks.mkdir(parents=True, exist_ok=True)
            with acquire_file_lock(locks / "admission.lock", blocking=True):
                if earlier_writer_waiting(job_dir, roots):
                    raise ValueError("an earlier writer owns the requested scope")
                for key in sorted(roots):
                    lock = acquire_write_lock(roots[key])
                    if not lock:
                        raise ValueError("planner write lock is busy")
                    stack.enter_context(lock)
            parent = job_directory(routing["planner_parent_job_id"])
            reservation = json.loads((parent / "planner-child.json").read_text("utf-8"))
            if (reservation != {"job_id": job_dir.name, "owner": args.context["owner"]} or
                    vars(planner_task(request)) != task_record(job_dir)):
                raise ValueError("planner reservation or parent changed")
            (job_dir / "write_locks").write_text(str(time.time()))
            modes = git_on_tree(args.cwd, time.monotonic() + 30, lambda q: planner_slot(args, q),
                                restricted=True, raise_errors=True)
            baseline = worktree_commit_baseline(args.cwd, args.context)
            if not baseline or baseline[0] != routing["worktree_base"] or baseline[1] or baseline[2]:
                raise ValueError("a clean slot at the original baseline is required")
            scope = [str(root / path) for path in args.scope]
            before = snapshot(args.cwd, scope=scope)
            targets = {}
            for row in request["changes"]:
                name, data = row["path"], row["text"].encode()
                directory, leaf = planner_location(stack, root, name)
                original = planner_file(directory, leaf)
                if (original is None) != (name not in modes):
                    raise ValueError("planner target differs from the Git baseline")
                if original:
                    text = planner_read(directory, leaf, original).decode("utf-8")
                    if "\0" in text or text.replace("\r\n", "\n") != modes[name][1].decode().replace("\r\n", "\n"):
                        raise ValueError("non-text or locally modified planner target")
                    if text == row["text"]:
                        raise ValueError(f"required file would not change: {name}")
                targets[name] = (directory, leaf, original, data)
            if before is None or worktree_commit_baseline(args.cwd, args.context) != baseline:
                raise ValueError("planner baseline changed before writing")
            events = []
            check_host_grant("start-planner-patch", request)
            delivery = {"commands": [], "patches": {}, "planner_files": {}, "required_roots": scope, "planner_request": request}
            for name, (directory, leaf, original, data) in targets.items():
                if (not os.path.samestat(os.fstat(directory), (root / name).parent.lstat()) or
                        not planner_unchanged(original, planner_file(directory, leaf))):
                    raise ValueError("planner path changed after validation")
                info = planner_write(directory, leaf, original, data)
                action = "update" if original else "add"
                events.append((name, action))
                delivery["patches"][reported_path(args.cwd, name)] = (
                    max(info.st_mtime_ns, info.st_ctime_ns), action, (info.st_dev, info.st_ino))
                delivery["planner_files"][name] = (modes[name][0] if original else b"100644", data)
            result.update(files_changed(args.cwd, before, events, scope, reported=args.scope, scope_paths=scope,
                                        delivery=delivery))
            result["files_changed_source"] = "scope_snapshot+planner_events"
            if result["out_of_scope"] or delivery["changed"] != set(delivery["patches"]):
                raise ValueError("planner changes do not match the approved targets")
            result["worktree_delivery_paths"] = sorted(args.scope)
            if (vars(planner_task(request)) != task_record(job_dir) or
                    git_on_tree(args.cwd, time.monotonic() + 30, lambda q: planner_slot(args, q),
                                restricted=True, raise_errors=True) != modes):
                raise ValueError("planner authorization or baseline changed before commit")
            for name, (directory, leaf, _, _) in targets.items():
                info = planner_file(directory, leaf)
                if (not info or first_link(root / name) or not os.path.samestat(info, (root / name).lstat()) or
                        (info.st_dev, info.st_ino) != delivery["patches"][reported_path(args.cwd, name)][2]):
                    raise ValueError("planner file identity changed before commit")
            commit_worktree(args.context, job_dir, result, args, baseline=baseline, delivery=delivery)
            if not result.get("worktree_commit"):
                raise ValueError(result.get("worktree_commit_error") or "no planner commit was produced")
            criteria = [{"criterion": args.context["acceptance"][row["index"] - 1], "status": row["status"],
                         "evidence": row["evidence"]} for row in request["criteria"]]
            result.update(status="completed", structured={"summary": "规划端已补交，等待 Astra 核验", "criteria": criteria,
                          "files_changed": args.scope, "deviations": [], "unresolved": [], "blockers": []})
    except Exception as error:
        result.update(error_kind="planner_patch_failed", error=str(error)[:500], needs_manual_review=True,
                      manual_review_reason="planner_patch_failed", worktree_commit_error=str(error)[:500])
    return result


def claim_continuation(context):
    routing = context.get("routing") or {}
    parent_id = (context.get("continuation") or {}).get("parent_job_id") or routing.get("supersedes_job_id")
    if not parent_id or context.get("verification_of") or not context.get("write"):
        return True
    parent = job_directory(parent_id)
    if not (parent / "args.json").is_file():
        return True
    source = task_record(parent).get("context") or {}
    if source.get("owner") != context["owner"] or not planner_candidate(source):
        return True
    with acquire_file_lock(parent / "planner-child.lock", blocking=True):
        reservation = parent / "planner-child.json"
        if reservation.exists():
            record = json.loads(reservation.read_text("utf-8"))
            child = job_status(record["job_id"])
            if (child.get("status") not in ("failed", "cancelled") or
                    (child.get("context") or {}).get("owner") != context["owner"] or
                    child["context"].get("routing", {}).get("planner_parent_job_id") != parent_id):
                return False
        (parent / "planner-alternative").touch()
        return True


def start_planner_verification(args, prompt):
    context = args.context
    route = context["routing"]
    child_id = context["verification_of"]
    with acquire_file_lock(job_directory(child_id) / "planner-verification.lock", blocking=True):
        child = job_status(child_id)
        if (args.engine != "codex" or args.model != "codex/gpt-6.3-astra" or context["write"] or
                child["status"] != "completed" or child["task_options"].get("engine") != "planner" or
                child["context"]["owner"] != context["owner"] or not child.get("worktree_commit") or
                child["worktree_commit"] != route.get("worktree_verify_commit") or
                child["context"]["routing"]["planner_parent_job_id"] != route["planner_verify_parent"]):
            return {"status": "failed", "error_kind": "bad_arguments", "retryable": False,
                    "error": "Planner verification must use the original owner's committed snapshot and Astra"}
        running = matching_jobs(argparse.Namespace(command="list", owner=context["owner"], verification_of=child_id,
                                                 needs_attention=False, cwd=None, status="running", job_id=None))
        if running:
            return {"status": "failed", "error_kind": "verification_running", "retryable": False,
                    "error": f"Planner verification already running: {running[0]['job_id']}"}
        return start_job(args, prompt)


def start_job(args, prompt, *, reservation=None):
    if hasattr(args, "cwd"):
        cwd = args.cwd
        if (not isinstance(cwd, str) or not cwd.strip() or any(ch in cwd for ch in "\x00\r\n") or
                not os.path.isdir(cwd)):
            return {"status": "failed", "error_kind": "bad_arguments", "retryable": False,
                    "error": f"Working directory does not exist or is not a directory: {cwd!r}"}
    context = getattr(args, "context", None) or {}
    route = context.get("routing") or {}
    target = route.get("verify_fallback_target")
    if target is not None:
        actual = "gemini" if args.engine == "gemini" else args.model
        if (not context.get("verification_of") or context.get("write") is not False or target != actual or
                (args.engine == "codex" and not target.startswith("codex/")) or
                route.get("verify_fallback_reason") not in VERIFY_FALLBACK_REASONS or reservation is not None or
                route.get("planner_verify_parent") or route.get("refusal_permit_at")):
            return {"status": "failed", "error_kind": "bad_arguments", "retryable": False,
                    "error": "Fallback requires a matching read-only verification"}
        # Claim the target in the original job before publishing the child, even across host restarts.
        reservation = job_directory(context["verification_of"]) / f"verify-{quote(target, safe='')}.json"
    if reservation is None and not claim_continuation(context):
        return {"status": "failed", "error_kind": "planner_already_reserved", "retryable": False,
                "error": "A planner child has already claimed this job."}
    job_id = f"{time.strftime('%Y%m%d-%H%M%S')}-{uuid.uuid4().hex[:6]}"
    if reservation:
        try:
            record = reservation.open("x", encoding="utf-8")
        except FileExistsError:
            if target is None:
                raise
            return {"status": "failed", "error_kind": "verification_already_attempted", "retryable": False,
                    "error": "Verification fallback target already attempted for this job"}
        with record:
            json.dump({"owner": args.context["owner"], "job_id": job_id}, record)
            record.flush()
            os.fsync(record.fileno())
    if args.engine == "codex" and args.model_ab is not None:
        args.model = select_ab_model(job_id, *args.model_ab)
        args.context["routing"] = {**args.context.get("routing", {}), "ab": True, "model": args.model}
    job_dir = HOME / "jobs" / job_id
    job_dir.mkdir(parents=True)
    secrets = vars(args).pop("_secrets", None)
    if secrets:
        # A new executor cannot inherit this job's credentials after cleanup.
        args.has_secrets = True
        args.gemini_fallback_check = False
    (job_dir / "prompt.txt").write_text(prompt, "utf-8")
    task = {k: v for k, v in vars(args).items() if k not in ("command", "model_ab")}
    if IS_WIN:
        task["windows_job_containment"] = True
    (job_dir / "args.json").write_text(json.dumps(task), "utf-8")
    # Written before worker.pid, so a status that sees the pid also sees which boot it belongs to.
    boot = boot_id()
    if boot:
        (job_dir / "boot_id").write_text(boot)
    env = None
    if not IS_WIN:
        env = os.environ.copy()
        if "WSL_INTEROP" in env:
            # A leaked Relay from a short-lived wsl.exe session leaves the inherited WSL_INTEROP pointing at a dead socket.
            if os.path.exists("/run/WSL/1_interop"):
                env["WSL_INTEROP"] = "/run/WSL/1_interop"
            else:
                env.pop("WSL_INTEROP", None)
    # Windows cannot replace a PID file while another publisher is replacing it.
    with acquire_file_lock(job_dir / "process.lock", blocking=True):
        worker_cmd = [sys.executable, os.path.abspath(__file__), "_worker", job_id]
        try:
            if secrets:
                root = HOME / "secrets"
                root.mkdir(mode=0o700, exist_ok=True)
                if root.is_symlink() or root.stat().st_uid != os.getuid():
                    raise PermissionError("Unsafe runner secrets directory")
                root.chmod(0o700)
                if root.stat().st_mode & 0o077:
                    raise PermissionError("Runner secrets require a private Linux directory")
                private_secret_file(root / (job_id + ".json"), json.dumps(secrets))
                worker_cmd.append("--with-secrets")
            worker = subprocess.Popen(worker_cmd,
                                      stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                      creationflags=(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP) if IS_WIN else 0,
                                      start_new_session=not IS_WIN, close_fds=True, env=env)
        except OSError as error:
            if secrets:
                cleanup_job_secrets(job_id)
            if not secrets and args.engine not in ("gemini", "planner"):
                raise
            failure = {**job_metadata(job_dir, task=task), "status": "failed", "error_kind": "worker_start_failed",
                       "error": f"Could not start {args.engine.title()} worker: {error}",
                       "retryable": args.engine == "gemini", "attempts": 0}
            write_result(job_dir, failure)
            return {"job_id": job_id, **failure}
        record_pid(job_dir / "worker.pid", worker.pid)
    return {"job_id": job_id, "status": "running"}


PRUNE_TTL = 30 * 86400
PRUNE_FINISH_GRACE = 60


def keep_fallback_child(job_dir, result=None):
    with suppress(OSError, ValueError):
        task = task_record(job_dir)
        if task.get("engine") == "planner":
            parent = task["context"]["routing"]["planner_parent_job_id"]
            return job_directory(parent).is_dir()
        parent = (task.get("context") or {}).get("fallback_of")
        if task.get("engine") != "gemini" or not parent or parent == job_dir.name or not job_directory(parent).is_dir():
            return False
        if result is None:
            record = job_dir / "result.json"
            if not record.is_file():
                return True
            result = json.loads(record.read_text("utf-8"))
        return isinstance(result, dict) and result.get("error_kind") != "worker_start_failed"
    return False


class _MetricsPrune:
    def __init__(self):
        self.busy = False
        self.indexes = {}
        self.receipts = set()

    def recorded(self, path, key):
        if path not in self.indexes:
            keys = set()
            with suppress(FileNotFoundError), path.open("rb") as ledger:
                for line in ledger:
                    with suppress(ValueError, TypeError, KeyError):
                        keys.add(_metrics_key(json.loads(line)))
            self.indexes[path] = keys
        return key in self.indexes[path]


def _retry_pending_metrics(job_dir, *, deleting, prune):
    pending = job_dir / "metrics.pending"
    lock_path = job_dir / "reviews.lock"
    receipt = job_dir / "metrics.recorded"
    if not all(path.resolve().is_relative_to(job_dir.resolve()) for path in (pending, lock_path, receipt)):
        return False
    lock = acquire_file_lock(lock_path)
    if lock is None:
        return False
    with lock:
        try:
            result_file = job_dir / "result.json"
            if not result_file.is_file():
                return not pending.exists() and not (job_dir / "reviews.json").exists()
            result = json.loads(result_file.read_text("utf-8"))
            if not isinstance(result, dict) or not result.get("status"):
                return not pending.exists() and not (job_dir / "reviews.json").exists()
            prune.receipts = set()
            with suppress(FileNotFoundError):
                prune.receipts.update(receipt.read_text("ascii").splitlines())
            job = pending / "job"
            status = result.get("execution_status") or result["status"]
            confirmed = (_metrics_key({"job_id": job_dir.name, "status": status}) in prune.receipts
                         and not (job_dir / "risk_tier_skip.json").exists())
            if not confirmed and (deleting or job.exists()):
                if not append_job_metrics(job_dir, result, prune=prune):
                    return False
            if job.exists():
                job.unlink(missing_ok=True)
            if (job_dir / "reviews.json").exists():
                value = {**job_metadata(job_dir), **result}
                for index, entry in enumerate(read_reviews(job_dir, value)["history"], 1):
                    marker = pending / f"review-{index}"
                    if deleting or marker.exists():
                        if not append_review_metrics(job_dir, job_dir.name, entry, index, prune=prune):
                            return False
                        marker.unlink(missing_ok=True)
            if pending.exists():
                pending.rmdir()
            return True
        except (OSError, ValueError, TypeError, KeyError):
            return False


def _prune_job(directory, *, deleting, prune):
    job_dir = HOME / "jobs" / directory.name
    pending = (job_dir / "metrics.pending").exists()
    if (not deleting and not pending) or (prune.busy and pending):
        return
    if job_dir.resolve().parent != job_dir.parent.resolve():
        return
    guard = _review_guard(job_dir)
    if guard is None:
        return
    with guard:
        if _retry_pending_metrics(job_dir, deleting=deleting, prune=prune) and deleting:
            shutil.rmtree(directory, ignore_errors=True)


def prune_old(subdir, *, prune=None):
    """仅尽力清理过期结果，以及已无进程且长期没有活动的未完成任务。"""
    root = HOME / subdir
    if not root.is_dir():
        return
    prune = prune or _MetricsPrune()
    cutoff = time.time() - PRUNE_TTL
    for d in root.iterdir():
        try:
            result = d / "result.json"
            if not d.is_dir():
                continue
            if any(recorded_pid(d / name) is not None for name in ("worker.pid", "codex.pid")):
                continue
            if result.is_file():
                expired = result.stat().st_mtime < cutoff
            else:
                expired = max(p.stat().st_mtime for p in [d, *d.rglob("*")]) < cutoff
            if subdir == "jobs":
                _prune_job(d, deleting=expired and not keep_fallback_child(d), prune=prune)
            elif expired:
                shutil.rmtree(d, ignore_errors=True)
        except (OSError, ValueError):
            pass


def prune_diff_index():
    for cached in (HOME / "diff-index").glob("*"):
        with suppress(OSError):
            # Every writer replaces the index inside, which is what moves the directory's mtime.
            if cached.stat().st_mtime < time.time() - PRUNE_TTL:
                remove_tree(cached)


def storage_size(root):
    isjunction = getattr(os.path, "isjunction", None) if IS_WIN else None
    reparse_flag = getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0x400)

    def is_reparse_link(path, info=None):
        if info is None:
            info = os.lstat(path)
        if stat.S_ISLNK(info.st_mode):
            return True
        if IS_WIN:
            if isjunction is not None and isjunction(path):
                return True
            if getattr(info, "st_file_attributes", 0) & reparse_flag:
                return True
        return False

    try:
        info = os.lstat(root)
        if not stat.S_ISDIR(info.st_mode) or is_reparse_link(root, info):
            return 0
    except OSError:
        return 0
    total = 0
    for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
        if IS_WIN:
            kept = []
            for name in dirnames:
                try:
                    if not is_reparse_link(os.path.join(dirpath, name)):
                        kept.append(name)
                except OSError:
                    continue
            dirnames[:] = kept
        for name in filenames:
            try:
                info = os.lstat(os.path.join(dirpath, name))
            except OSError:
                continue
            if stat.S_ISREG(info.st_mode):
                total += info.st_size
    return total


def history_keep(context):
    pending = [context.get("fallback_of"), context.get("verification_of"),
               context.get("continuation", {}).get("parent_job_id"),
               context.get("routing", {}).get("parent_job_id")]
    keep = set()
    while pending:
        job_id = pending.pop()
        if not isinstance(job_id, str) or job_id in keep:
            continue
        keep.add(job_id)
        with suppress(OSError, ValueError, argparse.ArgumentTypeError):
            source = task_record(job_directory(job_id)).get("context") or {}
            # Use the same parent precedence as history listing.
            pending.append(source.get("fallback_of") or source.get("continuation", {}).get("parent_job_id") or
                           source.get("routing", {}).get("parent_job_id"))
    return keep


def prune_storage(max_storage_mb, keep=(), *, prune=None):
    """keep: job ids the task being started still refers to (its verification target and continuation parent)."""
    prune = prune or _MetricsPrune()
    total, finished = 0, []
    protected = set(keep)
    isjunction = getattr(os.path, "isjunction", None) if IS_WIN else None
    reparse_flag = getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0x400)

    def is_reparse_link(path):
        info = os.lstat(path)
        if stat.S_ISLNK(info.st_mode):
            return True
        if IS_WIN:
            if isjunction is not None and isjunction(path):
                return True
            if getattr(info, "st_file_attributes", 0) & reparse_flag:
                return True
        return False

    def keep_job_ancestors(job_dir):
        with suppress(OSError, ValueError, TypeError, AttributeError):
            task = json.loads((job_dir / "args.json").read_text("utf-8"))
            context = task.get("context") if isinstance(task, dict) else None
            if isinstance(context, dict):
                protected.update(history_keep(context))

    for kind in ("jobs", "runs"):
        root = HOME / kind
        try:
            if is_reparse_link(root):
                root = Path(os.path.realpath(root))
            total += storage_size(root)
            directories = list(root.iterdir())
        except OSError:
            continue
        for d in directories:
            try:
                if is_reparse_link(d) or not d.is_dir():
                    continue
                result = d / "result.json"
                value = None
                if result.is_file():
                    with suppress(OSError, ValueError):
                        parsed = json.loads(result.read_text("utf-8"))
                        if isinstance(parsed, dict) and parsed.get("status") in ("completed", "failed", "cancelled"):
                            value = parsed
                try:
                    alive = any(recorded_pid(d / name) is not None for name in ("worker.pid", "codex.pid"))
                except (OSError, ValueError):
                    alive = True
                if value is None or alive:
                    if kind == "jobs":
                        keep_job_ancestors(d)
                    continue
                if kind == "jobs" and (d.name in protected or keep_fallback_child(d, value)):
                    continue
                finished.append((result.stat().st_mtime, kind, d))
            except (OSError, ValueError):
                continue
    for _, kind, d in sorted(finished, key=lambda item: item[0]):
        if total <= max_storage_mb * 1024 ** 2:
            break
        if kind == "jobs" and d.name in protected:
            continue
        try:
            if (d / "result.json").stat().st_mtime >= time.time() - PRUNE_FINISH_GRACE:
                continue
            size = storage_size(d)
            if kind == "jobs":
                _prune_job(d, deleting=True, prune=prune)
            else:
                shutil.rmtree(d, ignore_errors=True)
            total -= size - storage_size(d)
        except OSError:
            pass


@contextmanager
def windows_doctor_scratch(parent=None):
    scratch = tempfile.TemporaryDirectory(prefix="doctor-", dir=parent)
    try:
        yield scratch.name
    finally:
        # Job accounting can reach zero before Windows releases a child's current directory.
        deadline = time.monotonic() + 2
        while True:
            try:
                scratch.cleanup()
                break
            except PermissionError as error:
                if getattr(error, "winerror", None) != 32 or time.monotonic() >= deadline:
                    raise
                time.sleep(.02)


def run_windows_diagnostic(command, scratch, env, *, timeout, label, cwd=None):
    name = "Local\\dsh-codex-" + uuid.uuid4().hex
    job = create_windows_job(name)
    try:
        # File-backed output cannot wait for EOF from a descendant that inherited stdout or stderr.
        with tempfile.TemporaryFile(dir=scratch) as stdout, tempfile.TemporaryFile(dir=scratch) as stderr:
            proc = subprocess.Popen(windows_job_command(scratch, name, command), cwd=cwd, env=env,
                                    stdin=subprocess.DEVNULL, stdout=stdout, stderr=stderr, creationflags=NO_WINDOW)
            timed_out = False
            try:
                code = proc.wait(timeout=timeout)
            except subprocess.TimeoutExpired:
                timed_out = True
            finally:
                stop_attempt(proc, job)
            stdout.seek(0)
            stderr.seek(0)
            output, errors = (stream.read().decode("utf-8", "replace") for stream in (stdout, stderr))
            if timed_out:
                detail = (errors or output).strip()
                raise TimeoutError(f"{label} timed out after {timeout:g}s"
                                   + (f"; last output: {detail[:200]}" if detail else ""))
            return subprocess.CompletedProcess(command, code, output, errors)
    finally:
        _winapi.CloseHandle(job)


def doctor(sandbox=False):
    """Inspect the runner. The explicit native sandbox check may initialize Codex's private sandbox."""
    checks = []

    def check(name, probe):
        try:
            ok, detail = probe()
        except Exception as e:
            ok, detail = False, repr(e)[:300]
        checks.append({"name": name, "ok": bool(ok), "detail": detail})

    def first_line(argv):
        if IS_WIN:
            with windows_doctor_scratch(HOME if sandbox and HOME.is_dir() else None) as scratch:
                p = run_windows_diagnostic(argv, scratch, launcher()[1], timeout=10, label="Codex version check")
        else:
            p = subprocess.run(argv, stdin=subprocess.DEVNULL, capture_output=True, text=True, errors="replace",
                               timeout=10, creationflags=NO_WINDOW)
        return p.returncode == 0, ((p.stdout or p.stderr).strip().splitlines() or [f"exit {p.returncode}"])[0][:200]

    def codex_path():
        prefix = launcher()[0]
        path = shutil.which(prefix[0]) if os.environ.get("CODEX_RUNNER_CMD") else find_codex()
        return bool(path), path or f"{prefix[0]} not found"

    def runner_home():
        existing = next(p for p in (HOME, *HOME.parents) if p.exists())
        return os.access(existing, os.W_OK | os.X_OK), str(HOME) if existing == HOME else f"{HOME} (not created yet)"

    def router():
        target = os.environ.get("CODEX_RUNNER_ROUTER_URL") or os.environ.get("CODEX_RUNNER_ROUTE_URL")
        if not target:
            return True, "not configured"
        url = urlparse(target)  # Only host and port: a route URL may embed credentials.
        reachable = router_reachable()
        port = url.port or (80 if url.scheme == "http" else 443)
        return reachable, f"{url.hostname}:{port} {'reachable' if reachable else 'unreachable'}"

    def codex_auth():  # Existence only: the file is never opened.
        present = (codex_home / "auth.json").is_file()
        return present, "auth.json exists" if present else "auth.json missing (expected with an API key or a custom provider)"

    def sandbox_launch():
        home = private_windows_path(os.environ.get("CODEX_HOME"), "CODEX_HOME")
        if not IS_WIN or not home.is_dir():
            return False, "Windows sandbox preflight requires an existing private CODEX_HOME"
        private_windows_path(HOME, "CODEX_RUNNER_HOME")
        prefix, env = launcher()
        directory = env.get("CODEX_RUNNER_PWSH_DIR")
        pwsh = str(Path(directory) / "pwsh.exe") if directory else shutil.which("pwsh.exe") or "powershell.exe"
        with windows_doctor_scratch(HOME) as cwd:
            result = run_windows_diagnostic(
                [*prefix, "sandbox", "--permission-profile", ":workspace", "--include-managed-config", "-C", cwd,
                 "--", pwsh, "-NoProfile", "-Command", "$PSVersionTable.PSVersion.ToString()"],
                cwd, env, timeout=SANDBOX_PROBE_TIMEOUT, label="Windows sandbox preflight", cwd=cwd)
        if result.returncode == 0 and result.stdout.strip():
            return True, result.stdout.strip()
        return False, (result.stderr or result.stdout).strip() or f"exit {result.returncode} without a version"

    codex_home = Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex")
    check("python", lambda: (sys.version_info >= (3, 11), sys.version.split()[0]))
    check("codex", codex_path)
    check("codex_version", lambda: first_line([*launcher()[0], "--version"]))
    check("codex_home", lambda: (codex_home.is_dir(), str(codex_home)))
    check("codex_auth", codex_auth)
    check("runner_home", runner_home)
    check("router", router)
    if not IS_WIN:
        check("bash", lambda: first_line(["bash", "--version"]))
    if sandbox:
        check("sandbox", sandbox_launch)
        probe = checks[-1]
        if not probe["ok"]:
            probe.update(error_kind="sandbox_setup_failed", detail=f"sandbox_setup_failed: {probe['detail']}")
    # codex_auth is advisory: API-key and custom-provider setups have no auth.json.
    return {"status": "completed", "ok": all(c["ok"] for c in checks if c["name"] != "codex_auth"), "checks": checks}


def main():
    if IS_WIN and sys.argv[1:2] == ["_job_exec"]:
        sys.exit(windows_job_exec(sys.argv[2], sys.argv[3], sys.argv[4:]))
    parser = Parser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True, parser_class=Parser)
    diagnostics = sub.add_parser("doctor")
    if IS_WIN:
        diagnostics.add_argument("--sandbox", action="store_true", help="Test launch in the private Windows Codex sandbox")
    run = sub.add_parser("run")
    add_task_arguments(run)
    start = sub.add_parser("start")
    sub.add_parser("start-planner-patch")
    add_task_arguments(start)
    start.add_argument("--model-ab", type=parse_model_ab, help="Assign a fresh job by job ID using [models, share]")
    start.add_argument("--max-engine-running", type=positive_int, help="Limit active Gemini jobs under the runner home")
    status = sub.add_parser("status")
    status.add_argument("job_id", type=job_identifier)
    status.add_argument("--wait", type=float, default=0)
    status.add_argument("--follow", action="store_true")
    sub.add_parser("cancel").add_argument("job_id", type=job_identifier)
    worker = sub.add_parser("_worker")
    worker.add_argument("job_id", type=job_identifier)
    worker.add_argument("--with-secrets", action="store_true")
    sub.add_parser("forget-too-big").add_argument("--cwd", required=True)
    sub.add_parser("thread-size").add_argument("thread_id")
    sub.add_parser("verification-version").add_argument("job_id", type=job_identifier)
    repeat_guard = sub.add_parser("repeat-guard")
    repeat_guard.add_argument("--cwd", default=os.getcwd())
    repeat_guard.add_argument("--repeat-failures", type=positive_int, default=REPEAT_FAILURES)
    repeat_guard.add_argument("--repeat-window-hours", type=positive_float, default=REPEAT_WINDOW_HOURS)
    listing = sub.add_parser("list")
    summary = sub.add_parser("summary")
    for command in (run, start, status, listing, summary):
        command.add_argument("--lost-after", type=float, default=LOST_AFTER, metavar="SECONDS",
                             help="Minimum inactivity before finalizing a job whose recorded processes both exited")
    for command in (listing, summary):
        command.add_argument("--cwd")
        command.add_argument("--owner")
        command.add_argument("--also-owner", action="append")
        command.add_argument("--status", choices=["running", "completed", "failed", "cancelled", "unknown"])
        command.add_argument("--needs-attention", action="store_true")
        command.add_argument("--job-id", action="append", type=job_identifier)
        command.add_argument("--thread-id")
        command.add_argument("--parent-job", type=job_identifier)
        command.add_argument("--offset", type=int, default=0)
    listing.add_argument("--limit", type=int, default=20)
    listing.add_argument("--scope-conflicts", action="store_true")
    listing.add_argument("--verification-scan", action="store_true")
    listing.add_argument("--rework-for", type=job_identifier)
    listing.add_argument("--verification-of", type=job_identifier)
    listing.add_argument("--task-key")
    listing.add_argument("--started-between", nargs=2, type=float, metavar=("START", "END"))
    summary.add_argument("--limit", type=int, default=10)
    summary.add_argument("--round-limit", type=int, default=20)
    product_query = sub.add_parser("products")
    product_query.add_argument("--owner", required=True)
    product_query.add_argument("--limit", type=int, default=10000)
    review = sub.add_parser("review")
    review.add_argument("job_id", type=job_identifier)
    review.add_argument("--reviewer", required=True)
    output = sub.add_parser("output")
    output.add_argument("job_id", type=job_identifier)
    output.add_argument("--artifact", choices=["report", "result", "context", "review", "stderr", "events", "diff"],
                        default="report")
    output.add_argument("--limit", type=int, default=4000)
    output.add_argument("--offset", type=int, default=0)
    rollback = sub.add_parser("rollback")
    rollback.add_argument("job_id", type=job_identifier)
    rollback.add_argument("--check", action="store_true", help="Only test whether the patch still reverses cleanly")
    risk_skip = sub.add_parser("record-risk-skip")
    risk_skip.add_argument("job_id", type=job_identifier)
    risk_skip.add_argument("--reason", default="")
    permit_cmd = sub.add_parser("refusal-permit")
    permit_cmd.add_argument("job_id", type=job_identifier)
    args = parser.parse_args()
    if hasattr(args, "lost_after") and not (isfinite(args.lost_after) and args.lost_after >= 0):
        parser.error("--lost-after requires nonnegative finite seconds")
    if IS_WIN and (args.command != "doctor" or args.sandbox):
        try:
            if getattr(args, "use_user_config", False):
                raise ValueError(WINDOWS_USER_CONFIG_ERROR)
            private_windows_path(HOME, "CODEX_RUNNER_HOME")
            private_windows_path(os.environ.get("CODEX_HOME"), "CODEX_HOME")
        except (OSError, ValueError) as error:
            kind = "sandbox_setup_failed" if args.command == "doctor" else "invalid_config"
            emit({"status": "failed", "error_kind": kind, "retryable": False, "error": str(error)})
            return
    if args.command != "_worker":
        sweep_secrets()
    if args.command == "doctor":
        emit(doctor(getattr(args, "sandbox", False)))
        return
    if tomllib is None:
        parser.error("Python 3.11 or newer is required")
    if args.command == "start-planner-patch":
        try:
            emit(start_planner_patch(json.loads(read_prompt(strict=True))))
        except (ValueError, KeyError, TypeError, AttributeError, argparse.ArgumentTypeError) as error:
            emit({"status": "failed", "error_kind": "invalid_planner_patch", "retryable": False, "error": str(error)})
        except OSError as error:
            emit({"status": "unknown", "error_kind": "start_unconfirmed", "retryable": False, "error": str(error)})
        return
    if args.command == "products":
        if not args.owner.strip() or not 1 <= args.limit <= 10000:
            parser.error("owner must be nonempty and limit between 1 and 10000")
        try:
            emit(products(args))
        except (OSError, ValueError) as e:
            emit({"status": "failed", "owner": args.owner, "error_kind": "invalid_record", "error": str(e), "retryable": False})
        return
    if args.command == "list" and args.started_between is not None:
        start, end = args.started_between
        if not (isfinite(start) and isfinite(end) and start <= end):
            parser.error("--started-between requires finite epoch seconds in order")
    if args.command == "thread-size":
        if not re.fullmatch(r"[0-9A-Za-z-]{8,80}", args.thread_id):
            emit({"status": "failed", "error_kind": "bad_arguments", "error": "thread_id is invalid", "retryable": False})
        else:
            emit({"status": "completed", "thread_id": args.thread_id, "last_input_tokens": thread_last_input_tokens(args.thread_id)})
        return
    if args.command == "verification-version":
        version, reason = verification_version_info(job_status(args.job_id))
        emit({"status": "completed", "verification_version": version,
              **({"verification_version_reason": reason} if reason else {})})
        return
    if args.command == "repeat-guard":
        try:
            totals, standing, changed_at = RepeatGuard(args.cwd, vars(args)).snapshot()
            emit({"status": "completed", "totals": totals, "standing": standing, "_changed_at": changed_at})
        except (OSError, ValueError, TypeError, KeyError) as e:
            emit({"status": "failed", "error_kind": "invalid_record", "error": str(e), "retryable": False})
        return
    if args.command == "forget-too-big":
        try:
            emit({"status": "completed", "removed": forget_too_big(args.cwd)})
        except (OSError, ValueError) as e:
            emit({"status": "failed", "error_kind": "invalid_record", "error": str(e), "retryable": False})
        return
    if args.command == "review":
        try:
            decision = json.loads(read_prompt(strict=True))
            emit(review_job(args, decision))
        except (OSError, ValueError, argparse.ArgumentTypeError) as e:
            parser.error("Invalid review: " + str(e))
        return
    if args.command == "rollback":
        try:
            emit(rollback_job(args))
        except (OSError, ValueError, KeyError) as e:
            emit({"status": "failed", "job_id": args.job_id, "error_kind": "invalid_record", "error": str(e),
                  "retryable": False, "rolled_back": False})
        return
    if args.command == "record-risk-skip":
        try:
            emit(record_risk_skip_job(args.job_id, args.reason))
        except (OSError, ValueError) as e:
            emit({"status": "failed", "job_id": args.job_id, "error_kind": "invalid_record", "error": str(e),
                  "retryable": False})
        return
    if args.command == "refusal-permit":
        try:
            emit(issue_refusal_permit(args.job_id, json.loads(read_prompt(strict=True))))
        except (OSError, ValueError, KeyError, TypeError, argparse.ArgumentTypeError) as e:
            emit({"status": "failed", "job_id": args.job_id, "error_kind": "bad_arguments", "error": str(e),
                  "retryable": False})
        return
    if args.command in ("list", "summary", "output"):
        # Whole-history scans ask for everything at once: each page re-reads every matching job to sort it.
        maximum = {"output": 8000, "list": 5000}.get(args.command, 100)
        if args.offset < 0 or not 1 <= args.limit <= maximum:
            parser.error(f"offset must be nonnegative and limit between 1 and {maximum}")
    if args.command == "summary":
        if not 1 <= args.round_limit <= 1000:
            parser.error("round-limit must be between 1 and 1000")
        try:
            emit(summarize_jobs(args))
        except (OSError, ValueError) as e:
            emit({"status": "failed", "error_kind": "invalid_record", "error": str(e), "retryable": False})
        return
    if args.command in ("list", "output"):
        try:
            emit(list_jobs(args) if args.command == "list" else job_output(args))
        except (OSError, ValueError) as e:
            value = {"status": "failed", "error_kind": "invalid_record", "error": str(e), "retryable": False}
            emit({**value, **review_summary(value)})
        return
    if args.command in ("run", "start"):
        args.cwd = os.path.realpath(local_path(args.cwd))
        prompt = read_task_input(args, parser)
        context = getattr(args, "context", None) or {}
        if (context.get("routing") or {}).get("planner_parent_job_id"):
            parser.error("planner jobs require start-planner-patch")
        fallback_of = context.get("fallback_of")
        if fallback_of and (args.command != "start" or args.engine != "gemini" or args.resume or
                            (context.get("continuation") or {}).get("parent_job_id", fallback_of) != fallback_of):
            parser.error("fallback_of requires a fresh Gemini start linked to the same parent")
        if args.agy_account_ids and not args.agy_pool:
            parser.error("--agy-account-id requires --agy-pool")
        if args.engine == "gemini":
            if not args.agy_command:
                parser.error("--engine gemini requires --agy-command")
            if args.gemini_fallback_check:
                parser.error("--gemini-fallback-check is for Codex")
        elif (args.agy_command or args.agy_proxy or args.agy_home or args.agy_pool or args.agy_primary_home or
              getattr(args, "max_engine_running", None)):
            parser.error("--agy-command, --agy-proxy, --agy-home, --agy-pool, --agy-primary-home and --max-engine-running "
                         "require --engine gemini")
        if args.engine == "codex" and getattr(args, "model_ab", None) is not None:
            if not context or args.model is not None or args.resume or context.get("continuation") or context.get("verification_of"):
                parser.error("--model-ab requires a new contextual task without a model override")
        if args.command == "start" or args.max_storage_mb is not None:
            prune = _MetricsPrune()
            prune_old("jobs", prune=prune)
            prune_old("runs")
            prune_diff_index()
        if args.max_storage_mb is not None and (args.command != "start" or args.engine != "gemini"):
            prune_storage(args.max_storage_mb, history_keep(context), prune=prune)

    if args.command == "run":
        run_dir = HOME / "runs" / f"{time.strftime('%Y%m%d-%H%M%S')}-{uuid.uuid4().hex[:6]}"
        run_dir.mkdir(parents=True)
        if writer(args.sandbox, getattr(args, "context", None)):
            task = {k: getattr(args, k) for k in ("cwd", "sandbox", "writable_roots")}
            if args.scope:
                task["scope"] = args.scope
            (run_dir / "write-lock.json").write_text(json.dumps(task), "utf-8")
        boot = boot_id()
        if boot:
            (run_dir / "boot_id").write_text(boot)
        record_pid(run_dir / "worker.pid", os.getpid())
        args.retain_windows_job = IS_WIN
        result = execute(args, prompt, run_dir)
        result.update(review_summary(result))
        write_task_result(args, run_dir, result)
        emit(result)
        sys.exit(0 if result["status"] == "completed" else 1)

    if args.command == "start":
        if context.get("verification_of") and (context.get("routing") or {}).get("planner_verify_parent"):
            result = start_planner_verification(args, prompt)
        elif args.engine == "gemini":
            locks = HOME / "locks"
            locks.mkdir(parents=True, exist_ok=True)
            with acquire_file_lock(locks / "gemini-start.lock", blocking=True):
                result = gemini_admission(args)
                if result is None:
                    if args.max_storage_mb is not None:
                        prune_storage(args.max_storage_mb, history_keep(context), prune=prune)
                    result = start_job(args, prompt)
        else:
            result = start_job(args, prompt)
        emit(result)
        return

    if args.command == "_worker":
        job_dir = HOME / "jobs" / args.job_id
        if IS_WIN:
            if args.with_secrets:
                parser.error("Secrets require WSL runner start")
            try:
                task = argparse.Namespace(**json.loads((job_dir / "args.json").read_text("utf-8")))
                if getattr(task, "use_user_config", False):
                    raise ValueError(WINDOWS_USER_CONFIG_ERROR)
            except (OSError, ValueError, TypeError) as error:
                emit({"status": "failed", "job_id": args.job_id, "error_kind": "invalid_config",
                      "error": str(error), "retryable": False})
                return
        with acquire_file_lock(job_dir / "process.lock", blocking=True):
            if not IS_WIN:
                task = argparse.Namespace(**json.loads((job_dir / "args.json").read_text("utf-8")))
                if getattr(task, "engine", None) == "planner":
                    try:
                        (job_dir / "planner-running").touch(exist_ok=False)
                    except FileExistsError:
                        return
            if recorded_pid(job_dir / "worker.pid") != os.getpid():
                record_pid(job_dir / "worker.pid", os.getpid())
        task.retain_windows_job = IS_WIN
        token = None
        try:
            if args.with_secrets:
                token = _job_redactor.set(load_job_secrets(task, args.job_id))
            handler = execute_planner_patch if getattr(task, "engine", None) == "planner" else execute
            result = handler(task, (job_dir / "prompt.txt").read_text("utf-8"), job_dir)
        except Exception as e:
            result = {"status": "failed", "error_kind": "runner_error", "error": repr(e), "retryable": False}
        finally:
            warning = secret_cleanup_warning(args.job_id) if args.with_secrets else {}
        result.update(warning)
        try:
            result = {**job_metadata(job_dir, thread_id=result.get("thread_id"),
                                     conversation_id=result.get("conversation_id"),
                                     agy_home=(result.get("task_options") or {}).get("agy_home")), **result}
            result.update(review_summary(result))
            write_task_result(task, job_dir, result)
        except Exception as e:
            # Codex may have finished and changed files: a missing result would read as a dead worker to retry.
            with acquire_file_lock(job_dir / "process.lock", blocking=True):
                if (job_dir / "result.json").exists():
                    return
                # Keep the safety and provenance fields even if the full report could not be serialized.
                failure = {key: value for key, value in result.items()
                           if key in ("thread_id", "conversation_id", "task_options", "context", "sandbox", "cwd",
                                      "secret_cleanup_error")
                           or key.startswith(("cleanup_", "verification_", "diff_", "evidence_"))}
                failure.update(status="failed", retryable=False, log_dir=str(job_dir))
                if result.get("cleanup_pending") or result.get("error_kind") == "process_cleanup_failed":
                    failure.update(error_kind="process_cleanup_failed", cleanup_pending=True, error=result.get("error"))
                elif result.get("error_kind") == "verification_tree_changed":
                    failure.update(error_kind="verification_tree_changed", error=result.get("error"))
                else:
                    failure.update(error_kind="runner_error",
                                   error=f"Saving the result failed after execution ended as {result.get('status')!r}: {repr(e)[:500]}")
                if (job_dir / CANCEL_REQUEST).exists():
                    mark_task_cancelled(job_dir, failure, getattr(task, "engine", None))
                try:
                    failure.update(review_summary(failure))
                except Exception:  # The summary itself can be the original failure.
                    failure.update(execution_status=failure["status"], review_status="needs_attention")
                write_result(job_dir, failure)
        finally:
            if token is not None:
                _job_redactor.reset(token)
        return

    if args.command == "status":
        interval = max(1, args.wait) if args.follow else args.wait
        deadline = time.monotonic() + interval
        while True:
            with suppress(OSError, ValueError):
                late_diff(job_directory(args.job_id))
            current = job_status(args.job_id, lost_after=args.lost_after)
            now = time.monotonic()
            if current["status"] != "running" or now >= deadline:
                emit(current)
                if not args.follow or current["status"] != "running":
                    return
                deadline = now + interval
            if IS_WIN:
                wait_for_windows_receipt(job_directory(args.job_id))
            else:
                time.sleep(1)

    if args.command == "cancel":
        job_dir = job_directory(args.job_id)
        pid_file = job_dir / "worker.pid"
        # After a restart the worker is gone and its recorded pids may name other processes: kill nothing.
        if (job_dir / "result.json").exists() or not pid_file.exists() or not same_boot(job_dir):
            emit(job_status(args.job_id))
            return
        with acquire_file_lock(job_dir / "process.lock", blocking=True):
            if (job_dir / "result.json").exists():
                emit(job_status(args.job_id))
                return
            task = {}
            with suppress(OSError, ValueError):
                task = task_record(job_dir)
            # The caller can die while PowerShell continues terminating the Windows Job.
            (job_dir / CANCEL_REQUEST).touch()
            if task.get("engine") == "gemini" and windows_agy(task.get("agy_command")):
                phase = runner_activity(job_dir / "events.jsonl")["phase"]
                if phase not in (None, "lock_wait", "engine_wait") or (job_dir / "codex.pid").exists():
                    if not confirm_agy_stopped(job_dir):
                        emit({"job_id": args.job_id, "status": "monitor_failed", "error_kind": "cancel_unconfirmed",
                              "error": "The Windows Gemini process tree has not confirmed termination.", "retryable": True})
                        return
            # With a diff to finish, hold admission: the killed worker frees its write locks, and a queued writer
            # must not change the tree before the final tree is recorded.
            (HOME / "locks").mkdir(parents=True, exist_ok=True)
            admission = acquire_file_lock(HOME / "locks" / "admission.lock", blocking=True) \
                if (job_dir / "diff-base.json").exists() else None
            try:
                if IS_WIN:
                    try:
                        stopped = stop_windows_task(job_dir)
                    except (OSError, ValueError) as error:
                        emit({"status": "failed", "job_id": args.job_id, "error_kind": "process_cleanup_failed",
                              "retryable": False, "error": str(error)})
                        return
                else:
                    pid = recorded_pid(job_dir / "codex.pid")
                    if pid is not None:
                        kill_tree(pid)
                    # Stop Codex before its worker: orphaning an exited leader can reap its recorded identity.
                    worker_pid = recorded_pid(pid_file)
                    stopped = worker_pid is not None
                    if stopped:
                        kill_tree(worker_pid)
                if not stopped:
                    emit(job_status(args.job_id))
                    return
                # SIGKILL bypasses the worker's finally block.
                warning = secret_cleanup_warning(args.job_id)
                # The worker may have published its result after the initial check, before it was killed.
                if not (job_dir / "result.json").exists():
                    result = job_metadata(job_dir, finished_at=time.time())
                    result.update(warning)
                    mark_task_cancelled(job_dir, result, task.get("engine"))
                    result.update(review_summary(result))
                    write_result(job_dir, result)
            finally:
                if admission is not None:
                    admission.close()
        emit({**job_status(args.job_id), **warning})


if __name__ == "__main__":
    main()
