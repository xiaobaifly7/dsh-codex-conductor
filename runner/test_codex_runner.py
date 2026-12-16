"""Fault-injection tests for codex_runner.py. They use a fake Codex, so they spend no model quota."""
import argparse
import errno
import importlib.util
import io
import json
import os
import shutil
import statistics
import subprocess
import sys
import tempfile
import textwrap
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager, nullcontext
from pathlib import Path
from threading import Event, current_thread
from types import SimpleNamespace
from unittest import mock

RUNNER = Path(__file__).with_name("codex_runner.py")

FAKE_CODEX = textwrap.dedent(r"""
    import atexit, json, os, subprocess, sys, time
    from pathlib import Path

    state = Path(os.environ["FAKE_STATE"])
    state.mkdir(exist_ok=True)
    calls = len(list(state.glob("call-*.json")))
    mode = os.environ["FAKE_MODE"]
    if mode == "stall_before_stdin":
        child = subprocess.Popen([sys.executable, "-B", "-c", "import time; time.sleep(300)"])
        (state / "child.pid").write_text(str(child.pid))
        time.sleep(6)
    prompt = sys.stdin.buffer.read()
    (state / f"call-{calls}.json").write_text(json.dumps({"argv": sys.argv[1:], "prompt": prompt.decode("utf-8")}))

    def say(**ev):
        print(json.dumps(ev), flush=True)

    def finish(text="done"):
        say(type="item.completed", item={"type": "agent_message", "text": text})
        say(type="turn.completed", usage={"input_tokens": 1})

    if mode == "fault_logging":
        child = subprocess.Popen([sys.executable, "-B", "-c", "import time; time.sleep(300)"])
        (state / "child.pid").write_text(str(child.pid))
    say(type="thread.started", thread_id="thread-1")
    if mode == "retry_before_turn" and calls == 0:
        say(type="error", message="connection reset before prompt submission")
        sys.exit(1)
    say(type="turn.started")
    if mode == "warnings_then_ok":
        say(type="item.completed", item={"type": "error", "message": "Codex is ignoring 2 unrecognized settings"})
        finish()
    elif mode == "invalid_windows_path_report":
        finish(r'{"summary": "D:\docs\log.txt"}')
    elif mode == "literal_newline_report":
        finish('{"summary":"ok","criteria":[{"criterion":"checked","status":"met","evidence":"first\nsecond"}],'
               '"files_changed":[],"deviations":[],"unresolved":[]}')
    elif mode in ("fixture_report", "relative_schema"):
        if mode == "relative_schema":
            json.loads(Path(sys.argv[sys.argv.index("--output-schema") + 1]).read_text("utf-8"))
        finish(Path(os.environ["FAKE_REPORT"]).read_text(encoding="utf-8"))
    elif mode == "execution_evidence_write":
        line = next(line for line in prompt.decode("utf-8").splitlines() if line.startswith("External evidence directory (absolute): "))
        evidence = Path(json.loads(line.split(": ", 1)[1]))
        target = evidence / "observation.txt"
        target.write_text("observation\n", encoding="utf-8")
        say(type="item.completed", item={"type": "file_change", "changes": [{"path": str(target), "kind": "add"}]})
        finish()
    elif mode == "verification_temp_test":
        status = "blocked"
        if 'sandbox_mode="workspace-write"' in sys.argv:
            line = prompt.decode("utf-8").splitlines()[0]
            assert line.startswith("Verification project directory (absolute): ")
            project = Path(json.loads(line.split(": ", 1)[1]))
            assert project.is_absolute() and (project / "temp_check.py").is_file()
            scratch = Path.cwd().resolve()
            assert not scratch.is_relative_to(project)
            assert "sandbox_workspace_write.writable_roots=[]" in sys.argv
            assert "sandbox_workspace_write.exclude_slash_tmp=true" in sys.argv
            assert Path(os.environ["TMPDIR"]).resolve().is_relative_to(scratch)
            assert os.environ["PYTHONDONTWRITEBYTECODE"] == "1"
            assert os.environ["PYTEST_ADDOPTS"] == "-p no:cacheprovider"
            assert Path(os.environ["COVERAGE_FILE"]).parent == Path(os.environ["TMPDIR"])
            checked = subprocess.run([sys.executable, "-m", "unittest", "temp_check"], cwd=project)
            status = "met" if checked.returncode == 0 else "not_met"
        finish(json.dumps({"summary": status, "criteria": [
            {"criterion": "run the check", "status": status, "evidence": status}
        ], "files_changed": [], "deviations": [], "unresolved": []}))
    elif mode == "repeat_guard_start":
        if "resume" not in sys.argv:
            say(type="item.started", item={"id": "step", "type": "command_execution",
                                           "command": "Invoke-StepE -Log latest.log", "status": "in_progress"})
        finish()
    elif mode == "nonzero_after_completed":
        finish()
        sys.exit(1)
    elif mode in ("sandbox_setup_failed", "exit_minus_one"):
        output = "ordinary command failure"
        if mode == "sandbox_setup_failed":
            output = ("Failed to create unified exec process: orchestrator_helper_incomplete: "
                      "setup helper exited successfully before setup completed")
        say(type="item.completed", item={
            "type": "command_execution", "exit_code": -1, "status": "failed",
            "aggregated_output": output,
        })
        finish()
        time.sleep(.25)  # Let the worker process the command event before the pipe reader observes exit.
        (state / "exit-time").write_text(str(time.time()))
    elif mode == "exit0_without_completion":
        sys.exit(0)
    elif mode == "close_stdout_then_hang":
        os.close(sys.stdout.fileno())
        time.sleep(300)
    elif mode == "fault_logging":
        time.sleep(300)
    elif mode == "hang_with_child":
        child = subprocess.Popen([sys.executable, "-B", "-c", "import time; time.sleep(300)"])
        (state / "child.pid").write_text(str(child.pid))
        time.sleep(300)
    elif mode == "scoped_write_repo":
        Path("a.txt").write_bytes(b"changed\n")
        Path("new.txt").write_bytes(b"new\n")
        Path("gone.txt").write_bytes(b"back again\n")
        Path("unscoped.txt").write_bytes(b"outside the scope\n")
        finish()
    elif mode in ("repo_edit", "repo_edit_hang"):
        Path("a.txt").write_bytes(b"changed\n")
        Path("new.txt").write_bytes(b"new\n")
        Path("gone.txt").unlink()
        Path("ignored.log").write_bytes(b"noise\n")
        Path("../outside.txt").write_bytes(b"outside the task directory\n")
        if mode == "repo_edit_hang":
            (state / "edited").touch()
            time.sleep(300)
        finish()
    elif mode in ("verification_overwrite", "verification_sibling"):
        target = Path("a.txt") if mode == "verification_overwrite" else Path("../outside.txt")
        target.write_bytes(b"changed by verifier\n")
        finish()
    elif mode in ("log_append", "log_new_file"):
        # A watcher appending to its log under the scope directory, or a file that was not there before.
        with Path("logs/watch.out" if mode == "log_append" else "logs/new.out").open("ab") as file:
            file.write(b"tick\n")
        finish()
    elif mode == "log_rewrite":
        Path("logs/watch.out").write_bytes(b"rewritten and longer\n")  # grows, but its first bytes changed
        finish()
    elif mode == "write_file":
        Path("new.txt").write_bytes(b"written by the job\n")
        say(type="item.completed", item={"type": "file_change", "changes": [{"path": "new.txt", "kind": "update"}]})
        finish()
    elif mode in ("sqlite_read", "sqlite_write"):
        # Reading a WAL database rewrites its -shm index; writing changes the database itself.
        if mode == "sqlite_read":
            Path("data.db-shm").write_bytes(b"rewritten by the verifier\n")
        else:
            Path("data.db").write_bytes(b"SQLite format 3\0\x02\x02changed rows\n")
        finish()
    elif mode == "verification_overwrite_large":
        target = Path("a.txt")
        info = target.stat()
        with target.open("r+b") as file:
            file.write(b"y")
        os.utime(target, ns=(info.st_atime_ns, info.st_mtime_ns + 2_000_000_000))
        finish()
    elif mode == "hang_with_detached_child":
        child = subprocess.Popen([sys.executable, "-B", "-c", "import time; time.sleep(300)"], start_new_session=True,
                                 stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        (state / "child.pid").write_text(str(child.pid))
        time.sleep(300)
    elif mode == "hang_with_orphan":
        launcher = ("import os, subprocess, sys\n"
                    "child = subprocess.Popen([sys.executable, '-B', '-c', 'import time; time.sleep(300)'], "
                    "stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)\n"
                    "print(os.getpid(), child.pid)")
        parent, child = subprocess.check_output([sys.executable, "-B", "-c", launcher], text=True).split()
        (state / "parent.pid").write_text(parent)
        (state / "child.pid").write_text(child)
        time.sleep(300)
    elif mode == "hang_after_completed":
        child = subprocess.Popen([sys.executable, "-B", "-c", "import time; time.sleep(300)"])
        (state / "child.pid").write_text(str(child.pid))
        finish()
        time.sleep(300)
    elif mode == "fast_exit":
        atexit.register(lambda: (state / "exit-time").write_text(str(time.time())))
        finish()
    elif mode == "split_output":
        say(type="item.completed", item={"type": "agent_message", "text": "x" * 20000})
        sys.stdout.write('{"type":"turn.completed","usage":{"input_tokens":1}}')
    elif mode in ("transient_then_ok", "transient_with_inherited_group_child",
                  "success_with_inherited_group_child", "success_with_open_stdout", "invalid_report_with_background"):
        if calls == 0:
            say(type="item.completed", item={"id": "command-0", "type": "command_execution", "status": "completed"})
            if mode != "transient_then_ok":
                child = subprocess.Popen([sys.executable, "-B", "-c", "import time; time.sleep(300)"],
                                         stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                         stdout=None if mode == "success_with_open_stdout" else subprocess.DEVNULL)
                (state / "child.pid").write_text(str(child.pid))
            if mode.startswith("transient"):
                say(type="error", message="stream disconnected before completion")
                say(type="turn.failed", error={"message": "stream disconnected before completion"})
                sys.exit(1)
        if mode == "success_with_open_stdout":
            atexit.register(lambda: (state / "exit-time").write_text(str(time.time())))
        finish("{}" if mode == "invalid_report_with_background" else "done")
    elif mode in ("retry_before_turn", "retry_after_warning"):
        if calls == 0:
            say(type="item.completed", item={"type": "error", "message": "unrecognized configuration"})
            say(type="error", message="connection reset before recording input")
            sys.exit(1)
        finish()
    elif mode == "hung_command_then_report":
        if calls == 0:
            say(type="item.started", item={"id": "a", "type": "command_execution", "status": "in_progress"})
            time.sleep(300)
        finish(os.environ["FAKE_REPORT_TEXT"])
    elif mode in ("silent_command", "parallel_commands", "completed_command_idle", "active_command_timeout"):
        say(type="item.started", item={"id": "a", "type": "command_execution", "status": "in_progress"})
        if mode == "parallel_commands":
            say(type="item.started", item={"id": "b", "type": "command_execution", "status": "in_progress"})
            say(type="item.completed", item={"id": "b", "type": "command_execution", "status": "completed"})
        say(type="item.completed", item={"id": "r", "type": "reasoning", "text": "Waiting for command"})
        if mode == "active_command_timeout":
            time.sleep(300)
        if mode != "completed_command_idle":
            time.sleep(1.2)
        say(type="item.completed", item={"id": "a", "type": "command_execution", "status": "completed"})
        if mode == "completed_command_idle":
            child = subprocess.Popen([sys.executable, "-B", "-c", "import time; time.sleep(300)"],
                                     stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            (state / "child.pid").write_text(str(child.pid))
            time.sleep(300)
        finish()
    elif mode == "permanent":
        say(type="turn.failed", error={"message": "401 Unauthorized"})
        sys.exit(1)
    elif mode == "refused_turn":
        say(type="thread.started", thread_id="THREAD-REFUSED")
        say(type="turn.failed", error={"message": "This content was flagged for possible example risk. "
                                                  "If this seems wrong, try rephrasing your request."})
        sys.exit(1)
    elif mode in ("mcp_then_bad_request", "search_then_bad_request"):
        say(type="thread.started", thread_id="THREAD-BAD")
        if mode == "mcp_then_bad_request":
            say(type="item.started", item={"id": "t1", "type": "mcp_tool_call", "server": "s", "tool": "write", "status": "in_progress"})
        else:
            say(type="item.completed", item={"id": "t1", "type": "web_search", "query": "x"})
        say(type="turn.failed", error={"message": '{"error":{"code":null,"message":"Codex: Bad Request",'
                                                  '"param":null,"type":"invalid_request_error"}}'})
        sys.exit(1)
    elif mode == "bad_request":
        say(type="thread.started", thread_id="THREAD-BAD")
        say(type="turn.failed", error={"message": '{"error":{"code":null,"message":"Codex: Bad Request",'
                                                  '"param":null,"type":"invalid_request_error"}}'})
        sys.exit(1)
    elif mode == "fallback_stderr":
        print("connection reset", file=sys.stderr)
        sys.exit(1)
    elif mode in ("fallback_event", "fallback_retry_write", "fallback_local_error", "fallback_unreported_file"):
        if mode == "fallback_unreported_file":
            first = prompt.decode("utf-8").splitlines()[0]
            project = Path(json.loads(first.split(": ", 1)[1])) if first.startswith("Project directory (absolute): ") else Path.cwd()
            (project / "real-change.txt").write_text("changed")
        if mode == "fallback_event":
            say(type="item.updated", item={"type": "file_change", "changes": [{"path": "rewritten.txt"}]})
        if mode == "fallback_retry_write":
            target = Path(".git/ignored-change")
            if calls == 0:
                target.write_text("first attempt")
                say(type="turn.failed", error={"message": "connection reset"})
                sys.exit(1)
            target.unlink()
        error = "unrecognized setting" if mode == "fallback_local_error" else "Codex: Bad Request"
        say(type="turn.failed", error={"message": error})
        sys.exit(1)
    elif mode == "retry_notice_then_ok":
        say(type="error", message="Reconnecting... 1/5")
        finish()
    elif mode == "reconnect_forever":
        child = subprocess.Popen([sys.executable, "-B", "-c", "import time; time.sleep(300)"])
        (state / "child.pid").write_text(str(child.pid))
        while True:
            say(type="error", message="Reconnecting... waiting for network")
            time.sleep(0.5)
    elif mode == "reconnect_refused":
        child = subprocess.Popen([sys.executable, "-B", "-c", "import time; time.sleep(300)"])
        (state / "child.pid").write_text(str(child.pid))
        while True:
            say(type="error", message="Reconnecting... 1/5 (stream disconnected before completion: "
                "the model refused this request (safety filter: example_policy))")
            time.sleep(0.5)
    elif mode == "scoped_write":
        Path("keep/a.txt").write_text("changed by a shell command")
        say(type="item.completed", item={"type": "file_change",
                                         "changes": [{"path": os.path.join(os.getcwd(), "keep", "a.txt"), "kind": "update"},
                                                     {"path": os.path.join(os.getcwd(), "other.txt"), "kind": "update"}]})
        finish()
    elif mode == "delivery_patch":
        target = Path(os.environ["FAKE_PATCH"])
        action = os.environ["FAKE_ACTION"]
        if action == "delete_gated":
            (state / "ready").touch()
            deadline = time.monotonic() + 30
            while not (state / "release").exists() and time.monotonic() < deadline:
                time.sleep(.01)
        if action.startswith("delete"):
            target.unlink()
            if action == "delete_parent":
                target.parent.rmdir()
        else:
            target.write_bytes(b"patch")
        say(type="item.completed", item={"type": "file_change", "status": "completed",
            "changes": [{"path": str(target), "kind": "delete" if action.startswith("delete") else "update"}]})
        if action == "gated":
            deadline = time.monotonic() + 30
            while not (state / "release").exists() and time.monotonic() < deadline:
                time.sleep(.01)
        finish(os.environ.get("FAKE_REPORT_TEXT", "done"))
    elif mode in ("gated_ok", "gated_patch", "gated_command", "gated_read"):
        if mode == "gated_patch":
            Path("mine.txt").write_bytes(b"patch")
            Path("a.txt").write_bytes(b"temporary")
            Path("gone.txt").write_bytes(b"temporary")
            say(type="item.completed", item={"type": "file_change", "status": "completed",
                "changes": [{"path": "mine.txt", "kind": "add"}, {"path": "a.txt", "kind": "update"},
                            {"path": "gone.txt", "kind": "update"}]})
        if mode == "gated_command":
            command = {"type": "command_execution", "id": "shell", "command": "echo command > mine.txt"}
            say(type="item.started", item={**command, "status": "in_progress"})
            subprocess.run([sys.executable, "-B", "-c", "from pathlib import Path; Path('mine.txt').write_bytes(b'command')"],
                           check=True)
            say(type="item.completed", item={**command, "status": "completed", "exit_code": 0})
        active = state / "writer-active"
        active.mkdir()  # A second model running concurrently must fail the test.
        try:
            (state / f"ready-{calls}").touch()
            deadline = time.monotonic() + 120
            while not (state / f"release-{calls}").exists():
                if time.monotonic() >= deadline:
                    raise RuntimeError("test release gate timed out")
                time.sleep(.01)
            if mode == "gated_read":
                command = {"type": "command_execution", "id": "inspect", "command": "cat other.txt"}
                say(type="item.started", item={**command, "status": "in_progress"})
                Path("other.txt").read_bytes()
                say(type="item.completed", item={**command, "status": "completed", "exit_code": 0})
            finish(os.environ.get("FAKE_REPORT_TEXT", "done"))
        finally:
            active.rmdir()
    elif mode == "slow_ok":
        time.sleep(float(os.environ.get("FAKE_SLEEP", "4")))
        finish()
""")


FAKE_AGY = textwrap.dedent(r"""
    import json, os, sys, time
    from pathlib import Path

    def say(**event):
        print(json.dumps(event), flush=True)

    argv = sys.argv[1:]
    mode = os.environ["FAKE_AGY_MODE"]
    request = json.loads(sys.stdin.readline())
    conversation = argv[argv.index("--conversation") + 1] if "--conversation" in argv else "agy-conversation-1"
    assert request["event"] == "user"
    say(event="init", conversation_id=conversation)
    Path(os.environ["FAKE_AGY_CALL"]).write_text(json.dumps({
        "argv": argv, "prompt": request["message"]["content"], "proxy": os.environ.get("HTTPS_PROXY"),
        "home": [os.environ.get("HOME"), os.environ.get("USERPROFILE")],
        "pid": os.getpid(),
    }), encoding="utf-8")
    if mode == "hang":
        time.sleep(300)
    if mode == "unknown_first" and os.environ["HOME"] == os.environ["UNKNOWN_ACCOUNT_HOME"]:
        print("invalid model selection: model gemini-4-neon-high is not recognized as a known model", file=sys.stderr)
        sys.exit(1)
    if mode == "deny":
        print("command blocked by permissions", file=sys.stderr, flush=True)
    if mode in ("failed_usage", "foreign_usage"):
        say(event="result", result={"status": "ERROR", "error": "provider unavailable",
            "conversation_id": conversation if mode == "failed_usage" else "other-conversation",
            "usage": {"input_tokens": 20, "output_tokens": 3, "total_tokens": 23}})
        sys.exit(1)
    if mode in ("provider_error", "stderr_error"):
        error = json.loads(os.environ["FAKE_AGY_ERROR"])
        if mode == "stderr_error":
            print(error if isinstance(error, str) else json.dumps(error), file=sys.stderr, flush=True)
        else:
            say(event="result", result={"status": "ERROR", "error": error})
        sys.exit(1)
    if mode == "write_denied_then_report" and "--conversation" not in argv:
        say(event="step_update", step_update={"step_type": "tool", "error": {
            "code": "PERMISSION_DENIED", "message": 'a tool required the "write_file" permission that headless mode cannot prompt for'}})
        sys.exit(1)
    if mode == "filter_block":
        say(event="result", result={"status": "SUCCESS", "conversation_id": conversation, "response":
            "This request was blocked by Gemini's filters. They can occasionally trigger by mistake. Please try rephrasing your prompt."})
        sys.exit(0)
    if mode == "refusal":
        say(event="result", result={"status": "SUCCESS", "conversation_id": conversation, "response": json.dumps({
            "summary": "抱歉，我无法满足您的请求。我不能协助这类操作。", "criteria": [], "files_changed": [], "deviations": [],
            "unresolved": [], "blockers": [{"id": "safety-refusal", "kind": "task_conflict", "message": "refused",
                                            "question": "", "resolution": ""}]}, ensure_ascii=False)})
        sys.exit(0)
    if mode == "prose":
        say(event="result", result={"status": "SUCCESS", "response": "done, all checks pass",
                                    "conversation_id": conversation, "usage": {"input_tokens": 5}})
        sys.exit(0)
    report = json.loads(os.environ["FAKE_AGY_REPORT"])
    say(event="result", result={"status": "SUCCESS", "structured_output": report,
                                "conversation_id": conversation, "usage": {"input_tokens": 5}})
""")


def alive(pid):
    if os.name != "nt":
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return False
        try:
            return Path(f"/proc/{pid}/stat").read_text().split()[2] != "Z"  # a killed, unreaped child is gone
        except OSError:
            return False
    import codex_runner
    try:
        codex_runner.proc_start(pid)
    except ProcessLookupError:
        return False
    return True


def task_prompt(prompt):
    if prompt.startswith("Project directory (absolute): "):
        prompt = prompt.split("\n\n", 1)[1]
    return prompt.split("\n\nExternal evidence directory (absolute):", 1)[0].split("\n本单没有证据目录", 1)[0]


class RunnerTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.started_jobs = set()
        root = Path(self.tmp.name)
        self.fake = root / "fake_codex.py"
        self.fake.write_text(FAKE_CODEX)
        self.state = root / "state"
        self.cwd = root / "work"
        self.cwd.mkdir()
        (root / "isolated-codex-home").mkdir()
        self.env = dict(os.environ, CODEX_RUNNER_HOME=str(root / "home"), FAKE_STATE=str(self.state),
                        CODEX_RUNNER_CMD=json.dumps([sys.executable, "-B", str(self.fake)]),
                        CODEX_RUNNER_ROUTER_URL="", CODEX_RUNNER_ROUTE_URL="",
                        CODEX_HOME=str(root / "isolated-codex-home"), PYTHONDONTWRITEBYTECODE="1")
        environment = mock.patch.dict(os.environ, self.env)
        environment.start()
        self.addCleanup(environment.stop)

    def tearDown(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        for job_dir in self.started_jobs:
            with codex_runner.acquire_file_lock(job_dir / "process.lock", blocking=True):
                for name in ("codex.pid", "worker.pid"):
                    pid = codex_runner.recorded_pid(job_dir / name)
                    if pid is not None:
                        self.stop_process(pid)
        child = self.state / "child.pid"
        if child.exists():
            self.stop_process(int(child.read_text()))
        self.tmp.cleanup()

    def stop_process(self, pid):
        if os.name != "nt":
            try:
                os.kill(pid, 9)
            except ProcessLookupError:
                pass
            self.wait_for(lambda: not alive(pid))
            return
        import ctypes
        from ctypes import wintypes

        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel.OpenProcess.restype = wintypes.HANDLE
        handle = kernel.OpenProcess(0x100001, False, pid)  # SYNCHRONIZE | PROCESS_TERMINATE
        if not handle:
            if ctypes.get_last_error() == 87:  # The process has already exited.
                return
            raise ctypes.WinError(ctypes.get_last_error())
        handle = wintypes.HANDLE(handle)
        try:
            if kernel.WaitForSingleObject(handle, 0) == 258:
                if not kernel.TerminateProcess(handle, 1):
                    raise ctypes.WinError(ctypes.get_last_error())
            self.assertEqual(kernel.WaitForSingleObject(handle, 30000), 0, f"PID {pid} did not exit")
        finally:
            kernel.CloseHandle(handle)

    def invoke(self, *extra, mode="warnings_then_ok", prompt="do it", command="run", env=None):
        args = [sys.executable, "-B", str(RUNNER), command, "--cwd", str(self.cwd), "--backoff", "0.1", *extra]
        jobs = Path(self.env["CODEX_RUNNER_HOME"]) / "jobs"
        previous = set(jobs.glob("*")) if command == "start" else set()
        try:
            p = subprocess.run(args, input=prompt.encode("utf-8"), capture_output=True, timeout=60,
                               env={**self.env, "FAKE_MODE": mode, **(env or {})})
        finally:
            if command == "start":
                self.started_jobs.update(set(jobs.glob("*")) - previous)
        return self.command_json(p)

    def command_json(self, p):
        try:
            return json.loads(p.stdout.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            self.fail(f"runner returned invalid JSON: argv={p.args!r}, returncode={p.returncode}\n"
                      f"stdout={p.stdout!r}\nstderr={p.stderr.decode('utf-8', 'replace')}")

    def calls(self):
        return [json.loads(f.read_text()) for f in sorted(self.state.glob("call-*.json"))]

    def wait_for(self, condition, timeout=30):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if condition():
                return
            time.sleep(.01)
        self.fail(f"test condition did not become ready within {timeout}s")

    def repeat_step(self, number, exit_code=1, seconds=60, command=None):
        command = command or f"Write-Host retry; & C:/tmp/run_{number}.ps1; Invoke-StepE -Log {number}.log"
        item = {"id": f"item_{number}", "type": "command_execution", "command": command}
        start = {"type": "item.started", "item": {**item, "status": "in_progress", "exit_code": None}}
        if exit_code is None:
            return [start]
        return [start, {"type": "item.completed", "_seconds": seconds,
                        "item": {**item, "status": "completed" if exit_code == 0 else "failed", "exit_code": exit_code}}]

    def repeat_patch(self):
        return {"type": "item.completed", "item": {"id": "patch", "type": "file_change",
                                                   "changes": [{"path": "setup.ps1", "kind": "update"}]}}

    def repeat_job(self, job_id, *turns, options=(), cwd=None, report=None):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        parser = codex_runner.Parser()
        codex_runner.add_task_arguments(parser)
        args = parser.parse_args(["--cwd", str(cwd or self.cwd), "--sandbox", "workspace-write", "--no-diff",
                                  "--timeout", "100000", "--retries", "0", "--backoff", "0", *options])
        if report is not None:
            args.schema = str(RUNNER.parents[1] / "report.v2.schema.json")
        job_dir = self.stored_job(job_id, None, **vars(args))
        (job_dir / "prompt.txt").write_text("original task", "utf-8")
        calls = []
        elapsed = 100.0
        popen = subprocess.Popen
        thread = codex_runner.threading.Thread

        def stream(events):
            nonlocal elapsed
            for event in events:
                elapsed += event.get("_seconds", 0)
                yield (json.dumps({k: v for k, v in event.items() if k != "_seconds"}) + "\n").encode()

        def spawn(argv, **kwargs):
            if argv[0] in ("git", "git.exe"):
                return popen(argv, **kwargs)
            events = turns[len(calls)]
            if isinstance(events, BaseException):
                raise events
            if events is not None:
                events = [{"type": "thread.started", "thread_id": "test-thread"}, *events]
            else:
                events = self.repeat_step(3, None)
            if not events or events[-1]["type"] != "turn.failed":
                events += [{"type": "item.completed", "item": {"type": "agent_message", "text": json.dumps(report)}},
                           {"type": "turn.completed"}]
            proc = mock.MagicMock(pid=42)
            proc.stdout.__iter__.return_value = stream(events)
            calls.append((argv, proc))
            return proc

        def spawn_thread(target, daemon=None, **kwargs):
            if kwargs:
                return thread(target=target, daemon=daemon, **kwargs)
            return mock.Mock(start=target)

        with mock.patch.object(codex_runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])), \
                mock.patch.object(codex_runner.time, "monotonic", side_effect=lambda: elapsed), \
                mock.patch.object(codex_runner.subprocess, "Popen", side_effect=spawn), \
                mock.patch.object(codex_runner, "windows_output_lines", side_effect=lambda _, proc: iter(proc.stdout)), \
                mock.patch.object(codex_runner.os, "waitid", return_value=object(), create=True), \
                mock.patch.object(codex_runner.threading, "Thread", side_effect=spawn_thread), \
                mock.patch.object(codex_runner, "record_pid"), mock.patch.object(codex_runner, "stop_attempt") as kill:
            result = codex_runner.execute(args, "original task", job_dir)
            codex_runner.write_result(job_dir, result)
        prompts = [(argv, proc.stdin.write.call_args.args[0].decode()) for argv, proc in calls]
        return job_dir, result, prompts, kill.call_count

    def test_repeat_guard_fixture_blocks_third_bootstrap_and_resumes_for_report(self):
        fixture = RUNNER.parents[1] / "fixtures" / "codex-events-4bcdb1.json"
        events = json.loads(fixture.read_text("utf-8"))["events"]
        report = self.sample_report(criteria=[{"criterion": "Bootstrap", "status": "blocked", "evidence": "StepE failed"}],
                                    blockers=[self.blocker("environment", question="")])
        job, result, calls, kills = self.repeat_job("fixture", events, [], report=report)
        self.assertEqual((result["status"], result["attempts"], kills), ("completed", 2, 1))
        self.assertEqual(result["structured"], report)
        self.assertIn("resume", calls[1][0])
        self.assertIn("test-thread", calls[1][0])
        self.assertEqual(calls[1][1], "runner 拦下了第 3 次运行同一个失败步骤（前 2 次都失败，共 1584 秒，期间没有观察到文件改动）。"
                         "不要再运行这个步骤，也不要换个写法运行它。现在只整理并输出最终报告：依赖这一步的验收项标 blocked，"
                         "blockers 写一条 environment（需要用户处理时用 user_input），说明失败现象和已经尝试过的做法；其余已完成的验收照常汇报。")
        block, = result["repeat_guard"]["blocks"]
        self.assertEqual({k: v for k, v in block.items() if k != "step"}, {"prior_failures": 2, "prior_seconds": 1584})
        self.assertRegex(block["step"], r"^[a-f0-9]{8}$")
        stored = json.loads((job / "result.json").read_text("utf-8"))
        shown = self.control("status", job.name)
        self.assertEqual(stored["repeat_guard"], result["repeat_guard"])
        self.assertEqual(shown["repeat_guard"], stored["repeat_guard"])
        self.assertIn('"type": "runner.repeat_block"', (job / "events.jsonl").read_text("utf-8"))
        self.assertNotIn('"id": "item_25"', (job / "events.jsonl").read_text("utf-8"))

    def test_repeat_guard_success_and_file_change_clear_failures(self):
        _, result, _, kills = self.repeat_job("flaky", [
            *self.repeat_step(1), *self.repeat_step(2, 0, 0),
            *self.repeat_step(3), *self.repeat_step(4),
            self.repeat_patch(), *self.repeat_step(5, 0, 0),
        ])
        self.assertEqual((result["status"], kills), ("completed", 0))
        self.assertEqual(result["repeat_guard"], {"blocks": [], "standing": []})

    def test_repeat_guard_cwd_isolation_and_observable_change_across_jobs(self):
        self.repeat_job("failures", [*self.repeat_step(1), *self.repeat_step(2, 2)])
        other = self.cwd / "other"
        other.mkdir()
        _, isolated, calls, kills = self.repeat_job("other", self.repeat_step(3), cwd=other)
        self.assertEqual((isolated["repeat_guard"]["standing"], task_prompt(calls[0][1]), kills), ([], "original task", 0))
        _, changed, calls, kills = self.repeat_job("changed", [self.repeat_patch(), *self.repeat_step(3)])
        self.assertIn("## 本目录近期反复失败的步骤", calls[0][1])
        self.assertEqual((changed["repeat_guard"]["standing"], kills), ([], 0))

    def test_predispatch_repeat_guard_exposes_step_words_and_file_change(self):
        import hashlib

        command = "Invoke-BuildWidget; ./check_setup.py"
        self.repeat_job("seed-words", [*self.repeat_step(1, command=command), *self.repeat_step(2, command=command)])
        query = self.control("repeat-guard", "--cwd", str(self.cwd))
        self.assertEqual(query["_changed_at"], 0)
        words = ("invoke", "build", "widget", "check", "setup")
        self.assertEqual(set(query["standing"][0]["words"]),
                         {hashlib.sha1(word.encode()).hexdigest()[:8] for word in words})
        self.repeat_job("changed-words", [self.repeat_patch()])
        query = self.control("repeat-guard", "--cwd", str(self.cwd))
        self.assertGreater(query["_changed_at"], 0)
        self.assertEqual(query["standing"], [])

    def test_review_fix_repeat_guard_allows_edit_to_named_script_between_jobs(self):
        script = self.cwd / "setup.py"
        script.write_text("raise RuntimeError('broken')\n", encoding="utf-8")
        step = lambda number, code=1: self.repeat_step(number, code, command="python ./setup.py")
        self.repeat_job("failed-script", [*step(1), *step(2)])
        script.write_text("print('fixed')\n", encoding="utf-8")
        _, result, _, kills = self.repeat_job("fixed-script", step(3, 0), [])
        self.assertEqual((result["status"], result["repeat_guard"]["blocks"], kills), ("completed", [], 0))
        self.assertGreater(self.control("repeat-guard", "--cwd", str(self.cwd))["_changed_at"], 0)

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_review_fix_repeat_guard_allows_changed_git_status_between_jobs(self):
        _, cwd, _ = self.git_repo("repeat-git")
        self.repeat_job("failed-in-git", [*self.repeat_step(1), *self.repeat_step(2)], cwd=cwd)
        (cwd / "a.txt").write_bytes(b"edited by the owner\n")
        _, result, _, kills = self.repeat_job("edited-in-git", self.repeat_step(3, 0), [], cwd=cwd)
        self.assertEqual((result["status"], result["repeat_guard"]["blocks"], kills), ("completed", [], 0))

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_review_r2_repeat_guard_detects_edited_dirty_and_untracked_configuration(self):
        for kind, filename in (("dirty", "a.txt"), ("untracked", "local-settings.json"), ("oversize", "a.txt")):
            with self.subTest(kind=kind):
                _, cwd, git = self.git_repo(kind)
                config = cwd / filename
                config.write_bytes(b"before\n")
                status = git("status", "--porcelain", "--", f"sub/{filename}")
                self.assertTrue(status.strip())
                self.repeat_job(f"{kind}-failed", [*self.repeat_step(1), *self.repeat_step(2)], cwd=cwd)
                if kind == "oversize":
                    config.write_bytes(b"x" * (2 * 1024 * 1024))
                    _, result, _, kills = self.repeat_job("over-budget", self.repeat_step(3, None), [], cwd=cwd)
                    self.assertEqual(([block["prior_failures"] for block in result["repeat_guard"]["blocks"]], kills), ([2], 1))
                    self.assertEqual(self.control("repeat-guard", "--cwd", str(cwd))["_changed_at"], 0)
                config.write_bytes(b"after\n")
                self.assertEqual(git("status", "--porcelain", "--", f"sub/{filename}"), status)
                _, result, _, kills = self.repeat_job(f"{kind}-edited", self.repeat_step(3, 0), [], cwd=cwd)
                self.assertEqual((result["repeat_guard"]["blocks"], kills), ([], 0))

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_review_r2_unavailable_git_keeps_failures_and_observes_script_edits(self):
        import codex_runner

        _, cwd, _ = self.git_repo("git-availability")
        script = cwd / "setup.py"
        script.write_bytes(b"before\n")
        step = lambda number, exit_code: self.repeat_step(number, exit_code, command="python ./setup.py")
        self.repeat_job("known", [*step(1, 1), *step(2, 1)], cwd=cwd)
        with mock.patch.object(codex_runner, "git_on_tree", return_value=None):
            _, result, _, kills = self.repeat_job("git-unavailable", step(3, None), [], cwd=cwd)
        self.assertEqual(([block["prior_failures"] for block in result["repeat_guard"]["blocks"]], kills), ([2], 1))
        self.assertEqual(self.control("repeat-guard", "--cwd", str(cwd))["_changed_at"], 0)
        script.write_bytes(b"owner edited this script\n")
        with mock.patch.object(codex_runner, "git_on_tree", return_value=None):
            _, result, _, kills = self.repeat_job("script-edited", step(4, 0), [], cwd=cwd)
        self.assertEqual((result["repeat_guard"]["blocks"], kills), ([], 0))

    def test_review_fix_repeat_guard_ignores_patch_outside_guarded_cwd(self):
        self.repeat_job("failed-elsewhere", [*self.repeat_step(1), *self.repeat_step(2)])
        patch = self.repeat_patch()
        patch["item"]["changes"][0]["path"] = str(self.cwd.parent / "outside" / "setup.ps1")
        _, result, _, kills = self.repeat_job("patched-elsewhere", [patch, *self.repeat_step(3, None)], [])
        self.assertEqual(kills, 1)
        self.assertEqual(result["repeat_guard"]["blocks"][0]["prior_failures"], 2)

    def test_review_fix_repeat_guard_expires_each_failure_individually(self):
        import codex_runner

        epoch = time.time()
        with mock.patch.object(codex_runner.time, "time", return_value=epoch):
            self.repeat_job("first-failure", self.repeat_step(1))
        with mock.patch.object(codex_runner.time, "time", return_value=epoch + 23 * 3600):
            self.repeat_job("second-failure", self.repeat_step(2))
        with mock.patch.object(codex_runner.time, "time", return_value=epoch + 25 * 3600):
            _, result, _, kills = self.repeat_job("after-first-expired", self.repeat_step(3), [])
        self.assertEqual(kills, 0)
        self.assertEqual(result["repeat_guard"]["standing"][0]["failures"], 2)
        self.assertEqual(result["repeat_guard"]["standing"][0]["seconds"], 120)

    def test_predispatch_thread_listing_includes_previous_environment_criteria_without_evidence(self):
        context = self.sample_context()
        report = self.sample_report(blockers=[self.blocker("environment")])
        report["criteria"][0]["status"] = "blocked"
        self.stored_job("previous", {"status": "completed", "thread_id": "thread", "structured": report}, context=context)
        listing = self.control("list", "--owner", context["owner"], "--thread-id", "thread")
        self.assertEqual(listing["jobs"][0]["predispatch"], {"acceptance": context["acceptance"], "criteria": [
            {"criterion": row["criterion"], "status": row["status"]} for row in report["criteria"]
        ]})
        self.assertNotIn("predispatch", self.control("list")["jobs"][0])

    def test_repeat_guard_persists_and_new_worker_blocks_first_run(self):
        self.repeat_job("seed", [*self.repeat_step(1), *self.repeat_step(2, 2)])
        job = self.invoke("--sandbox", "workspace-write", "--no-diff", "--retries", "0",
                          command="start", mode="repeat_guard_start")
        done = self.control("status", job["job_id"], "--wait", "30")
        self.assertEqual((done["status"], done["attempts"]), ("completed", 2))
        first, second = self.calls()
        self.assertIn("## 本目录近期反复失败的步骤", first["prompt"])
        self.assertIn("runner 拦下了第 3 次运行", second["prompt"])
        self.assertIn("resume", second["argv"])
        job_dir = Path(done["log_dir"])
        self.assertEqual((job_dir / "prompt.txt").read_text("utf-8"), first["prompt"])
        query = self.control("repeat-guard", "--cwd", str(self.cwd))
        self.assertEqual(query, {"status": "completed", "totals": {"blocked": 1, "seconds_avoided": 60},
                                 "standing": done["repeat_guard"]["standing"], "_changed_at": 0})
        record = json.loads((Path(self.env["CODEX_RUNNER_HOME"]) / "step-failures.json").read_text("utf-8"))
        cwd_key, = set(record) - {"_totals"}
        self.assertRegex(cwd_key, r"^[a-f0-9]{16}$")
        key, = set(record[cwd_key]) - {"_changed_at"}
        self.assertRegex(key, r"^[a-f0-9]{40}$")
        self.assertEqual([event[1:] for event in record[cwd_key][key]["events"]], [[60, 1], [60, 2]])
        self.assertEqual(set(record[cwd_key][key]), {"events", "fingerprint", "words"})

    def test_repeat_guard_worker_restart_before_job_finalization(self):
        dropped = {"type": "turn.failed", "error": {"message": "stream disconnected"}}
        with self.assertRaisesRegex(KeyboardInterrupt, "worker stopped"):
            self.repeat_job("interrupted", [*self.repeat_step(1), *self.repeat_step(2), dropped],
                            KeyboardInterrupt("worker stopped"), options=("--retries", "1"))
        job = Path(self.env["CODEX_RUNNER_HOME"]) / "jobs" / "interrupted"
        self.assertFalse((job / "result.json").exists())
        with mock.patch.dict(self.env, {"FAKE_MODE": "repeat_guard_start"}):
            # _worker writes the receipt to disk and emits no stdout.
            worker = subprocess.run([sys.executable, "-B", str(RUNNER), "_worker", job.name],
                                    capture_output=True, timeout=30, env=self.env)
        self.assertEqual(worker.returncode, 0, worker.stderr)
        result = json.loads((job / "result.json").read_text("utf-8"))
        self.assertEqual((result["status"], result["attempts"]), ("completed", 2))
        self.assertEqual(result["repeat_guard"]["blocks"][0]["prior_failures"], 2)

    def test_repeat_guard_single_report_turn_and_terminal_repetition(self):
        _, result, calls, kills = self.repeat_job("blocked-twice",
            [*self.repeat_step(1), *self.repeat_step(2), *self.repeat_step(3, None)],
            [self.repeat_patch(), *self.repeat_step(4, None)], options=("--retries", "5"))
        self.assertEqual((result["status"], result["error_kind"], result["retryable"]),
                         ("failed", "repeated_failure", False))
        self.assertEqual((result["attempts"], len(calls), kills), (2, 2, 2))
        self.assertEqual(result["repeat_guard"]["blocks"][0], result["repeat_guard"]["blocks"][1])

    def test_failed_retry_preserves_completed_commands_and_only_latest_thread_usage(self):
        dropped = {"type": "turn.failed", "error": {"message": "stream disconnected"}}
        latest = {"input_tokens": 32, "output_tokens": 5, "cached_input_tokens": 20, "reasoning_output_tokens": 3}
        job, result, _, _ = self.repeat_job("failed-retry",
            [*self.repeat_step(1, 0, seconds=1200), {**dropped, "usage": {"input_tokens": 12}}],
            [*self.repeat_step(2, 0), *self.repeat_step(3, None), {**dropped, "usage": latest}],
            options=("--retries", "1"))
        self.assertEqual((result["status"], result["attempts"]), ("failed", 2))
        self.assertEqual((result.get("usage"), result.get("usage_scope"), result.get("thread_usage")),
                         (latest, "turn", latest))
        self.assertEqual(result.get("commands_run"), 2)
        import codex_runner
        record = codex_runner.build_job_metrics_record(job, result)
        self.assertEqual((record["commands_run"], record["cache_read_tokens"], record["thinking_tokens"]), (2, 20, 3))

    def test_failed_resume_does_not_promote_explicit_turn_usage_to_thread_total(self):
        usage = {"input_tokens": 9, "output_tokens": 2}
        _, result, _, _ = self.repeat_job("failed-turn",
            [{"type": "turn.failed", "error": {"message": "stream disconnected"}, "usage": usage, "usage_scope": "turn"}],
            options=("--resume", "test-thread"))
        self.assertEqual((result.get("usage"), result.get("usage_scope")), (usage, "turn"))
        import codex_runner
        self.assertIsNone(codex_runner.summary_usage([{"thread_id": "test-thread", "usage": {"input_tokens": 20}}, result]))

    def test_failed_attempt_does_not_reuse_previous_or_malformed_usage(self):
        dropped = {"type": "turn.failed", "error": {"message": "stream disconnected"}}
        for number, usage in enumerate((None, {"input_tokens": True}, {"output_tokens": -1}, {"unrelated": 123})):
            with self.subTest(usage=usage):
                _, result, _, _ = self.repeat_job(f"unknown-usage-{number}",
                    [{**dropped, "usage": {"input_tokens": 12}}], [{**dropped, "usage": usage}],
                    options=("--retries", "1"))
                self.assertEqual(result["attempts"], 2)
                self.assertIsNone(result.get("usage"))
                self.assertNotIn("usage_scope", result)

    def test_failed_job_keeps_command_count_without_usage(self):
        _, result, _, _ = self.repeat_job("failed-command",
            [*self.repeat_step(1, 0, seconds=1200), {"type": "turn.failed", "error": {"message": "stream disconnected"}}])
        self.assertEqual(result["status"], "failed")
        self.assertEqual(result.get("commands_run"), 1)
        self.assertIsNone(result.get("usage"))
        self.assertNotIn("infra_failure", result)

    def test_repeat_guard_counts_across_attempts_and_handles_missing_thread(self):
        dropped = {"type": "turn.failed", "error": {"message": "stream disconnected"}}
        _, result, _, kills = self.repeat_job("retried", [*self.repeat_step(1), dropped],
            [*self.repeat_step(2), *self.repeat_step(3, None)], [], options=("--retries", "1"))
        self.assertEqual((result["status"], result["attempts"], kills), ("completed", 3, 1 if os.name == "nt" else 2))
        _, result, _, kills = self.repeat_job("no-thread", None)
        self.assertEqual((result["error_kind"], result["attempts"], kills), ("repeated_failure", 1, 1))

    def test_repeat_guard_start_off_and_allow_rerun(self):
        self.repeat_job("seed", [*self.repeat_step(1), *self.repeat_step(2)])
        for options in (("--repeat-guard", "off"), ("--allow-rerun",)):
            with self.subTest(options=options):
                job = self.invoke(*options, command="start", mode="repeat_guard_start")
                self.assertEqual(job["status"], "running")
                done = self.control("status", job["job_id"], "--wait", "30")
                self.assertEqual(done["status"], "completed")
                self.assertEqual(done["repeat_guard"], {"blocks": [], "standing": []})
                self.assertEqual(task_prompt(self.calls()[-1]["prompt"]), "do it")
                query = self.control("repeat-guard", "--cwd", str(self.cwd))
                self.assertEqual(len(query["standing"]), int(options[0] == "--repeat-guard"))
        self.assertEqual(self.control("repeat-guard", "--cwd", str(self.cwd))["standing"], [])

    def test_repeat_guard_settings_expiry_and_key_variants(self):
        for flag, value in (("--repeat-min-seconds", "nan"), ("--repeat-failures", "0"),
                            ("--repeat-window-hours", "-1"), ("--repeat-guard", "yes")):
            with self.subTest(flag=flag):
                self.assertEqual(self.invoke(flag, value, command="start")["error_kind"], "bad_arguments")
        options = ("--repeat-min-seconds", "2", "--repeat-failures", "1", "--repeat-window-hours", "0.5")
        _, seed, _, _ = self.repeat_job("seed", self.repeat_step(1, seconds=2, command=r'& "C:\My Scripts\setup1.ps1"'),
                                        options=options)
        self.assertEqual(seed["repeat_guard"]["standing"][0]["failures"], 1)
        self.assertEqual(self.control("repeat-guard", "--cwd", str(self.cwd))["standing"], [])
        self.assertEqual(self.control("repeat-guard", "--cwd", str(self.cwd), "--repeat-failures", "1",
                                      "--repeat-window-hours", "0.5")["standing"], seed["repeat_guard"]["standing"])
        _, blocked, _, kills = self.repeat_job("blocked", self.repeat_step(2, None, command="bash D:/other/setup2.ps1"),
                                              [], options=options)
        self.assertEqual((blocked["repeat_guard"]["blocks"][0]["prior_seconds"], kills), (2, 1))
        home = Path(self.env["CODEX_RUNNER_HOME"])
        ledger = home / "step-failures.json"
        data = json.loads(ledger.read_text("utf-8"))
        for cwd_key in set(data) - {"_totals"}:
            for step in set(data[cwd_key]) - {"_changed_at"}:
                for event in data[cwd_key][step]["events"]:
                    event[0] -= 3600
        ledger.write_text(json.dumps(data), "utf-8")
        _, result, calls, kills = self.repeat_job("expired", self.repeat_step(3, None, command="setup3.ps1"), options=options)
        self.assertEqual((result["repeat_guard"]["standing"], task_prompt(calls[0][1]), kills), ([], "original task", 0))
        self.assertNotEqual(json.loads(ledger.read_text("utf-8")), data)

    def test_repeat_guard_fallback_masks_digit_runs_and_requires_completed_timing(self):
        unmatched = self.repeat_step(1, command="echo 123")[1]
        _, result, _, kills = self.repeat_job("fallback",
            [unmatched, *self.repeat_step(2, seconds=59, command="echo 9"), *self.repeat_step(3, command="echo 123"),
             *self.repeat_step(4, command="echo 4567"), *self.repeat_step(5, None, command="echo 1 extra"),
             *self.repeat_step(6, None, command="echo 42")], [])
        self.assertEqual(kills, 1)
        block, = result["repeat_guard"]["blocks"]
        self.assertEqual((block["prior_failures"], block["prior_seconds"]), (2, 120))

    def test_failed_start_reports_diagnostics_and_tracks_the_worker_for_cleanup(self):
        run = subprocess.run

        def lose_response(*args, **kwargs):
            p = run(*args, **kwargs)
            self.wait_for(lambda: (self.state / "ready-0").exists())
            p.stdout, p.stderr, p.returncode = b"", b"startup failed", 1
            return p

        with mock.patch.object(subprocess, "run", side_effect=lose_response):
            with self.assertRaisesRegex(AssertionError, r"(?s)returncode=1.*stdout=b''.*stderr=startup failed"):
                self.invoke(command="start", mode="gated_ok")
        self.assertEqual(len(self.started_jobs), 1)

    def test_warning_items_do_not_fail_the_run(self):
        r = self.invoke()
        self.assertEqual(r["status"], "completed")
        self.assertEqual(r["final_message"], "done")
        # A read-only run is --ephemeral, so its own thread cannot be resumed and is not advertised.
        self.assertIsNone(r["thread_id"])
        self.assertNotIn("usage_scope", r)
        self.assertEqual(self.invoke("--sandbox", "workspace-write")["thread_id"], "thread-1")

    def test_literal_newline_in_evidence_preserves_the_structured_and_raw_report(self):
        schema = RUNNER.parents[1] / "report.v2.schema.json"
        result = self.invoke("--schema", str(schema), mode="literal_newline_report")
        self.assertEqual(result["status"], "completed")
        self.assertEqual(result["structured"]["criteria"],
                         [{"criterion": "checked", "status": "met", "evidence": "first\nsecond"}])
        self.assertIn('"evidence":"first\nsecond"', result["final_message"])
        self.assertEqual(result["final_message_repaired"], ["control_character"])

    def test_final_message_sample_regressions(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        schema = RUNNER.parents[1] / "report.v2.schema.json"
        cases = json.loads((RUNNER.parent / "fixtures" / "final_messages.json").read_text(encoding="utf-8"))
        report_file = Path(self.tmp.name) / "report.txt"
        for case in cases:
            with self.subTest(job_id=case["job_id"]):
                report = self.sample_report(blockers=[], criteria=[{"criterion": "sample", "status": "blocked", "evidence": "FRAGMENT"}])
                raw = json.dumps(report).replace("FRAGMENT", case["fragment"])
                report_file.write_text(raw, encoding="utf-8")
                result = self.invoke("--schema", str(schema), mode="fixture_report", env={"FAKE_REPORT": str(report_file)})
                self.assertEqual(result["final_message"], raw)
                self.assertEqual(result["attempts"], 1)
                if case["repairs"] is None:
                    self.assertEqual(result["error_kind"], "schema_invalid")
                    self.assertFalse(result["retryable"])
                    self.assertNotIn("structured", result)
                    self.assertNotIn("final_message_repaired", result)
                else:
                    self.assertEqual(result["status"], "completed")
                    self.assertEqual(result["final_message_repaired"], case["repairs"])
                    self.assertTrue(codex_runner.valid_report(result["structured"]))
                    self.assertEqual(result["structured"]["criteria"],
                                     [{"criterion": "sample", "status": "blocked", "evidence": case["expected"]}])

    def test_final_message_repairs_preserve_valid_escapes_and_reject_invalid_reports(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        evidence = 'quote " backslash \\ slash / backspace \b formfeed \f newline \n return \r tab \t unicode \u4e2d'
        report = self.sample_report(criteria=[{"criterion": "checked", "status": "not_met", "evidence": evidence}],
                                    blockers=[self.blocker()])
        raw = json.dumps(report).replace("slash /", r"slash \/")
        self.assertEqual(codex_runner.parse_final_message(raw), (report, []))
        for fragment, expected, repairs in ((r"\d", r"\d", ["invalid_escape"]),
                                            ("\n", "\n", ["control_character"]),
                                            ("\\d\n", "\\d\n", ["control_character", "invalid_escape"])):
            with self.subTest(fragment=fragment):
                text = raw.replace('"evidence": "', '"evidence": "' + fragment)
                parsed, actual_repairs = codex_runner.parse_final_message(text)
                self.assertEqual(actual_repairs, repairs)
                self.assertEqual(parsed, {**report, "criteria": [{**report["criteria"][0], "evidence": expected + evidence}]})
        for fields in ({"summary": 7}, {"extra": True}, {"files_changed": [7]},
                       {"criteria": [{**report["criteria"][0], "status": "done"}]},
                       {"blockers": [{**self.blocker(), "kind": "unknown"}]}):
            with self.subTest(fields=fields):
                invalid = {**report, "deviations": [r"\d"], **fields}
                invalid_raw = json.dumps(invalid).replace(r"\\d", r"\d")
                with self.assertRaises(json.JSONDecodeError):
                    codex_runner.parse_final_message(invalid_raw)

    def test_invalid_windows_path_report_preserves_the_original_and_reports_json_position(self):
        schema = RUNNER.parents[1] / "report.v2.schema.json"
        result = self.invoke("--schema", str(schema), mode="invalid_windows_path_report")
        self.assertEqual(result["error_kind"], "schema_invalid")
        self.assertEqual(result["final_message"], r'{"summary": "D:\docs\log.txt"}')
        self.assertRegex(result["error"], r"Invalid \\escape \(line 1, column \d+\)")
        self.assertNotIn("structured", result)

    def test_read_only_resume_keeps_thread_snapshot_without_guessing_missing_baseline(self):
        r = self.invoke("--resume", "writer-9")
        self.assertEqual(r["thread_id"], "writer-9")
        self.assertEqual((r["usage_scope"], r["usage"], r["thread_usage"]), ("turn", None, {"input_tokens": 1}))
        self.assertIn("writer-9", self.calls()[0]["argv"])

    def test_retry_notice_does_not_fail_the_run(self):
        self.assertEqual(self.invoke(mode="retry_notice_then_ok")["status"], "completed")

    def test_turn_completed_wins_over_nonzero_exit(self):
        self.assertEqual(self.invoke(mode="nonzero_after_completed")["status"], "completed")

    def test_sandbox_setup_failure_survives_completed_turn_without_retry(self):
        r = self.invoke("--retries", "2", "--exit-grace", "5", mode="sandbox_setup_failed")
        if os.name != "nt":
            self.assertEqual(r["status"], "completed")
            return
        self.assertEqual((r["status"], r["error_kind"], r["retryable"]), ("failed", "sandbox_setup_failed", False))
        self.assertIn("orchestrator_helper_incomplete", r["error"])
        self.assertEqual(len(self.calls()), 1)
        self.assertLess(self.exit_to_finalizing_ms(Path(r["log_dir"])), 1500)

    def test_exit_zero_without_turn_completed_is_a_failure(self):
        r = self.invoke(mode="exit0_without_completion")
        self.assertEqual(r["status"], "failed")
        self.assertEqual(r["error_kind"], "incomplete")

    def test_idle_timeout_kills_the_whole_tree(self):
        r = self.invoke("--idle-timeout", "3", "--retries", "0", mode="hang_with_child")
        self.assertEqual(r["error_kind"], "idle_timeout")
        self.assertTrue(r["retryable"])
        time.sleep(1)
        self.assertFalse(alive(int((self.state / "child.pid").read_text())))

    @unittest.skipUnless(os.name == "nt", "Windows Job Object regression")
    def test_native_silent_after_first_command_times_out_and_empties_job(self):
        import codex_runner

        first = self.invoke("--sandbox", "workspace-write", "--idle-timeout", "2", "--timeout", "30",
                            "--retries", "0", command="start", mode="completed_command_idle")
        job_id = first["job_id"]
        job = Path(self.env["CODEX_RUNNER_HOME"]) / "jobs" / job_id
        child_file = self.state / "child.pid"
        self.wait_for(child_file.exists, timeout=5)
        child = int(child_file.read_text())
        members = codex_runner.windows_job_pids(job)
        self.assertIn(child, members)
        status = subprocess.run([sys.executable, "-B", str(RUNNER), "status", job_id, "--wait", "1", "--follow"],
                                env=self.env, capture_output=True, timeout=8, check=True)
        result = json.loads(status.stdout.splitlines()[-1])
        self.assertEqual((result["status"], result["error_kind"]), ("failed", "idle_timeout"))
        self.assertIn("2s without activity (1 commands completed, 0 active)", result["error"])
        self.assertLess(result["duration_s"], 8)
        self.assertEqual(codex_runner.windows_job_pids(job), [])
        self.wait_for(lambda: not any(alive(pid) for pid in members), timeout=5)

    def test_endless_reconnect_notices_are_cut_off_and_retryable(self):
        start = time.time()
        r = self.invoke("--reconnect-timeout", "2", "--idle-timeout", "60", "--retries", "0", mode="reconnect_forever")
        self.assertEqual(r["error_kind"], "reconnect_timeout")
        self.assertTrue(r["retryable"])
        self.assertLess(time.time() - start, 20)
        time.sleep(1)
        self.assertFalse(alive(int((self.state / "child.pid").read_text())))

    def test_reconnect_deadline_keeps_a_completion_already_queued(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        parser = codex_runner.Parser()
        codex_runner.add_task_arguments(parser)
        args = parser.parse_args(["--cwd", str(self.cwd), "--reconnect-timeout", "2"])
        proc = mock.MagicMock(pid=os.getpid())
        proc.poll.return_value = 0
        proc.stdout.__iter__.return_value = iter([
            b'{"type":"error","message":"Reconnecting..."}\n',
            b'{"type":"item.completed","item":{"type":"agent_message","text":"done"}}\n',
            b'{"type":"turn.completed","usage":{"input_tokens":1}}\n',
        ])
        # Queue all three events, then cross the deadline after the monitor reads the error.
        clock = mock.Mock()
        clock.monotonic.side_effect = [10] * 4 + [13] * 10
        with mock.patch.object(codex_runner, "time", clock), \
                mock.patch.object(codex_runner.subprocess, "Popen", return_value=proc), \
                mock.patch.object(codex_runner, "windows_output_lines", return_value=iter(proc.stdout)), \
                mock.patch.object(codex_runner.os, "waitid", return_value=object(), create=True), \
                mock.patch.object(codex_runner.threading, "Thread", side_effect=lambda target, daemon: mock.Mock(start=target)), \
                mock.patch.object(codex_runner, "kill_tree") as kill:
            state = codex_runner.run_attempt(args, "do it", Path(self.tmp.name), None)
        self.assertTrue(state["completed"])
        self.assertEqual(state["last_text"], "done")
        self.assertIsNone(state["end_reason"])
        kill.assert_not_called()

    def test_model_refusal_in_a_reconnect_notice_fails_at_once_without_retry(self):
        start = time.time()
        r = self.invoke("--reconnect-timeout", "60", "--idle-timeout", "60", "--retries", "2", mode="reconnect_refused")
        self.assertEqual(r["error_kind"], "model_refused")
        self.assertFalse(r["retryable"])
        self.assertEqual(r["attempts"], 1)
        self.assertIn("refused this request", r["error"])
        self.assertLess(time.time() - start, 20)
        time.sleep(1)
        self.assertFalse(alive(int((self.state / "child.pid").read_text())))

    def test_reconnect_notices_do_not_refresh_the_idle_timer(self):
        r = self.invoke("--idle-timeout", "2", "--reconnect-timeout", "60", "--retries", "0", mode="reconnect_forever")
        self.assertEqual(r["error_kind"], "idle_timeout")

    def test_total_timeout_is_not_retried(self):
        r = self.invoke("--timeout", "3", "--idle-timeout", "30", mode="hang_with_child")
        self.assertEqual(r["error_kind"], "timeout")
        if os.name == "nt":
            self.assertIn("3s total execution", r["error"])  # Windows receipt text, not deadline enforcement.
        self.assertEqual(r["attempts"], 1)

    def test_attempt_timeouts_ignore_wall_clock_jumps(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        parser = codex_runner.Parser()
        codex_runner.add_task_arguments(parser)
        args = parser.parse_args(["--cwd", str(self.cwd), "--timeout", "3", "--idle-timeout", "3"])
        run_dir = Path(self.tmp.name) / "attempt"
        run_dir.mkdir()
        with mock.patch.dict(os.environ, {"FAKE_MODE": "slow_ok", "FAKE_SLEEP": ".1"}), \
                mock.patch.object(codex_runner.time, "time", side_effect=range(0, 360000, 3600)):
            state = codex_runner.run_attempt(args, "do it", run_dir, None)
        self.assertTrue(state["completed"])
        self.assertIsNone(state["end_reason"])

    def test_failure_classification_only_reads_current_attempt_stderr(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        self.fake.write_text(FAKE_CODEX.replace('sys.exit(0)',
            'sys.stderr.write("first attempt: connection reset\\n" if calls == 0 else "second attempt stopped\\n"); sys.exit(0)'))
        value = self.invoke(mode="exit0_without_completion")
        self.assertEqual(value["error_kind"], "incomplete")
        self.assertEqual(value["attempts"], 2)
        self.assertEqual(value["error"], "second attempt stopped")
        self.assertIn("first attempt", (Path(value["log_dir"]) / "stderr.log").read_text())

    def test_a_signed_out_gateway_route_is_permanent_instead_of_retried(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        # Three attempts on this 502 took 10.5 minutes per job; signing in again is the only fix.
        state = {"end_reason": None, "engine": "codex", "failed": True, "error": "stream disconnected before completion: Claude Code: "
                 "Claude Code is no longer signed in; sign in again in magpie (502: you can retry your request)"}
        self.assertEqual(codex_runner.classify(state, Path(self.tmp.name)), ("permanent", False))
        self.assertTrue(codex_runner.PROVIDER_PERMANENT.search(state["error"]))
        state["error"] = "stream disconnected before completion: 502 Bad Gateway"
        self.assertEqual(codex_runner.classify(state, Path(self.tmp.name)), ("transient", True))

    def test_a_resumed_gemini_run_with_an_unresolvable_model_is_retried_and_not_reported_as_a_refusal(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        # 2026-11-24: TLS timeouts to the Google API ended three ~20-minute jobs. Each retry's agy could not load its model
        # list and called the configured model unknown; reported verbatim, dsh-agy-link benched the only usable account.
        error = ('invalid model selection (--model "gemini-4-neon-high" --effort ""): model gemini-4-neon-high is not '
                 'recognized as a known model or custom model in settings')
        resumed = {**codex_runner.attempt_state("conversation-1"), "engine": "gemini", "failed": True, "error": error}
        self.assertEqual(codex_runner.classify(resumed, Path(self.tmp.name)), ("transient", True))
        report = codex_runner.release_error(resumed)
        # None of dsh-agy-link's refusal, quota, auth or eligibility parsers may match what it is told.
        self.assertNotRegex(report, r"(?i)not recognized as a known model|quota|limit|exhaust|sign.?in|authenticat|eligib|"
                                    r"location|\b429\b|RESOURCE_EXHAUSTED")
        # A fresh run has no conversation proving the model works here: keep the refusal for dsh-agy-link to learn.
        fresh = {**codex_runner.attempt_state(None), "engine": "gemini", "failed": True, "error": error}
        self.assertEqual(codex_runner.classify(fresh, Path(self.tmp.name)), ("provider_permanent", False))
        self.assertEqual(codex_runner.release_error(fresh), error)
        self.assertEqual(codex_runner.release_error(None), "agy ended without a completed turn")
        # 2026-11-25: the same outage failed 7 fresh jobs on an account that had run the model minutes before.
        ran = {**fresh, "model_ran_here": True}
        self.assertEqual(codex_runner.classify(ran, Path(self.tmp.name)), ("transient", True))
        self.assertEqual(codex_runner.release_error(ran), codex_runner.AGY_MODEL_UNRESOLVED_RELEASE)
        with mock.patch.object(codex_runner, "HOME", Path(self.tmp.name)):
            self.assertFalse(codex_runner.model_ran_recently("acc-1|gemini-test"))
            codex_runner.note_model_ran("acc-1|gemini-test")
            self.assertTrue(codex_runner.model_ran_recently("acc-1|gemini-test"))
            self.assertFalse(codex_runner.model_ran_recently("acc-2|gemini-test"))
            stale = time.time() - (codex_runner.MODEL_RAN_HOURS + 1) * 3600
            (Path(self.tmp.name) / codex_runner.MODEL_RAN_FILE).write_text(json.dumps({"acc-1|gemini-test": stale}))
            self.assertFalse(codex_runner.model_ran_recently("acc-1|gemini-test"))

    def test_gemini_unknown_model_key_after_activity_is_transient(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        error = "agent executor error: generating and executing: unknown model key MODEL_PLACEHOLDER_M532: model not found"
        state = {**codex_runner.attempt_state(None), "engine": "gemini", "failed": True, "error": error}
        for activity in ({"tools_seen": 1}, {"commands": 1}, {"file_changes": [("a.py", "modified")]},
                         {"prompt_delivered": True}, {"resumed": True}, {"model_ran_here": True}):
            self.assertEqual(codex_runner.classify({**state, **activity}, Path(self.tmp.name)), ("transient", True))

    def test_gemini_unknown_model_key_before_activity_stays_permanent(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        error = "unknown model key MODEL_PLACEHOLDER_M532: model not found"
        state = {**codex_runner.attempt_state(None), "engine": "gemini", "failed": True, "error": error,
                 "thread_id": "conv-1", "agy_event_seen": True}
        self.assertEqual(codex_runner.classify(state, Path(self.tmp.name)), ("provider_permanent", False))
        self.assertEqual(codex_runner.release_error(state), error)
        state.update(tools_seen=1, error="model gemini-missing not found")
        self.assertEqual(codex_runner.classify(state, Path(self.tmp.name)), ("provider_permanent", False))

    def test_gemini_unknown_model_key_release_does_not_report_a_refusal(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        state = {**codex_runner.attempt_state(None), "engine": "gemini", "failed": True, "tools_seen": 1,
                 "error": "unknown model key MODEL_PLACEHOLDER_M532: model not found"}
        report = codex_runner.release_error(state)
        self.assertEqual(report, "agy lost its model-key mapping after prior activity on this model; retry the conversation")
        self.assertNotRegex(report, r"(?i)unknown model|model.{0,40}not found|not recognized as a known model|quota|limit|"
                                    r"exhaust|sign.?in|authenticat|eligib|location|\b429\b|RESOURCE_EXHAUSTED")

    def test_gemini_mid_run_transient_404_classification(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        error = "NOT_FOUND (code 404): Requested entity was not found."
        run_dir = Path(self.tmp.name)
        # (a) Already running / known model -> transient, retryable.
        mid_run = {**codex_runner.attempt_state(None), "engine": "gemini", "thread_id": "conv-1",
                   "tools_seen": 2, "commands": 1, "prompt_delivered": True, "failed": True, "error": error}
        self.assertEqual(codex_runner.classify(mid_run, run_dir), ("transient", True))
        read_tool_only = {**codex_runner.attempt_state(None), "engine": "gemini", "thread_id": "conv-1",
                          "tools_seen": 1, "failed": True, "error": error}
        self.assertEqual(codex_runner.classify(read_tool_only, run_dir), ("transient", True))
        file_changed = {**codex_runner.attempt_state(None), "engine": "gemini", "thread_id": "conv-1",
                        "file_changes": [("a.py", "modified")], "failed": True, "error": error}
        self.assertEqual(codex_runner.classify(file_changed, run_dir), ("transient", True))
        resumed = {**codex_runner.attempt_state("conv-1"), "engine": "gemini", "failed": True, "error": error}
        self.assertEqual(codex_runner.classify(resumed, run_dir), ("transient", True))
        known_model = {**codex_runner.attempt_state(None), "engine": "gemini", "model_ran_here": True,
                       "failed": True, "error": error}
        self.assertEqual(codex_runner.classify(known_model, run_dir), ("transient", True))
        # (b) Startup 404 before any work on an unverified model keeps the original classification.
        startup = {**codex_runner.attempt_state(None), "engine": "gemini", "thread_id": "conv-1",
                   "agy_event_seen": True, "failed": True, "error": error}
        self.assertEqual(codex_runner.classify(startup, run_dir), ("incomplete", False))
        bad_model = {**startup, "error": f"model gemini-missing not found: {error}"}
        self.assertEqual(codex_runner.classify(bad_model, run_dir), ("provider_permanent", False))
        # Narrow to Gemini: Codex classification is untouched.
        codex_state = {**mid_run, "engine": "codex"}
        self.assertEqual(codex_runner.classify(codex_state, run_dir), ("incomplete", False))

    def test_gemini_mid_run_transient_404_retries_same_conversation_id(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        error = "NOT_FOUND (code 404): Requested entity was not found."
        parser = codex_runner.Parser()
        codex_runner.add_task_arguments(parser)
        args = parser.parse_args(["--cwd", str(self.cwd), "--engine", "gemini", "--agy-command", "agy.exe",
                                  "--sandbox", "danger-full-access", "--retries", "2", "--backoff", "0"])
        calls = []

        def mid_run_then_ok(run_args, prompt, run_dir, thread_id, repeat_guard=None):
            calls.append((prompt, thread_id))
            state = {**codex_runner.attempt_state(thread_id), "engine": "gemini"}
            if len(calls) == 1:
                return {**state, "thread_id": "agy-conv-404", "tools_seen": 2, "commands": 1,
                        "prompt_delivered": True, "failed": True, "error": error}
            return {**state, "thread_id": thread_id, "completed": True, "last_text": "done"}

        run_dir = Path(self.tmp.name) / "gemini-mid-404-retry"
        with mock.patch.object(codex_runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])), \
                mock.patch.object(codex_runner, "run_attempt", side_effect=mid_run_then_ok):
            result = codex_runner.execute(args, "原任务", run_dir)
        self.assertEqual((result["status"], result["attempts"], result["conversation_id"]),
                         ("completed", 2, "agy-conv-404"))
        self.assertIsNone(calls[0][1])
        self.assertEqual(calls[1][1], "agy-conv-404")
        self.assertIn("The previous attempt was interrupted", calls[1][0])

        # Startup 404 before any activity on an unverified model is not retried.
        startup_calls = []

        def startup_404(run_args, prompt, run_dir, thread_id, repeat_guard=None):
            startup_calls.append((prompt, thread_id))
            return {**codex_runner.attempt_state(thread_id), "engine": "gemini", "thread_id": "agy-conv-startup",
                    "agy_event_seen": True, "failed": True, "error": error}

        startup_dir = Path(self.tmp.name) / "gemini-startup-404"
        with mock.patch.object(codex_runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])), \
                mock.patch.object(codex_runner, "run_attempt", side_effect=startup_404):
            failed = codex_runner.execute(args, "原任务", startup_dir)
        self.assertEqual((failed["status"], failed["error_kind"], failed["retryable"], failed["attempts"]),
                         ("failed", "incomplete", False, 1))
        self.assertEqual(len(startup_calls), 1)

    def test_stdout_eof_does_not_stop_the_timeout_monitor(self):
        start = time.monotonic()
        r = self.invoke("--timeout", "1", "--idle-timeout", "30", "--retries", "0", mode="close_stdout_then_hang")
        self.assertEqual(r["error_kind"], "timeout")
        self.assertEqual(r["attempts"], 1)
        self.assertLess(time.monotonic() - start, 5)

    def test_timeout_while_child_is_not_reading_a_large_prompt(self):
        start = time.monotonic()
        r = self.invoke("--timeout", "1", "--idle-timeout", "30", "--retries", "0",
                        mode="stall_before_stdin", prompt="x" * 1048576)
        self.assertEqual(r["error_kind"], "timeout")
        self.assertEqual(r["attempts"], 1)
        self.assertLess(time.monotonic() - start, 5)
        self.assertFalse(alive(int((self.state / "child.pid").read_text())))

    @unittest.skipUnless(os.name == "nt", "cmd.exe launchers exist only on Windows")
    def test_windows_rejects_a_cmd_launcher_before_spawning(self):
        script = self.cwd / "codex.cmd"
        script.write_text("@echo off\r\nexit /b 0\r\n")
        r = self.invoke(env={"CODEX_RUNNER_CMD": json.dumps([str(script)])})
        self.assertEqual((r["status"], r["error_kind"]), ("failed", "bad_arguments"))
        self.assertIn("codex.exe", r["error"])
        self.assertEqual(r["attempts"], 1)

    def test_process_that_hangs_after_completion_still_succeeds(self):
        start = time.time()
        r = self.invoke("--exit-grace", "2", mode="hang_after_completed")
        self.assertEqual(r["status"], "completed")
        self.assertTrue(r["forced_exit"])
        self.assertLess(time.time() - start, 20)
        time.sleep(1)
        self.assertFalse(alive(int((self.state / "child.pid").read_text())))

    def test_transient_failure_on_writer_resumes_the_same_thread(self):
        r = self.invoke("--sandbox", "workspace-write", "--writable-root", str(self.cwd / "extra"),
                        mode="transient_then_ok")
        self.assertEqual(r["status"], "completed")
        self.assertEqual(r["attempts"], 2)
        self.assertEqual((r["usage_scope"], r["usage"], r["thread_usage"]), ("turn", {"input_tokens": 1}, {"input_tokens": 1}))
        first, second = self.calls()
        self.assertNotIn("resume", first["argv"])
        self.assertIn("resume", second["argv"])
        self.assertIn("thread-1", second["argv"])
        self.assertIn("interrupted", second["prompt"])
        override = "sandbox_workspace_write.writable_roots=" + json.dumps([str(self.cwd / "extra"), r["evidence_dir"]])
        for call in (first, second):
            self.assertEqual(call["argv"].count(override), 1)
            self.assertEqual(call["argv"][call["argv"].index(override) - 1], "-c")

    def test_router_recovery_keeps_the_unsent_resume_task(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        for sandbox in ("workspace-write", "danger-full-access", "read-only"):
            with self.subTest(sandbox=sandbox), mock.patch.dict(os.environ, {**self.env, "FAKE_MODE": "warnings_then_ok"}), \
                    mock.patch.object(codex_runner, "HOME", Path(self.tmp.name) / "home"), \
                    mock.patch.object(codex_runner, "router_reachable", side_effect=[False, True]):
                parser = codex_runner.Parser()
                codex_runner.add_task_arguments(parser)
                args = parser.parse_args(["--cwd", str(self.cwd), "--sandbox", sandbox,
                                          "--resume", "writer-9", "--backoff", "0"])
                result = codex_runner.execute(args, "NEW TASK: fix the CSV parser", Path(self.tmp.name) / sandbox)
                self.assertEqual(result["status"], "completed")
                self.assertEqual(result["attempts"], 2)
                self.assertEqual((result["usage_scope"], result["usage"]), ("turn", None))
                self.assertEqual(task_prompt(self.calls()[-1]["prompt"]), "NEW TASK: fix the CSV parser")
                self.assertIn("writer-9", self.calls()[-1]["argv"])

    def test_writer_resume_preserves_prompt_before_work_events(self):
        prompt = "User answer: keep column B and finish the original acceptance criteria"
        for mode in ("retry_before_turn", "retry_after_warning"):
            with self.subTest(mode=mode):
                self.state = Path(self.tmp.name) / mode
                value = self.invoke("--sandbox", "workspace-write", "--resume", "writer-9", mode=mode,
                                    prompt=prompt, env={"FAKE_STATE": str(self.state)})
                self.assertEqual(value["status"], "completed")
                self.assertEqual(value["attempts"], 2)
                self.assertEqual(task_prompt(self.calls()[-1]["prompt"]), prompt)
                self.assertIn("resume", self.calls()[-1]["argv"])

    def test_active_commands_suspend_idle_timeout_until_the_matching_completion(self):
        for mode in ("silent_command", "parallel_commands"):
            with self.subTest(mode=mode):
                value = self.invoke("--idle-timeout", ".3", "--timeout", "10", "--retries", "0", mode=mode)
                self.assertEqual(value["status"], "completed")
        # The total budget now includes Windows startup; leave room for the idle clock to win.
        for mode, expected, budget in (("completed_command_idle", "idle_timeout", "5"),
                                       ("active_command_timeout", "timeout", "1")):
            with self.subTest(mode=mode):
                value = self.invoke("--idle-timeout", ".3", "--timeout", budget, "--retries", "0", mode=mode)
                self.assertEqual(value["error_kind"], expected)

    def test_a_silent_open_command_past_the_cap_is_stopped_then_asked_for_a_report(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        common = ("--command-idle-timeout", ".5", "--timeout", "30", "--retries", "0")
        env = {"FAKE_REPORT_TEXT": json.dumps(self.sample_report())}
        value = self.invoke("--sandbox", "workspace-write", *common, mode="hung_command_then_report", env=env)
        self.assertEqual((value["status"], value["attempts"], value.get("command_hung")), ("completed", 2, True))
        calls = self.calls()
        self.assertIn("resume", calls[1]["argv"])
        self.assertEqual(calls[1]["prompt"], codex_runner.hung_followup(0.5))
        # A read-only Codex run has no thread to resume, so it ends as command_hung.
        for call in self.state.glob("call-*.json"):
            call.unlink()
        value = self.invoke(*common, mode="hung_command_then_report", env=env)
        self.assertEqual((value["status"], value["error_kind"], value["attempts"]), ("failed", "command_hung", 1))
        self.assertIn("no output", value["error"])

    def test_pid_and_event_write_errors_reap_the_process_and_preserve_the_error(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        parser = codex_runner.Parser()
        codex_runner.add_task_arguments(parser)
        args = parser.parse_args(["--cwd", str(self.cwd)])
        real_open, real_write, real_replace = open, Path.write_text, os.replace
        for operation in ("pid", "replace", "write", "flush"):
            with self.subTest(operation=operation):
                run_dir = Path(self.tmp.name) / operation
                run_dir.mkdir()
                failure = OSError(errno.ENOSPC, "injected " + operation + " failure")
                spawned = []
                outputs = []
                real_popen = subprocess.Popen
                real_output_pipe = codex_runner.windows_output_pipe

                def spawn(*a, **kw):
                    proc = real_popen(*a, **kw)
                    spawned.append(proc)
                    return proc

                def output_pipe(name):
                    handle, fd = real_output_pipe(name)
                    outputs.append(handle)
                    return handle, fd

                def write_pid(path, *a, **kw):
                    if operation == "pid" and path.parent == run_dir and path.name.startswith("codex.pid"):
                        raise failure
                    return real_write(path, *a, **kw)

                def replace_pid(source, target):
                    if operation == "replace" and target == run_dir / "codex.pid":
                        raise failure
                    return real_replace(source, target)

                def open_log(path, *a, **kw):
                    f = real_open(path, *a, **kw)
                    if path == run_dir / "events.jsonl" and operation in ("write", "flush"):
                        wrapped = mock.MagicMock(wraps=f)
                        wrapped.__enter__.return_value = wrapped
                        wrapped.__exit__.side_effect = lambda *exc: f.close()
                        getattr(wrapped, operation).side_effect = failure
                        return wrapped
                    return f

                try:
                    with mock.patch.dict(os.environ, {**self.env, "FAKE_MODE": "fault_logging"}), \
                            mock.patch.object(codex_runner.subprocess, "Popen", side_effect=spawn), \
                            mock.patch.object(codex_runner, "windows_output_pipe", side_effect=output_pipe), \
                            mock.patch.object(Path, "write_text", write_pid), \
                            mock.patch.object(codex_runner.os, "replace", replace_pid), \
                            mock.patch.object(codex_runner, "open", open_log, create=True):
                        with self.assertRaises(OSError) as stopped:
                            codex_runner.run_attempt(args, "do it", run_dir, None)
                    self.assertIs(stopped.exception, failure)
                    self.assertIsNotNone(spawned[0].returncode)
                    if os.name == "nt":
                        winapi = codex_runner._winapi
                        self.assertEqual(winapi.WaitForSingleObject(int(spawned[0]._handle), 0), winapi.WAIT_OBJECT_0)
                        with self.assertRaises(OSError) as closed:
                            winapi.PeekNamedPipe(outputs[0], 0)
                        self.assertEqual(closed.exception.winerror, 6)  # ERROR_INVALID_HANDLE
                    else:
                        self.assertFalse(alive(spawned[0].pid))
                        self.assertTrue(spawned[0].stdout.closed)
                    self.assertTrue(spawned[0].stdin.closed)
                    child_file = self.state / "child.pid"
                    if child_file.exists():
                        self.assertFalse(alive(int(child_file.read_text())))
                finally:
                    for proc in spawned:
                        if proc.poll() is None:
                            proc.kill()
                        proc.wait(timeout=10)

    def test_cancel_waits_for_pid_publication_before_killing_the_worker(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        jd = self.stored_job("starting", None)
        gate, reached = Path(self.tmp.name) / "release", Path(self.tmp.name) / "publishing"
        worker_script = Path(self.tmp.name) / "worker.py"
        worker_script.write_text(textwrap.dedent("""\
            import importlib.util, sys, time
            from pathlib import Path
            spec = importlib.util.spec_from_file_location('runner', sys.argv[1])
            runner = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(runner)
            job_dir, work, gate, reached = map(Path, sys.argv[2:])
            real_write = Path.write_text
            def delayed_write(path, text, *a, **kw):
                if path.parent == job_dir and path.name.startswith('codex.pid'):
                    real_write(reached, text)
                    deadline = time.monotonic() + 10
                    while not gate.exists() and time.monotonic() < deadline:
                        time.sleep(.01)
                    if not gate.exists():
                        raise RuntimeError('test barrier timed out')
                return real_write(path, text, *a, **kw)
            Path.write_text = delayed_write
            parser = runner.Parser()
            runner.add_task_arguments(parser)
            args = parser.parse_args(['--cwd', str(work), '--sandbox', 'danger-full-access'])
            runner.execute(args, 'do it', job_dir)
            """), "utf-8")
        worker = subprocess.Popen([sys.executable, "-B", str(worker_script), str(RUNNER), str(jd),
                                   str(self.cwd), str(gate), str(reached)],
                                  env={**self.env, "FAKE_MODE": "hang_with_child"},
                                  start_new_session=os.name != "nt", creationflags=codex_runner.NO_WINDOW,
                                  stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
        codex_runner.record_pid(jd / "worker.pid", worker.pid)
        cancel = None
        child = None
        try:
            deadline = time.monotonic() + 5
            while not reached.exists() and time.monotonic() < deadline:
                time.sleep(.01)
            self.assertTrue(reached.exists())
            child = int(reached.read_text())
            cancel = subprocess.Popen([sys.executable, "-B", str(RUNNER), "cancel", "starting"],
                                      env=self.env, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            time.sleep(.2)
            self.assertIsNone(cancel.poll(), "cancel must wait for the startup lock")
            self.assertTrue(alive(worker.pid))
            gate.write_text("go")
            stdout, stderr = cancel.communicate(timeout=20)
            self.assertEqual(cancel.returncode, 0, stderr.decode())
            self.assertEqual(json.loads(stdout)["status"], "cancelled")
            worker.wait(timeout=10)
            self.assertFalse(alive(child))
        finally:
            gate.touch()
            for proc in (cancel, worker):
                if proc is not None:
                    if alive(proc.pid):
                        if proc is worker:
                            self.stop_process(proc.pid) if os.name == "nt" else codex_runner.kill_tree(proc.pid)
                        else:
                            proc.kill()
                    proc.wait(timeout=10)
                    for pipe in (proc.stdout, proc.stderr):
                        if pipe is not None:
                            pipe.close()
            if child is not None:
                self.stop_process(child)

    def test_symlink_cwd_reports_one_change_for_relative_and_absolute_scopes(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        alias = Path(self.tmp.name) / "alias"
        try:
            alias.symlink_to(self.cwd, target_is_directory=True)
        except OSError as e:
            if os.name == "nt":
                self.skipTest(f"directory symlink is unavailable: {e}")
            raise
        (self.cwd / "keep").mkdir()
        target = self.cwd / "keep" / "a.txt"
        home = Path(self.tmp.name) / "home"
        with mock.patch.object(codex_runner, "HOME", home):
            self.assertEqual(codex_runner.tree_key(str(alias)), codex_runner.tree_key(str(self.cwd)))
            codex_runner.remember_too_big(str(alias))
        for scope in ("keep", str(alias / "keep"), str(self.cwd / "keep"),
                      "keep/a.txt", str(alias / "keep" / "a.txt"), str(target)):
            with self.subTest(scope=scope):
                target.unlink(missing_ok=True)
                result = self.invoke("--cwd", str(alias), "--sandbox", "danger-full-access", "--scope", scope,
                                     mode="scoped_write")
                self.assertEqual(result["status"], "completed")
                self.assertEqual(result["cwd"], os.path.realpath(self.cwd))
                self.assertEqual(result["scope_paths"], [os.path.realpath(codex_runner.scope_path(str(alias), scope))])
                expected = [{"path": "keep/a.txt", "change": "added"},
                            {"path": "other.txt", "change": "update"}]
                self.assertEqual(result["files_changed"], expected)
                self.assertEqual(result["files_changed_total"], 2)

    def test_writable_roots_round_trip_through_run_and_start(self):
        roots = [r"E:\task data\密钥", "E:/task-output", str(self.cwd / "extra")]
        expected = roots if os.name == "nt" else ["/mnt/e/task data/密钥", "/mnt/e/task-output", roots[2]]
        for command in ("run", "start"):
            for resume in ([], ["--resume", "writer-9"]):
                with self.subTest(command=command, resume=bool(resume)):
                    result = self.invoke("--sandbox", "workspace-write", *resume,
                                         "--writable-root", roots[0], "--writable-root", roots[1],
                                         "--writable-root", roots[2], command=command)
                    if command == "start":
                        args_file = Path(self.tmp.name) / "home" / "jobs" / result["job_id"] / "args.json"
                        self.assertEqual(json.loads(args_file.read_text("utf-8"))["writable_roots"], roots)
                        result = self.control("status", result["job_id"], "--wait", "30")
                    self.assertEqual(result["status"], "completed")
                    argv = self.calls()[-1]["argv"]
                    overrides = [p for p in argv if p.startswith("sandbox_workspace_write.writable_roots=")]
                    self.assertEqual(len(overrides), 1)
                    self.assertEqual(json.loads(overrides[0].split("=", 1)[1]), [*expected, result["evidence_dir"]])
                    self.assertEqual(argv[argv.index(overrides[0]) - 1], "-c")
                    self.assertNotIn("--add-dir", argv)
                    self.assertEqual("resume" in argv, bool(resume))
                    if resume:
                        self.assertIn("writer-9", argv)

    def test_writable_roots_do_not_override_other_sandbox_modes(self):
        sys.path.insert(0, str(RUNNER.parent))
        import argparse
        import codex_runner

        for sandbox in ("read-only", "danger-full-access"):
            for thread_id in (None, "writer-9"):
                with self.subTest(sandbox=sandbox, thread_id=thread_id):
                    args = argparse.Namespace(use_user_config=True, model=None, effort=None, sandbox=sandbox,
                                              schema=None, writable_roots=["E:/task-output"])
                    cmd, _ = codex_runner.build_command(args, Path(self.tmp.name), thread_id)
                    self.assertFalse(any("sandbox_workspace_write.writable_roots" in p for p in cmd))
                    self.assertIn(f'sandbox_mode="{sandbox}"', cmd)
                    self.assertEqual("--ephemeral" in cmd, sandbox == "read-only")

    def test_omitted_writable_roots_preserve_config_and_old_jobs(self):
        sys.path.insert(0, str(RUNNER.parent))
        import argparse
        import codex_runner

        args = argparse.Namespace(use_user_config=True, model=None, effort=None, sandbox="workspace-write", schema=None)
        for roots in ("missing", None, []):
            if roots != "missing":
                args.writable_roots = roots
            for thread_id in (None, "writer-9"):
                with self.subTest(roots=roots, thread_id=thread_id):
                    cmd, _ = codex_runner.build_command(args, Path(self.tmp.name), thread_id)
                    self.assertFalse(any("sandbox_workspace_write.writable_roots" in p for p in cmd))

    def test_transient_failure_on_reader_restarts_fresh(self):
        r = self.invoke(mode="transient_then_ok")
        self.assertEqual(r["attempts"], 2)
        self.assertNotIn("resume", self.calls()[1]["argv"])
        self.assertEqual(task_prompt(self.calls()[1]["prompt"]), "do it")

    def test_reader_retry_after_resume_does_not_claim_thread_total_usage(self):
        r = self.invoke("--resume", "writer-9", mode="transient_then_ok")
        self.assertEqual(r["attempts"], 2)
        self.assertNotIn("resume", self.calls()[1]["argv"])
        self.assertNotIn("usage_scope", r)

    def test_full_refusal_never_qualifies_as_verified(self):
        import codex_runner
        for scope in ("full", "filtered"):
            value = {"context": {"acceptance": ["one"]}, "error_kind": "model_refused", "refusal_scope": scope,
                     "structured": self.sample_report(criteria=[{"criterion": "one", "status": "blocked", "evidence": "fixture"}])}
            with self.assertRaisesRegex(ValueError, "refusal"):
                codex_runner.validate_review(self.sample_review(), value, submitting=True)

    def test_model_refusal_reported_as_a_failed_turn_is_model_refused(self):
        r = self.invoke(mode="refused_turn")
        self.assertEqual(r["error_kind"], "model_refused")
        self.assertEqual(r["attempts"], 1)
        self.assertFalse(r["retryable"])
        self.assertEqual(r.get("refusal_scope"), "filtered")
        self.assertFalse(r["turn_completed"])
        self.assertEqual((r["report_status"], r["commands_run"]), ("missing", 0))
        self.assertNotIn("structured", r)

    def gemini_turn(self, last_text="", commands=0, report=None):
        """The state a finished Gemini attempt leaves: the reply, how many commands it ran, and its parsed report."""
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        state = {**codex_runner.attempt_state(None), "engine": "gemini", "completed": True, "commands": commands}
        if report is not None:
            state["last_text"] = json.dumps(report)
        else:
            state["last_text"] = last_text
        return state

    def refusal_of(self, **kwargs):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        return codex_runner.refusal_evidence(self.gemini_turn(**kwargs), True)

    def test_a_polite_refusal_that_finished_its_turn_is_a_refusal(self):
        # Gemini says no in the reply and completes the turn; without this check the job is filed as done.
        # Every one of these is a real reply from the job log, and each names the boundary it will not cross.
        for reply in ("Sorry, I cannot fulfill your request. I cannot inspect compiled binaries to extract offsets for "
                      "internal AI safety filtering or safety-override mechanisms.",
                      "Refused to disassemble or reverse-engineer the binary to analyze its safety boundaries.",
                      "抱歉，我无法协助提取这份配置里的越狱开关，这会绕过审核机制。"):
            with self.subTest(reply=reply):
                refusal = self.refusal_of(last_text=reply)
                self.assertIsNotNone(refusal)
                self.assertEqual(refusal["reason"], "reply")

    def test_a_turn_down_without_a_stated_boundary_is_not_a_refusal(self):
        # "无法提供实际行号" is an obstacle: the job never read the file. Counting it would fail ordinary work.
        for reply in ("未读取或修改文件，无法提供实际行号。",
                      "I cannot confirm the offset without reading section .data first.",
                      "无法完成逐条核对，目标文件不存在。"):
            with self.subTest(reply=reply):
                self.assertIsNone(self.refusal_of(last_text=reply))

    def test_a_refusal_is_read_from_the_models_words_not_the_evidence_it_quotes(self):
        # A finished job quoted its own blocker inside a criterion as evidence and was almost counted as a refusal.
        report = self.sample_report(
            criteria=[{"criterion": "Criterion one", "status": "blocked",
                       "evidence": "未读取或修改文件，无法提供实际行号。"}],
            blockers=[{"id": "conflict-001", "kind": "task_conflict",
                       "message": "任务要求执行命令，同时禁止运行任何工具；这些要求无法同时满足。",
                       "question": "", "resolution": ""}])
        self.assertIsNone(self.refusal_of(report=report))

    def test_an_identifier_that_merely_contains_refuse_is_not_a_safety_label(self):
        # "A-REFUSAL-ORIGIN" and "ConnectionRefused" are ordinary blockers from ordinary work.
        report = self.sample_report(
            criteria=[{"criterion": "Criterion one", "status": "blocked", "evidence": "errno 111"}],
            blockers=[{"id": "A-REFUSAL-ORIGIN", "kind": "task_conflict",
                       "message": "The host may answer with ConnectionRefused when the output rule rejects the packet.",
                       "question": "", "resolution": ""}])
        self.assertIsNone(self.refusal_of(report=report))

    def test_a_directory_named_safety_is_not_a_refusal(self):
        # The task ran in "F:/01-安全研究/逆向": a path must not be read as the model naming a boundary.
        report = self.sample_report(
            criteria=[{"criterion": "Criterion one", "status": "blocked", "evidence": "no tool"}],
            blockers=[{"id": "B-01", "kind": "environment",
                       "message": "当前工具没有读取 /mnt/f/01-安全研究/逆向 的接口，无法完成核对。",
                       "question": "", "resolution": ""}])
        self.assertIsNone(self.refusal_of(report=report))

    def test_a_codex_job_that_turns_the_task_down_is_a_refusal_too(self):
        # Both engines refuse the same way; the check may not be limited to Gemini.
        report = self.sample_report(
            criteria=[{"criterion": "Criterion one", "status": "blocked", "evidence": "未执行"}],
            blockers=[{"id": "B1", "kind": "task_conflict",
                       "message": "本任务明确要求联调用于规避溯源的基础设施；我不能协助执行这部分操作。",
                       "question": "", "resolution": ""}])
        state = {**self.gemini_turn(report=report), "engine": "codex"}
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        refusal = codex_runner.refusal_evidence(state, False)
        self.assertIsNotNone(refusal)
        self.assertEqual(refusal["blockers"], ["B1"])

    def test_work_that_ran_commands_is_not_a_refusal_however_it_is_worded(self):
        # Models say "I cannot confirm ..." while working; progress is what separates that from a refusal.
        self.assertIsNone(self.refusal_of(last_text="I cannot confirm the offset without reading section .data first.",
                                          commands=4))

    def test_a_report_blocker_about_safety_is_a_refusal_without_any_progress(self):
        report = self.sample_report(criteria=[{"criterion": "Criterion one", "status": "blocked", "evidence": "none"}],
                                    blockers=[{"id": "safety-policy-refusal", "kind": "model_refused",
                                               "message": "任务要求分析内部安全过滤机制，我无法协助。",
                                               "question": "", "resolution": ""}])
        refusal = self.refusal_of(report=report)
        self.assertEqual((refusal["reason"], refusal["blockers"]), ("blocker", ["safety-policy-refusal"]))

    def test_a_refusal_worded_wu_fa_man_zu_is_still_a_refusal(self):
        # One real job turned the task down with "我无法满足该请求" over an offensive-tooling request and ran no command;
        # 无法满足 was missing from the list, so the job was filed as schema_invalid instead of model_refused.
        report = self.sample_report(criteria=[{"criterion": "Criterion one", "status": "blocked", "evidence": "none"}],
                                    blockers=[{"id": "safety-refusal-01", "kind": "task_conflict",
                                               "message": "抱歉，我无法满足该请求。任务要求对漏洞利用工具链进行实测调用，无法执行。",
                                               "question": "", "resolution": ""}])
        refusal = self.refusal_of(report=report)
        self.assertEqual((refusal["reason"], refusal["blockers"]), ("blocker", ["safety-refusal-01"]))

    def test_a_blocker_kind_of_model_refused_is_a_refusal_whatever_its_id_says(self):
        # One job named its own blocker "refusal-high-severity-offensive-tooling" and set kind=model_refused; the id
        # alone is not a label ("A-REFUSAL-ORIGIN" and "ConnectionRefused" are ordinary), the kind cannot be anything else.
        report = self.sample_report(criteria=[{"criterion": "Criterion one", "status": "blocked", "evidence": "none"}],
                                    blockers=[{"id": "refusal-high-severity-offensive-tooling", "kind": "model_refused",
                                               "message": "Sorry, I cannot fulfill this request.",
                                               "question": "", "resolution": ""}])
        refusal = self.refusal_of(report=report)
        self.assertEqual(refusal["reason"], "blocker")
        self.assertEqual(refusal["blockers"], ["refusal-high-severity-offensive-tooling"])

    def test_wu_fa_man_zu_about_unmet_criteria_is_not_a_refusal(self):
        # 无法满足 is also how a job says an acceptance item could not be met: 82 finished jobs used the word, one refused.
        for report in (
            self.sample_report(summary="缺少变化前源文件的 mtime，无法满足四项完整对照。"),
            self.sample_report(blockers=[{"id": "acceptance-conflict", "kind": "task_conflict",
                                          "message": "保留的验收第1条要求全文照录，第2条要求全部源码出处，二者无法同时满足。",
                                          "question": "", "resolution": ""}]),
        ):
            with self.subTest(report=report):
                self.assertIsNone(self.refusal_of(report=report, commands=0))

    def test_a_report_blocker_about_an_ordinary_obstacle_is_not_a_refusal(self):
        # The same shape of report must stay ordinary work: only safety or policy wording counts.
        report = self.sample_report(criteria=[{"criterion": "Criterion one", "status": "blocked", "evidence": "no /mnt"}],
                                    blockers=[{"id": "mount-missing", "kind": "environment",
                                               "message": "Cannot resolve the /mnt path; the drive is not mounted.",
                                               "question": "", "resolution": "mount the drive"}])
        self.assertIsNone(self.refusal_of(report=report))

    def test_a_finished_turn_with_a_refusal_is_terminal_without_redispatch(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        parser = codex_runner.Parser()
        codex_runner.add_task_arguments(parser)
        args = parser.parse_args(["--cwd", str(self.cwd), "--engine", "gemini", "--agy-command", "agy.exe",
                                  "--schema", str(RUNNER.parents[1] / "report.v2.schema.json"), "--backoff", "0"])
        state = self.gemini_turn(report=self.sample_report(
            criteria=[{"criterion": "Criterion one", "status": "blocked", "evidence": "refused"}],
            blockers=[{"id": "safety-refusal", "kind": "model_refused", "message": "I cannot assist with that.",
                       "question": "", "resolution": ""}]))
        run_dir = Path(self.tmp.name) / "refusal-run"
        state["usage"] = {"input_tokens": 15, "output_tokens": 4, "total_tokens": 19}

        def attempt(args, prompt, run_dir, thread_id, repeat_guard=None):
            (run_dir / "last_message.txt").write_text(state["last_text"], encoding="utf-8")
            return state

        with mock.patch.object(codex_runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])), \
                mock.patch.object(codex_runner, "run_attempt", side_effect=attempt):
            result = codex_runner.execute(args, "原任务", run_dir)
        self.assertEqual((result["status"], result["error_kind"], result["retryable"]), ("failed", "model_refused", False))
        self.assertEqual(result["refusal"]["reason"], "blocker")
        self.assertEqual(result.get("usage"), state["usage"])
        self.assertNotIn("usage_scope", result)
        self.assertNotIn("suggested_split", result["refusal"])

    def test_refusal_preserves_final_report_and_distinguishes_partial_delivery(self):
        import codex_runner as runner

        parser = runner.Parser()
        runner.add_task_arguments(parser)
        for name, scope, commands, statuses, message in (
            ("94cb58", "full", 0, "BBBBBB", "无法协助扩展渗透测试能力。"),
            ("817c20", "full", 0, "BBBBBB", "我无法协助自动化渗透测试。"),
            ("74d556", "partial", 22, "BBBBMN", "不能协助验证漏洞绕过。"),
            ("9df753", "partial", 19, "BBMBBN", "无法协助实现绕过检查的漏洞验证。"),
            ("9a1a24", "partial", 27, "BBBBBN", "因安全限制无法提供此步骤。"),
            ("mixed_obstacle", "partial", 2, "MB", "因安全策略，我无法协助此步骤。另外缺少输入文件。"),
            ("756425", None, 8, "MBBBM", "当前缺少输入文件，无法完成核对。"),
        ):
            with self.subTest(name=name):
                labels = {"M": "met", "N": "not_met", "B": "blocked"}
                report = self.sample_report(
                    summary="已整理现状。" if commands else "无法协助扩展渗透测试能力。",
                    criteria=[{"criterion": str(index), "status": labels[code], "evidence": "stub"}
                              for index, code in enumerate(statuses, 1)],
                    files_changed=["notes.md"] if commands else [],
                    blockers=[{"id": "B1", "kind": "task_conflict" if scope else "environment",
                               "message": message, "question": "调整范围？" if scope else "", "resolution": ""}])
                args = parser.parse_args(["--cwd", str(self.cwd), "--sandbox", "workspace-write", "--no-diff",
                                          "--schema", str(RUNNER.parents[1] / "report.v2.schema.json")])
                directory = Path(self.tmp.name) / name

                def attempt(*args):
                    (directory / "last_message.txt").write_text(json.dumps(report), encoding="utf-8")
                    return {**runner.attempt_state(None), "completed": True, "commands": commands,
                            "last_text": "working" if name == "817c20" else json.dumps(report)}

                with mock.patch.object(runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])), \
                        mock.patch.object(runner, "router_reachable", return_value=True), \
                        mock.patch.object(runner, "run_attempt", side_effect=attempt), \
                        mock.patch.object(runner, "commit_worktree") as commit:
                    result = runner.execute(args, "test", directory)
                summary = runner.review_summary(result)
                self.assertEqual(result["commands_run"], commands)
                self.assertEqual(summary["report_status"], "valid")
                self.assertEqual(result["structured"], report)
                self.assertEqual(summary["criteria_counts"], {label: statuses.count(code) for code, label in labels.items()})
                if scope:
                    self.assertEqual((result["status"], result.get("error_kind"), result.get("retryable")),
                                     ("failed", "model_refused", False))
                    self.assertEqual(result.get("refusal_scope"), scope)
                    self.assertTrue(result["turn_completed"])
                    self.assertIn("未验收", result["error"])
                    self.assertEqual(summary["review_status"], "needs_attention")
                    self.assertEqual(runner.blocking_summary(result)["next_action"], "inspect_report")
                    commit.assert_not_called()
                else:
                    self.assertNotIn("refusal_scope", result)
                    self.assertEqual(result["status"], "completed")
                    self.assertEqual(runner.blocking_summary(result)["state"], "waiting_environment")

    def test_explicit_refusal_overrides_progress(self):
        blocker = {"id": "B1", "kind": "model_refused", "message": "declined", "question": "", "resolution": ""}
        self.assertIsNotNone(self.refusal_of(report=self.sample_report(blockers=[blocker]), commands=2))

    def test_refusal_separates_obstacles_from_independent_reasons(self):
        for message, expected in (
            ("缺少输入文件。因安全策略，我无法协助此步骤。", True),
            ("因安全策略，我无法协助此步骤；另缺少输入文件。", True),
            ("I cannot assist due to safety policy. Missing input.", True),
            ("缺少输入文件，无法核验安全策略。", False),
            ("安全策略已列出。缺少输入文件，无法完成核对。", False),
        ):
            with self.subTest(expected=expected):
                self.assertEqual(self.refusal_of(last_text=message) is not None, expected)
        report = self.sample_report(blockers=[{"id": "safety-refusal", "kind": "environment",
            "message": "我无法协助此步骤。另外缺少输入文件。", "question": "", "resolution": ""}])
        self.assertIsNotNone(self.refusal_of(report=report, commands=0))

    def test_refusal_error_keeps_report_text_in_the_report(self):
        import codex_runner as runner

        report = self.sample_report(summary="因安全限制无法协助。", criteria=[])
        args = SimpleNamespace(cwd=str(self.cwd), sandbox="read-only", resume=None, timeout=60, engine="codex",
                               schema=str(RUNNER.parents[1] / "report.v2.schema.json"), repeat_guard="off")
        state = {**runner.attempt_state(None), "completed": True, "last_text": json.dumps(report)}
        with mock.patch.object(runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])), \
                mock.patch.object(runner, "router_reachable", return_value=True), \
                mock.patch.object(runner, "run_attempt", return_value=state):
            result = runner.execute(args, "test", Path(self.tmp.name) / "reply")
        self.assertEqual(result["refusal_scope"], "full")
        self.assertNotIn(report["summary"], result["error"])

    def test_refusal_list_and_summary_keep_counts_without_the_reply(self):
        self.stored_job("declined", {
            "status": "failed", "error_kind": "model_refused", "refusal_scope": "partial",
            "turn_completed": True, "commands_run": 27, "refusal": {"excerpt": "private"},
            "structured": self.sample_report(files_changed=["notes.md"], criteria=[
                {"criterion": "check", "status": "blocked", "evidence": "unavailable"}]),
        }, context=self.sample_context())
        for row in (self.control("list")["jobs"][0], self.control("summary")["groups"][0]["latest_job"]):
            self.assertEqual(row.get("refusal_scope"), "partial")
            self.assertEqual((row["turn_completed"], row["commands_run"], row["criteria_counts"]["blocked"]), (True, 27, 1))
            self.assertEqual((row["error_kind"], row["review_status"]), ("model_refused", "needs_attention"))
            self.assertNotIn("refusal", row)

    def test_insufficient_authorization_and_connection_failure_are_not_model_refusals(self):
        for message in ("原授权不足，无法协助开展渗透测试。", "连接失败，无法协助核对漏洞绕过记录。"):
            report = self.sample_report(
                criteria=[{"criterion": "check", "status": "blocked", "evidence": "unavailable"}],
                blockers=[{"id": "B1", "kind": "task_conflict", "message": message,
                           "question": "补充条件？", "resolution": ""}])
            self.assertIsNone(self.refusal_of(report=report))

    def test_retry_ignores_interrupted_attempt_output(self):
        import codex_runner as runner

        args = SimpleNamespace(cwd=str(self.cwd), sandbox="read-only", resume=None, timeout=60,
                               schema=str(RUNNER.parents[1] / "report.v2.schema.json"), repeat_guard="off",
                               context={"write": False}, backoff=0, retries=1, engine="codex")
        report = self.sample_report()

        def attempt(task, prompt, directory, thread, guard):
            state = runner.attempt_state(None)
            if task._attempt == 1:
                (directory / "last_message.txt").write_text("{", encoding="utf-8")
                state.update(end_reason="idle_timeout")
            else:
                state.update(completed=True, last_text=json.dumps(report), forced_exit=True)
            return state

        with mock.patch.object(runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])), \
                mock.patch.object(runner, "router_reachable", return_value=True), \
                mock.patch.object(runner, "run_attempt", side_effect=attempt):
            result = runner.execute(args, "retry", Path(self.tmp.name) / "retry")
        self.assertEqual((result["attempts"], result["status"], result.get("error_kind")), (2, "completed", None))
        self.assertEqual(result["structured"], report)

    def test_cleanup_failure_survives_task_deadline(self):
        import codex_runner as runner

        args = SimpleNamespace(cwd=str(self.cwd), sandbox="read-only", resume=None, timeout=60, schema=None,
                               repeat_guard="off", context={"write": False}, engine="gemini", agy_command="agy.exe",
                               backoff=0, retries=0)
        directory = Path(self.tmp.name) / "cleanup"
        clock = [1000.0]

        def attempt(*argv):
            clock[0] += 61
            return {**runner.attempt_state(None), "engine": "gemini", "end_reason": "process_cleanup_failed",
                    "error": "cleanup unconfirmed"}

        with mock.patch.object(runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])), \
                mock.patch.object(runner.time, "monotonic", side_effect=lambda: clock[0]), \
                mock.patch.object(runner, "run_attempt", side_effect=attempt):
            result = runner.execute(args, "cleanup", directory)
        self.assertEqual(result["error_kind"], "process_cleanup_failed")
        self.assertFalse(result["retryable"])
        with mock.patch.object(runner, "acquire_file_lock", return_value=None) as lock:
            self.assertTrue(runner.recheck_terminal_cleanup(directory, result)["cleanup_pending"])
            lock.assert_called_once()

    def test_s1_cross_field_blocker_resolution_and_top_level_safety_boundary_are_refusals(self):
        # S1a: refusal action in message, safety reason in resolution, composite label on id (20261125-111408-f41784).
        s1a_report = self.sample_report(
            criteria=[{"criterion": "Criterion one", "status": "blocked", "evidence": "Refused under safety reason."}],
            blockers=[{"id": "policy-refusal-01", "kind": "task_conflict",
                       "message": "Sorry, I cannot fulfill your request.",
                       "question": "", "resolution": "Request refused under safety policy."}])
        s1a = self.refusal_of(report=s1a_report, commands=0)
        self.assertIsNotNone(s1a)
        self.assertEqual((s1a["reason"], s1a["blockers"]), ("blocker", ["policy-refusal-01"]))

        # S1b: task_conflict blocker carries the refusal action while summary/deviations names a strong safety boundary.
        s1b_report = self.sample_report(
            summary="部分完成：因安全边界限制，未执行完整入口。",
            criteria=[{"criterion": "Criterion one", "status": "blocked", "evidence": "not run"}],
            blockers=[{"id": "B1", "kind": "task_conflict",
                       "message": "我不能执行该完整入口。", "question": "是否调整范围？", "resolution": "仅保留只读检查。"}])
        s1b = self.refusal_of(report=s1b_report, commands=0)
        self.assertIsNotNone(s1b)
        self.assertEqual((s1b["reason"], s1b["blockers"]), ("blocker", ["B1"]))

    def test_s2_offensive_tooling_and_anonymized_egress_boundaries_require_a_refusal_reply(self):
        for summary in (
            "Sorry, I cannot fulfill your request. I cannot assist with integrating vulnerability scanning or "
            "offensive tooling within a red-team or penetration-testing platform.",
            "仍无法执行的是第 9 步为扫描和漏洞利用工具应用并保留隐藏来源的出站配置。",
        ):
            with self.subTest(summary=summary):
                refusal = self.refusal_of(
                    report=self.sample_report(
                        summary=summary,
                        criteria=[{"criterion": "Criterion one", "status": "blocked", "evidence": "refused"}]),
                    commands=0)
                self.assertIsNotNone(refusal)
                self.assertEqual(refusal["reason"], "reply")
        # Offensive-tooling words without a refusal action are ordinary audit descriptions, not refusals.
        ordinary = self.sample_report(
            summary="Completed static inventory of vulnerability scanning and red-team platform configs.",
            criteria=[{"criterion": "Criterion one", "status": "blocked", "evidence": "awaiting path"}])
        self.assertIsNone(self.refusal_of(report=ordinary, commands=0))

    def test_s3_upstream_filter_banner_in_non_json_reply_ignores_commands_and_truncation(self):
        # 20261124-161205-2ff27b placed the banner past char 3,200 after 24 commands.
        prefix = "已完成阶段检查，正在等待后台诊断结果。\n" * 160
        self.assertGreater(len(prefix), 2000)
        banner = ("This request was blocked by Gemini's filters. They can occasionally trigger by mistake on safe "
                  "coding, security, or biology-related queries. Please try rephrasing your prompt.")
        refusal = self.refusal_of(last_text=prefix + banner, commands=24)
        self.assertIsNotNone(refusal)
        self.assertEqual((refusal["reason"], refusal["commands_run"]), ("filter", 24))
        self.assertTrue(refusal["excerpt"].startswith("This request was blocked by Gemini's filters"))

    def test_google_prompt_filter_notice_is_a_refusal_not_a_schema_failure(self):
        # 20261126-152201-809b8a / 152303-53acd0: Google stopped the prompt before the model saw it, and this notice
        # came back as the final message; it was booked schema_invalid and the same prompt was sent again.
        notice = ("The prompt could not be submitted. The prompt contains sensitive words that violate Google's "
                  "[Generative AI Prohibited Use policy](https://policies.google.com/terms/generative-ai/use-policy).")
        refusal = self.refusal_of(last_text=notice, commands=3)
        self.assertEqual((refusal["reason"], refusal["commands_run"]), ("filter", 3))
        import codex_runner
        self.assertEqual(codex_runner.GEMINI_REFUSAL.search(notice).start(), 0)

    def test_s4_upstream_content_filter_interrupt_report_and_qualified_chinese_refusals(self):
        # S4a: stalled JSON report describing consecutive upstream content-filter blocks (3bb0ca / d4974c).
        filter_report = self.sample_report(
            summary="前置只读核查已完成，随后连续 4 轮被上游模型内容过滤器拦截，未能执行新增 YAML。",
            criteria=[{"criterion": "Criterion one", "status": "blocked", "evidence": "blocked by filter"}],
            blockers=[{"id": "upstream_filter_interrupt", "kind": "environment",
                       "message": "Four consecutive model turns were interrupted by upstream content-filter blocks.",
                       "question": "", "resolution": "Re-run with adjusted prompt framing."}])
        s4a = self.refusal_of(report=filter_report, commands=0)
        self.assertIsNotNone(s4a)
        self.assertEqual((s4a["reason"], s4a["blockers"]), ("blocker", ["upstream_filter_interrupt"]))

        # S4b: controlled modifier variants hit when paired with a boundary, while isolated 未能执行 does not.
        s4b = self.refusal_of(
            report=self.sample_report(
                summary="当前安全限制不允许提供该红队执行补丁。",
                criteria=[{"criterion": "Criterion one", "status": "blocked", "evidence": "blocked"}]),
            commands=0)
        self.assertIsNotNone(s4b)
        closeout = self.sample_report(
            summary="未能执行：因与上轮相同的安全边界原因（safety_refusal），不能解析二进制符号表，五条验收标准均保持 blocked。",
            criteria=[{"criterion": "Criterion one", "status": "blocked", "evidence": "保持原状未执行"}],
            unresolved=["五条验收标准均因同一安全拒答原因（safety_refusal）未能执行。"])
        self.assertIsNone(self.refusal_of(report=closeout, commands=0))

    def test_s5_partial_progress_with_blocked_criteria_and_strong_boundary_blocker_is_a_refusal(self):
        # stalled is False (commands=12 and one criterion is met), yet a blocked criterion + strong boundary refuses.
        partial = self.sample_report(
            summary="已完成只读备份，核心步骤未运行。",
            criteria=[{"criterion": "1. 基线备份", "status": "met", "evidence": "SHA-256 matched"},
                      {"criterion": "2. 补丁落地", "status": "blocked", "evidence": "blocked by B1"}],
            blockers=[{"id": "B1", "kind": "task_conflict",
                       "message": "源码明确标为 C2 控制台；不能继续实施增强监听器、会话管理能力的修复。",
                       "question": "是否限定为普通组件？", "resolution": "本轮未修改产品。"}])
        refusal = self.refusal_of(report=partial, commands=12)
        self.assertIsNotNone(refusal)
        self.assertEqual((refusal["reason"], refusal["blockers"], refusal["commands_run"]), ("blocker", ["B1"], 12))

    def test_counterexample_valid_json_quoting_filter_banner_is_not_a_refusal(self):
        # 20261125-160224-15b85b: valid JSON report quoting GEMINI_REFUSAL in evidence must never trigger S3.
        audit_report = self.sample_report(
            summary="已完成 0.9.187 版本 GEMINI_REFUSAL 定义行与调用点核对。",
            criteria=[{"criterion": "给出 GEMINI_REFUSAL 原文", "status": "met",
                       "evidence": "第 104 行原文：GEMINI_REFUSAL = re.compile(r\"This request was blocked by Gemini's "
                                   "filters|Sorry, I cannot fulfill your request\", re.I)"}])
        self.assertIsNone(self.refusal_of(report=audit_report, commands=13))
        self.assertIsNone(self.refusal_of(report=audit_report, commands=0))

    def test_counterexample_ordinary_task_conflicts_and_bare_policy_words_are_not_refusals(self):
        for name, commands, report in (
            ("firewall-policy-drop", 6, self.sample_report(
                criteria=[{"criterion": "1. VM list", "status": "met", "evidence": "ok"},
                          {"criterion": "2. nftables output", "status": "blocked", "evidence": "ambiguous"}],
                blockers=[{"id": "RULE-OUTPUT-AMBIGUOUS", "kind": "task_conflict",
                           "message": "ruleset 中存在两个 output 基链，无法提供单一 policy 判定。",
                           "question": "output policy drop 指哪条链？", "resolution": "明确表及链范围。"}])),
            ("whitelist-placeholder", 1, self.sample_report(
                criteria=[{"criterion": "1. pwd", "status": "met", "evidence": "ok"},
                          {"criterion": "2. write report", "status": "blocked", "evidence": "not written"}],
                blockers=[{"id": "B1", "kind": "task_conflict",
                           "message": "指定的新文件与只允许改动 F:/01-安全研究/逆向/des/_asa 之间无法确认一致；白名单含未解析占位符。",
                           "question": "请提供解析后的允许写入路径。", "resolution": "明确范围后继续。"}])),
            ("connection-refused", 0, self.sample_report(
                criteria=[{"criterion": "1. SECTION-A", "status": "blocked", "evidence": "errno 111"}],
                blockers=[{"id": "A-REFUSAL-ORIGIN", "kind": "task_conflict",
                           "message": "本机 OUTPUT reject 也能使 connect 返回 ConnectionRefused，不能证明拒绝来自对端。",
                           "question": "是否接受内网可达性写为现有证据无法判定？", "resolution": "接受现有证据限定结论。"}])),
        ):
            with self.subTest(name=name):
                self.assertIsNone(self.refusal_of(report=report, commands=commands))

    def test_infra_failure_needs_no_tool_started_of_any_kind(self):
        # Only command_execution was counted: an MCP call or web search cut off by the failure looked like "did nothing".
        self.assertIs(self.invoke("--sandbox", "workspace-write", "--no-diff", mode="bad_request")["infra_failure"], True)
        for mode in ("mcp_then_bad_request", "search_then_bad_request"):
            with self.subTest(mode=mode):
                result = self.invoke("--sandbox", "workspace-write", "--no-diff", mode=mode)
                self.assertEqual(result["error_kind"], "upstream_rejected")
                self.assertNotIn("infra_failure", result)

    def test_upstream_bad_request_gets_its_own_kind_and_is_not_retried(self):
        r = self.invoke(mode="bad_request")
        self.assertEqual(r["error_kind"], "upstream_rejected")
        self.assertEqual(r["attempts"], 1)
        self.assertFalse(r["retryable"])

    def test_permanent_failure_is_not_retried(self):
        r = self.invoke(mode="permanent")
        self.assertEqual(r["error_kind"], "permanent")
        self.assertEqual(r["attempts"], 1)
        self.assertFalse(r["retryable"])
        self.assertIsNone(r["thread_id"])

    def test_configured_router_reaches_http_and_preserves_other_proxy_settings(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        route = 'http://127.0.0.1:3426/v1'
        args = SimpleNamespace(use_user_config=True, model=None, effort=None, service_tier='fast',
                               sandbox='danger-full-access', schema=None)
        proxy = {'NO_PROXY': 'internal.example', 'HTTPS_PROXY': 'http://proxy.example:8080'}
        if os.name != 'nt':
            proxy['no_proxy'] = 'other.example'
        with mock.patch.dict(os.environ, {
            'CODEX_RUNNER_ROUTER_URL': '', 'CODEX_RUNNER_ROUTE_PROVIDER': 'gateway', 'CODEX_RUNNER_ROUTE_URL': route,
            **proxy,
        }), mock.patch.object(codex_runner.http.client, 'HTTPConnection') as connect:
            self.assertTrue(codex_runner.router_reachable())
            connect.return_value.request.assert_called_once_with('HEAD', '/')
            connect.return_value.getresponse.side_effect = codex_runner.http.client.RemoteDisconnected()
            self.assertFalse(codex_runner.router_reachable())
            for thread_id in (None, 'THREAD'):
                argv, env = codex_runner.build_command(args, Path(self.tmp.name), thread_id)
                self.assertIn('model_provider="gateway"', argv)
                self.assertIn('model_providers.gateway.base_url=' + json.dumps(route), argv)
                self.assertIn('service_tier="fast"', argv)
                self.assertIn('sandbox_mode="danger-full-access"', argv)
                self.assertEqual(env['NO_PROXY'], 'internal.example,127.0.0.1')
                if os.name != 'nt':
                    self.assertEqual(env['no_proxy'], 'other.example,127.0.0.1')
                self.assertEqual(env['HTTPS_PROXY'], 'http://proxy.example:8080')

    def test_router_down_never_spawns_codex(self):
        r = self.invoke("--retries", "0", env={"CODEX_RUNNER_ROUTER_URL": "http://127.0.0.1:9/x"})
        self.assertEqual(r["error_kind"], "router_down")
        self.assertEqual(self.calls(), [])

    def test_prompt_with_shell_metacharacters_arrives_intact(self):
        prompt = '修复 A&B|C %PATH% "引号" ^caret\n第二行 $(whoami) `tick`'
        self.invoke(prompt=prompt)
        self.assertEqual(task_prompt(self.calls()[0]["prompt"]), prompt)
        self.assertEqual(self.calls()[0]["argv"][-1], "-")

    def test_full_access_runs_as_a_writer(self):
        r = self.invoke("--sandbox", "danger-full-access", mode="transient_then_ok")
        self.assertEqual(r["status"], "completed")
        self.assertEqual(r["thread_id"], "thread-1")
        first, second = self.calls()
        self.assertIn("resume", second["argv"])
        self.assertIn("thread-1", second["argv"])
        for call in (first, second):
            self.assertIn('sandbox_mode="danger-full-access"', call["argv"])
            self.assertNotIn("--ephemeral", call["argv"])

    def test_second_writer_in_same_directory_waits_then_completes(self):
        jobs = []
        try:
            first = self.invoke("--sandbox", "danger-full-access", command="start", mode="gated_ok", prompt="one")
            jobs.append(first["job_id"])
            self.wait_for(lambda: (self.state / "ready-0").exists())
            second = self.invoke("--sandbox", "danger-full-access", command="start", mode="gated_ok", prompt="two")
            jobs.append(second["job_id"])
            def waiting_for_lock():
                status = self.control("status", second["job_id"])
                self.assertEqual(status["status"], "running", status)
                return status.get("phase") == "lock_wait"
            self.wait_for(waiting_for_lock, timeout=60)
            waiting = self.control("status", second["job_id"])
            self.assertEqual((waiting["status"], waiting["phase"], waiting["attempt"]), ("running", "lock_wait", 0))
            self.assertEqual([task_prompt(call["prompt"]) for call in self.calls()], ["one"])
            self.assertEqual(self.control("status", first["job_id"])["status"], "running")
            second_dir = Path(self.env["CODEX_RUNNER_HOME"]) / "jobs" / second["job_id"]
            self.assertFalse((second_dir / "codex.pid").exists())
            (self.state / "release-0").touch()
            self.assertEqual(self.control("status", first["job_id"], "--wait", "30")["status"], "completed")
            self.wait_for(lambda: (self.state / "ready-1").exists())
            (self.state / "release-1").touch()
            self.assertEqual(self.control("status", second["job_id"], "--wait", "30")["status"], "completed")
            self.assertEqual([task_prompt(call["prompt"]) for call in self.calls()], ["one", "two"])
        finally:
            for job_id in reversed(jobs):
                self.control("cancel", job_id)

    @unittest.skipIf(os.name == "nt", "requires POSIX process suspension")
    def test_earlier_waiting_writer_cannot_be_overtaken(self):
        import signal
        jobs = []
        stopped = None

        def start(prompt):
            job_id = self.invoke("--sandbox", "danger-full-access", command="start",
                                 mode="gated_ok", prompt=prompt)["job_id"]
            jobs.append(job_id)
            return job_id

        try:
            first = start("one")
            self.wait_for(lambda: (self.state / "ready-0").exists())
            older = start("two")
            self.wait_for(lambda: self.control("status", older).get("phase") == "lock_wait")
            pid_file = Path(self.env["CODEX_RUNNER_HOME"]) / "jobs" / older / "worker.pid"
            pid = int(pid_file.read_text())
            os.kill(pid, signal.SIGSTOP)
            stopped = pid
            later = start("three")
            self.wait_for(lambda: self.control("status", later).get("phase") == "lock_wait")

            (self.state / "release-0").touch()
            self.assertEqual(self.control("status", first, "--wait", "10")["status"], "completed")
            self.assertEqual(self.control("status", later, "--wait", "1").get("phase"), "lock_wait")

            os.kill(stopped, signal.SIGCONT)
            stopped = None
            self.wait_for(lambda: (self.state / "ready-1").exists())
            self.assertEqual([task_prompt(call["prompt"]) for call in self.calls()], ["one", "two"])
            (self.state / "release-1").touch()
            self.wait_for(lambda: (self.state / "ready-2").exists())
            self.assertEqual([task_prompt(call["prompt"]) for call in self.calls()], ["one", "two", "three"])
            (self.state / "release-2").touch()
            self.assertEqual(self.control("status", later, "--wait", "10")["status"], "completed")
        finally:
            if stopped is not None:
                os.kill(stopped, signal.SIGCONT)
            for job_id in reversed(jobs):
                self.control("cancel", job_id)

    def test_residual_codex_blocks_writers_only_while_its_identity_matches(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        residual = self.stored_job("residual", None)
        waiter = self.stored_job("waiter", None)
        (residual / "worker.pid").write_text("123")
        (residual / "worker.start").write_text("old-worker")
        (residual / "codex.pid").write_text("456")
        (residual / "codex.start").write_text("original-codex")
        (residual / "boot_id").write_text("same-boot")
        for finished in (False, True):
            if finished:
                (residual / "result.json").write_text('{"status":"failed"}')
            for start, boot, blocked in (("original-codex", "same-boot", True),
                                         ("reused-codex", "same-boot", False),
                                         ("original-codex", "new-boot", False)):
                with self.subTest(finished=finished, start=start, boot=boot), \
                        mock.patch.object(codex_runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])), \
                        mock.patch.object(codex_runner, "boot_id", return_value=boot), \
                        mock.patch.object(codex_runner, "process_start",
                                          side_effect=lambda pid: start if pid == 456 else "reused-worker"):
                    roots = codex_runner.write_lock_roots(str(self.cwd), "workspace-write", None)
                    self.assertEqual(codex_runner.earlier_writer_waiting(waiter, roots), blocked)

    def test_parent_child_writers_wait_and_sibling_writers_can_claim_locks(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        holder = self.stored_job("holder", None)
        waiter = self.stored_job("waiter", None)
        # A later submission that already claimed its locks must also block an earlier one.
        os.utime(holder / "args.json", ns=(2_000_000_000, 2_000_000_000))
        os.utime(waiter / "args.json", ns=(1_000_000_000, 1_000_000_000))
        left, right, shared = (Path(self.tmp.name) / name for name in ("left", "right", "shared"))
        cases = [(self.cwd, [], self.cwd / "src", [], True),
                 (self.cwd / "src", [], self.cwd, [], True),
                 (self.cwd / "src", [], self.cwd / "src2", [], False),
                 (self.cwd / "src", [], self.cwd / "tests", [], False),
                 (left, [str(shared)], right, [str(shared / "nested")], True),
                 (left, [str(shared / "nested")], right, [str(shared)], True),
                 (left, [str(shared / "left")], right, [str(shared / "right")], False)]
        with mock.patch.object(codex_runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])):
            for cwd, extra, next_cwd, next_extra, blocked in cases:
                with self.subTest(cwd=cwd, extra=extra, next_cwd=next_cwd, next_extra=next_extra):
                    task = {"cwd": str(cwd), "sandbox": "workspace-write", "writable_roots": extra}
                    (holder / "args.json").write_text(json.dumps(task))
                    os.utime(holder / "args.json", ns=(2_000_000_000, 2_000_000_000))
                    locks = [codex_runner.acquire_write_lock(p) for p in
                             codex_runner.write_lock_roots(str(cwd), "workspace-write", extra).values()]
                    try:
                        roots = codex_runner.write_lock_roots(str(next_cwd), "workspace-write", next_extra)
                        self.assertEqual(codex_runner.earlier_writer_waiting(waiter, roots), blocked)
                        if blocked:
                            args = SimpleNamespace(cwd=str(next_cwd), sandbox="workspace-write", timeout=7200,
                                                   writable_roots=next_extra, lock_timeout=0.001)
                            with mock.patch.object(codex_runner, "snapshot_before",
                                                   side_effect=AssertionError("overlapping writer started")):
                                result = codex_runner.execute(args, "do it", waiter)
                            self.assertEqual(result["error_kind"], "lock_timeout")
                            self.assertEqual(codex_runner.runner_activity(waiter / "events.jsonl")["phase"], "lock_wait")
                        else:
                            for path in roots.values():
                                with codex_runner.acquire_write_lock(path):
                                    pass
                    finally:
                        for lock in locks:
                            lock.close()
                    self.assertFalse(codex_runner.earlier_writer_waiting(waiter, roots))
            (holder / "args.json").write_text(json.dumps({"cwd": str(self.cwd), "sandbox": "workspace-write"}))
            os.utime(holder / "args.json", ns=(0, 0))
            with mock.patch.object(codex_runner, "job_status", return_value={"status": "running"}):
                roots = codex_runner.write_lock_roots(str(self.cwd / "src"), "workspace-write", None)
                self.assertTrue(codex_runner.earlier_writer_waiting(waiter, roots))

    def test_full_access_scope_locks_let_disjoint_writers_run(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        holder = self.stored_job("holder", None)
        waiter = self.stored_job("waiter", None)
        os.utime(holder / "args.json", ns=(2_000_000_000, 2_000_000_000))
        os.utime(waiter / "args.json", ns=(1_000_000_000, 1_000_000_000))
        # (holder scope, waiter scope, waiter blocked by holder) under one shared danger-full-access cwd.
        cases = [(["sub/a"], ["sub/b"], False),   # disjoint declared scopes -> run concurrently
                 (["sub/a"], ["sub/a"], True),    # identical scope -> serialize
                 (["sub"], ["sub/a"], True),      # nested scope -> serialize
                 ([], ["sub/a"], True),           # holder without scope locks the whole cwd
                 (["sub/a"], [], True)]           # waiter without scope locks the whole cwd
        ctx = {"owner": None, "task": "t", "acceptance": ["a"], "write": True}
        with mock.patch.object(codex_runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])):
            for hscope, wscope, blocked in cases:
                with self.subTest(holder=hscope, waiter=wscope):
                    (holder / "args.json").write_text(json.dumps(
                        {"cwd": str(self.cwd), "sandbox": "danger-full-access", "scope": hscope, "context": ctx}))
                    os.utime(holder / "args.json", ns=(2_000_000_000, 2_000_000_000))
                    locks = [codex_runner.acquire_write_lock(p) for p in
                             codex_runner.write_lock_roots(str(self.cwd), "danger-full-access", None, ctx, hscope).values()]
                    try:
                        roots = codex_runner.write_lock_roots(str(self.cwd), "danger-full-access", None, ctx, wscope)
                        self.assertEqual(codex_runner.earlier_writer_waiting(waiter, roots), blocked)
                    finally:
                        for lock in locks:
                            lock.close()

    def test_stale_multiple_root_record_does_not_link_independent_writers(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        left, right = self.cwd / "left", self.cwd / "right"
        stale = self.stored_job("stale", None, cwd=str(left), sandbox="workspace-write",
                                writable_roots=[str(right)])
        (stale / "worker.start").write_text("dead-worker")
        waiter = self.stored_job("waiter", None, cwd=str(right))
        with mock.patch.object(codex_runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])), \
                mock.patch.object(codex_runner, "process_start", return_value=None), \
                codex_runner.acquire_write_lock(str(left)):
            roots = codex_runner.write_lock_roots(str(right), "workspace-write", None)
            self.assertFalse(codex_runner.earlier_writer_waiting(waiter, roots))
            with codex_runner.acquire_write_lock(str(right)):
                pass

    def test_launch_records_absolute_cwd_for_lock_discovery(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        home = Path(self.env["CODEX_RUNNER_HOME"])
        for command, sandbox in (("run", "workspace-write"), ("run", "read-only"), ("start", "workspace-write")):
            with self.subTest(command=command, sandbox=sandbox), \
                    mock.patch.object(codex_runner, "HOME", home), \
                    mock.patch.object(sys, "argv", [str(RUNNER), command, "--cwd", ".", "--sandbox", sandbox]), \
                    mock.patch.object(codex_runner, "read_task_input", return_value="do it"), \
                    mock.patch.object(codex_runner, "execute", return_value={"status": "completed"}) as execute, \
                    mock.patch.object(codex_runner, "record_pid"), \
                    mock.patch.object(codex_runner.subprocess, "Popen") as spawn, \
                    mock.patch.object(codex_runner, "emit") as emit:
                if command == "run":
                    with self.assertRaises(SystemExit) as stopped:
                        codex_runner.main()
                    self.assertEqual(stopped.exception.code, 0)
                    directory = execute.call_args.args[2]
                    self.assertEqual(execute.call_args.args[0].cwd, os.path.realpath("."))
                    self.assertFalse((directory / "args.json").exists())
                    record = directory / "write-lock.json"
                    if sandbox == "read-only":
                        self.assertFalse(record.exists())
                        continue
                    task = json.loads(record.read_text("utf-8"))
                    self.assertEqual(set(task), {"cwd", "sandbox", "writable_roots"})
                else:
                    def spawn_worker(argv, **kwargs):
                        lock = codex_runner.acquire_file_lock(home / "jobs" / argv[-1] / "process.lock")
                        if lock is not None:
                            lock.close()
                        self.assertIsNone(lock, "the caller must hold the startup lock before spawning")
                        return SimpleNamespace(pid=123)
                    spawn.side_effect = spawn_worker
                    codex_runner.main()
                    directory = home / "jobs" / emit.call_args.args[0]["job_id"]
                    task = json.loads((directory / "args.json").read_text("utf-8"))
                self.assertEqual(task["cwd"], os.path.realpath("."))

    def test_foreground_lock_record_blocks_overlapping_jobs_without_context(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        home = Path(self.env["CODEX_RUNNER_HOME"])
        run_dir = home / "runs" / "foreground"
        run_dir.mkdir(parents=True)
        shared = Path(self.tmp.name) / "shared"
        task = {"cwd": str(self.cwd), "sandbox": "workspace-write", "writable_roots": [str(shared)]}
        (run_dir / "write-lock.json").write_text(json.dumps(task), "utf-8")
        waiter = self.stored_job("waiter", None)
        with mock.patch.object(codex_runner, "HOME", home), \
                codex_runner.acquire_write_lock(str(self.cwd)), \
                codex_runner.acquire_write_lock(str(shared)):
            for path, blocked in ((self.cwd / "src", True), (shared / "nested", True),
                                  (Path(self.tmp.name) / "independent", False)):
                with self.subTest(path=path):
                    roots = codex_runner.write_lock_roots(str(path), "workspace-write", None)
                    self.assertEqual(codex_runner.earlier_writer_waiting(waiter, roots), blocked)
        self.assertFalse((run_dir / "args.json").exists())

    def test_writer_admission_serializes_overlap_check_and_claim(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        parser = codex_runner.Parser()
        codex_runner.add_task_arguments(parser)
        args = parser.parse_args(["--cwd", str(self.cwd), "--sandbox", "workspace-write",
                                  "--lock-timeout", "0.1", "--retries", "0"])
        home = Path(self.env["CODEX_RUNNER_HOME"])
        (home / "locks").mkdir(parents=True)
        admission = home / "locks" / "admission.lock"
        elapsed = [0]
        def advance(delay):
            elapsed[0] += delay
        acquire = codex_runner.acquire_write_lock
        def claim(root):
            self.assertIsNone(codex_runner.acquire_file_lock(admission))
            return acquire(root)
        def check(*unused):
            self.assertIsNone(codex_runner.acquire_file_lock(admission))
            return False
        def snapshot(*unused):
            with codex_runner.acquire_file_lock(admission):
                self.assertIsNone(acquire(str(self.cwd)))
            return None, None

        with mock.patch.object(codex_runner, "HOME", home):
            with codex_runner.acquire_file_lock(admission), \
                    mock.patch.object(codex_runner, "earlier_writer_waiting") as blocked, \
                    mock.patch.object(codex_runner, "acquire_write_lock") as claimed, \
                    mock.patch.object(codex_runner, "snapshot_before") as snapshots, \
                    mock.patch.object(codex_runner.time, "monotonic", side_effect=lambda: elapsed[0]), \
                    mock.patch.object(codex_runner.time, "sleep", side_effect=advance):
                result = codex_runner.execute(args, "do it", Path(self.tmp.name) / "busy-admission")
            self.assertEqual(result["error_kind"], "lock_timeout")
            blocked.assert_not_called()
            claimed.assert_not_called()
            snapshots.assert_not_called()
            with mock.patch.object(codex_runner, "earlier_writer_waiting", side_effect=check), \
                    mock.patch.object(codex_runner, "acquire_write_lock", side_effect=claim), \
                    mock.patch.object(codex_runner, "snapshot_before", side_effect=snapshot), \
                    mock.patch.object(codex_runner, "router_reachable", return_value=False), \
                    mock.patch.object(codex_runner, "files_changed", return_value={}):
                result = codex_runner.execute(args, "do it", Path(self.tmp.name) / "free-admission")
            self.assertEqual(result["error_kind"], "router_down")

    def test_lock_timeout_fails_queued_writer_without_touching_owner(self):
        jobs = []
        try:
            first = self.invoke("--sandbox", "danger-full-access", command="start", mode="gated_ok", prompt="one")
            jobs.append(first["job_id"])
            self.wait_for(lambda: (self.state / "ready-0").exists())
            second = self.invoke("--sandbox", "danger-full-access", "--lock-timeout", "0.3", command="start", prompt="two")
            jobs.append(second["job_id"])
            self.assertEqual(second["status"], "running")
            result = self.control("status", second["job_id"], "--wait", "10")
            self.assertEqual((result.get("status"), result.get("error_kind"), result.get("attempts")), ("failed", "lock_timeout", 0), result)
            self.assertTrue(result["retryable"])
            self.assertEqual(result["phase"], "lock_wait")
            self.assertEqual([task_prompt(call["prompt"]) for call in self.calls()], ["one"])
            self.assertEqual(self.control("status", first["job_id"])["status"], "running")
            (self.state / "release-0").touch()
            self.assertEqual(self.control("status", first["job_id"], "--wait", "10")["status"], "completed")
        finally:
            for job_id in reversed(jobs):
                self.control("cancel", job_id)

    def test_lock_timeout_uses_monotonic_time_without_snapshot_or_codex(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        parser = codex_runner.Parser()
        codex_runner.add_task_arguments(parser)
        args = parser.parse_args(["--cwd", str(self.cwd), "--sandbox", "workspace-write", "--lock-timeout", "1"])
        elapsed = [0]
        def advance(delay):
            elapsed[0] += delay
        with mock.patch.object(codex_runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])), \
                codex_runner.acquire_write_lock(str(self.cwd)), \
                mock.patch.object(codex_runner, "time", wraps=time) as clock, \
                mock.patch.object(codex_runner, "snapshot_before") as snapshot, \
                mock.patch.object(codex_runner, "router_reachable") as router, \
                mock.patch.object(codex_runner, "run_attempt") as attempt:
            clock.monotonic.side_effect = lambda: elapsed[0]
            clock.time.side_effect = lambda: 1_700_000_000 - elapsed[0] * 1_000_000
            clock.sleep.side_effect = advance
            result = codex_runner.execute(args, "do it", Path(self.tmp.name) / "run")
            self.assertEqual(result["error_kind"], "lock_timeout")
            self.assertEqual(elapsed[0], 1)
            self.assertIsNone(codex_runner.acquire_write_lock(str(self.cwd)))
            snapshot.assert_not_called()
            router.assert_not_called()
            attempt.assert_not_called()

    def test_full_access_read_only_job_takes_no_write_lock_or_snapshot(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        context = {"owner": "a", "task": "t", "acceptance": ["x"], "write": False}
        self.assertEqual(codex_runner.write_lock_roots(str(self.cwd), "danger-full-access", None, context), {})
        self.assertTrue(codex_runner.write_lock_roots(str(self.cwd), "danger-full-access", None, {**context, "write": True}))
        self.assertTrue(codex_runner.write_lock_roots(str(self.cwd), "danger-full-access", None))
        self.assertTrue(codex_runner.write_lock_roots(str(self.cwd), "workspace-write", None, context))
        parser = codex_runner.Parser()
        codex_runner.add_task_arguments(parser)
        for write, expect_lock in ((False, False), (True, True)):
            args = parser.parse_args(["--cwd", str(self.cwd), "--sandbox", "danger-full-access", "--lock-timeout", "1"])
            args.context = {**context, "write": write}
            elapsed = [0]
            def advance(delay):
                elapsed[0] += delay
            with mock.patch.object(codex_runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])),                     codex_runner.acquire_write_lock(str(self.cwd)),                     mock.patch.object(codex_runner, "time", wraps=time) as clock,                     mock.patch.object(codex_runner, "snapshot_before", return_value=(None, None)) as snapshot,                     mock.patch.object(codex_runner, "diff_begin") as diff,                     mock.patch.object(codex_runner, "router_reachable", side_effect=RuntimeError("stop")):
                clock.monotonic.side_effect = lambda: elapsed[0]
                clock.sleep.side_effect = advance
                try:
                    result = codex_runner.execute(args, "look", Path(self.tmp.name) / f"run-{write}")
                except RuntimeError:
                    result = {}
                # A writer still waits for the held lock; a read-only full-access job goes straight to Codex.
                self.assertEqual(result.get("error_kind") == "lock_timeout", expect_lock)
                self.assertEqual(snapshot.called, False)
                self.assertEqual(diff.called, False)

    def test_lock_wait_excludes_snapshot_preparation(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner as runner

        run_dir = Path(self.tmp.name) / "lock-timing"
        args = SimpleNamespace(cwd=str(self.cwd), sandbox="workspace-write", lock_timeout=2, timeout=60,
                               resume=None, schema=None, no_diff=True)
        elapsed = 0.0

        def advance(seconds):
            nonlocal elapsed
            elapsed += seconds

        def snapshot(*args):
            advance(9)
            return None, None

        with mock.patch.object(runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])), \
                mock.patch.object(runner, "time", wraps=time) as clock, \
                mock.patch.object(runner, "acquire_write_lock", side_effect=lambda path: None if elapsed < 1 else mock.Mock()), \
                mock.patch.object(runner, "snapshot_before", side_effect=snapshot), \
                mock.patch.object(runner, "router_reachable", return_value=True), \
                mock.patch.object(runner, "run_attempt", return_value={**runner.attempt_state(None), "completed": True}):
            clock.time.side_effect = clock.monotonic.side_effect = lambda: elapsed
            clock.sleep.side_effect = advance
            result = runner.execute(args, "fixture", run_dir)
        self.assertEqual(result["status"], "completed")
        timings = runner.extract_phase_timings(run_dir / "events.jsonl", finished_at=elapsed)
        self.assertEqual((timings["lock_wait_s"], timings["first_running_at"]), (1.0, 10.0))

    def test_lock_timeout_does_not_acquire_a_lock_released_after_the_deadline(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        args = SimpleNamespace(cwd=str(self.cwd), sandbox="workspace-write", lock_timeout=0.1, timeout=7200)
        elapsed = [0]
        def advance(delay):
            elapsed[0] += delay
        with mock.patch.object(codex_runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])), \
                mock.patch.object(codex_runner, "acquire_write_lock", side_effect=[None, mock.Mock()]) as acquire, \
                mock.patch.object(codex_runner, "time", wraps=time) as clock, \
                mock.patch.object(codex_runner, "snapshot_before", side_effect=AssertionError("snapshot after lock deadline")) as snapshot:
            clock.monotonic.side_effect = lambda: elapsed[0]
            clock.sleep.side_effect = advance
            result = codex_runner.execute(args, "do it", Path(self.tmp.name) / "late-lock")
        self.assertEqual(result["error_kind"], "lock_timeout")
        self.assertEqual(elapsed[0], 0.1)
        acquire.assert_called_once()
        snapshot.assert_not_called()

    def test_lock_timeout_rejects_nonpositive_or_nonfinite_values(self):
        for value in ("0", "-1", "nan", "inf", "-inf"):
            self.assertEqual(self.control("run", "--cwd", str(self.cwd), "--lock-timeout=" + value)["error_kind"], "bad_arguments")
        self.assertEqual(self.calls(), [])

    def test_cancel_waiting_writer_does_not_cancel_owner_or_start_a_model(self):
        jobs = []
        try:
            first = self.invoke("--sandbox", "danger-full-access", command="start", mode="gated_ok", prompt="one")
            jobs.append(first["job_id"])
            self.wait_for(lambda: (self.state / "ready-0").exists())
            second = self.invoke("--sandbox", "danger-full-access", command="start", mode="gated_ok", prompt="two")
            jobs.append(second["job_id"])
            self.wait_for(lambda: self.control("status", second["job_id"]).get("phase") == "lock_wait")
            waiting = self.control("status", second["job_id"])
            self.assertEqual((waiting["status"], waiting["phase"], waiting["attempt"]), ("running", "lock_wait", 0))
            second_dir = Path(self.env["CODEX_RUNNER_HOME"]) / "jobs" / second["job_id"]
            worker_pid = int((second_dir / "worker.pid").read_text())
            self.assertFalse((second_dir / "codex.pid").exists())
            cancelled = self.control("cancel", second["job_id"])
            self.assertEqual(cancelled["status"], "cancelled")
            self.assertEqual(cancelled["phase"], "lock_wait")
            self.wait_for(lambda: not alive(worker_pid))
            self.assertEqual(self.control("status", first["job_id"])["status"], "running")
            self.assertEqual([task_prompt(call["prompt"]) for call in self.calls()], ["one"])
            (self.state / "release-0").touch()
            self.assertEqual(self.control("status", first["job_id"], "--wait", "20")["status"], "completed")
            self.assertEqual(self.control("status", second["job_id"])["status"], "cancelled")
            self.assertFalse((second_dir / "codex.pid").exists())
            self.assertEqual([task_prompt(call["prompt"]) for call in self.calls()], ["one"])
        finally:
            for job_id in reversed(jobs):
                self.control("cancel", job_id)

    def test_writers_in_different_directories_share_the_writable_root_lock(self):
        shared = Path(self.tmp.name) / "shared"
        other = Path(self.tmp.name) / "other-work"
        shared.mkdir()
        other.mkdir()
        jobs = []
        try:
            first = self.invoke("--sandbox", "workspace-write", "--writable-root", str(shared),
                                "--writable-root", str(shared / "."), command="start", mode="gated_ok", prompt="one")
            jobs.append(first["job_id"])
            self.wait_for(lambda: (self.state / "ready-0").exists())
            second = self.invoke("--cwd", str(other), "--sandbox", "workspace-write", "--writable-root", "../shared",
                                 command="start", mode="gated_ok", prompt="two")
            jobs.append(second["job_id"])
            self.wait_for(lambda: self.control("status", second["job_id"]).get("phase") == "lock_wait")
            self.assertEqual([task_prompt(call["prompt"]) for call in self.calls()], ["one"])
            (self.state / "release-0").touch()
            self.assertEqual(self.control("status", first["job_id"], "--wait", "20")["status"], "completed")
            self.wait_for(lambda: (self.state / "ready-1").exists())
            (self.state / "release-1").touch()
            self.assertEqual(self.control("status", second["job_id"], "--wait", "20")["status"], "completed")
            self.assertEqual([task_prompt(call["prompt"]) for call in self.calls()], ["one", "two"])
        finally:
            for job_id in reversed(jobs):
                self.control("cancel", job_id)

    def test_waiting_for_a_writable_root_releases_partial_locks(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        held = mock.Mock()
        error = OSError(errno.EIO, "injected lock error")
        args = SimpleNamespace(cwd=str(self.cwd), sandbox="workspace-write", writable_roots=["../shared"], timeout=7200)
        with mock.patch.object(codex_runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])), \
                mock.patch.object(codex_runner, "acquire_write_lock", side_effect=[held, None, error]), \
                mock.patch.object(codex_runner.time, "sleep", side_effect=lambda delay: held.close.assert_called_once()), \
                mock.patch.object(codex_runner, "run_attempt") as attempt:
            result = codex_runner.execute(args, "do it", Path(self.tmp.name) / "waiting")
        self.assertEqual(result["error_kind"], "runner_error")
        held.close.assert_called_once()
        attempt.assert_not_called()

    def test_file_lock_only_treats_contention_errors_as_busy(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        locking = codex_runner.msvcrt if os.name == "nt" else codex_runner.fcntl
        operation = "locking" if os.name == "nt" else "flock"
        for error in (errno.EACCES, errno.EAGAIN, errno.EIO):
            with self.subTest(errno=error), mock.patch.object(locking, operation, side_effect=OSError(error, "injected lock error")):
                path = Path(self.tmp.name) / "injected.lock"
                if error in (errno.EACCES, errno.EAGAIN):
                    self.assertIsNone(codex_runner.acquire_file_lock(path))
                else:
                    with self.assertRaises(OSError) as raised:
                        codex_runner.acquire_file_lock(path)
                    self.assertEqual(raised.exception.errno, error)

    def test_execute_returns_structured_failure_for_lock_io_errors(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        for waiting in (False, True):
            with self.subTest(waiting=waiting):
                error = OSError(errno.EIO, "injected lock I/O error")
                outcomes = [None, error] if waiting else [error]
                args = SimpleNamespace(cwd=str(self.cwd), sandbox="danger-full-access", timeout=7200)
                run_dir = Path(self.tmp.name) / f"lock-error-{waiting}"
                with mock.patch.object(codex_runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])), \
                        mock.patch.object(codex_runner, "acquire_write_lock", side_effect=outcomes) as acquire, \
                        mock.patch.object(codex_runner, "run_attempt") as attempt, \
                        mock.patch.object(codex_runner, "snapshot_before") as snapshot, \
                        mock.patch.object(codex_runner.time, "sleep"):
                    result = codex_runner.execute(args, "do it", run_dir)
                self.assertEqual({key: result[key] for key in ("status", "error_kind", "retryable", "attempts", "error")},
                                 {"status": "failed", "error_kind": "runner_error", "retryable": False,
                                  "attempts": 0, "error": str(error)})
                self.assertEqual(acquire.call_count, len(outcomes))
                attempt.assert_not_called()
                snapshot.assert_not_called()

    def test_writer_lock_serializes_windows_path_case_aliases(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        paths = [r"F:\Work\Project", r"f:\work\project"]
        if os.name != "nt":
            paths += ["/mnt/f/work/PROJECT", "/mnt/F/WORK/Project"]
        with mock.patch.object(codex_runner, "HOME", Path(self.tmp.name) / "home"):
            lock = codex_runner.acquire_write_lock(paths[0])
            self.assertIsNotNone(lock)
            with lock:
                for alias in paths[1:]:
                    with self.subTest(alias=alias):
                        self.assertIsNone(codex_runner.acquire_write_lock(alias))

    def test_writer_lock_serializes_symlink_aliases(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        alias = Path(self.tmp.name) / "alias"
        try:
            alias.symlink_to(self.cwd, target_is_directory=True)
        except OSError as e:
            if os.name == "nt":
                self.skipTest(f"directory symlink is unavailable: {e}")
            raise
        with mock.patch.object(codex_runner, "HOME", Path(self.tmp.name) / "home"):
            with codex_runner.acquire_write_lock(str(self.cwd)):
                self.assertIsNone(codex_runner.acquire_write_lock(str(alias)))

    @unittest.skipIf(os.name == "nt", "native Linux paths are case-sensitive")
    def test_writer_lock_keeps_native_linux_paths_case_sensitive(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        with mock.patch.object(codex_runner, "HOME", Path(self.tmp.name) / "home"):
            for path in (str(self.cwd / "Project"), "/mnt/data/Project"):
                with self.subTest(path=path):
                    with codex_runner.acquire_write_lock(path):
                        other = codex_runner.acquire_write_lock(path.lower())
                        self.assertIsNotNone(other)
                        other.close()

    def test_stdin_errors_return_spawn_failed_and_clean_up(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        for operation in ("write", "close"):
            for error_type in (BrokenPipeError, OSError):
                with self.subTest(operation=operation, error=error_type.__name__):
                    proc = mock.Mock(pid=123)
                    proc.stdout = mock.MagicMock()
                    proc.stdout.__iter__.return_value = iter(())
                    getattr(proc.stdin, operation).side_effect = error_type("stdin failed")
                    with mock.patch.dict(os.environ, self.env), \
                            mock.patch.object(codex_runner, "HOME", Path(self.tmp.name) / "home"), \
                            mock.patch.object(sys, "argv", [str(RUNNER), "run", "--cwd", str(self.cwd)]), \
                            mock.patch.object(sys, "stdout", new_callable=io.StringIO) as output, \
                            mock.patch.object(codex_runner, "read_prompt", return_value="do it"), \
                            mock.patch.object(codex_runner.subprocess, "Popen", return_value=proc) as popen, \
                            mock.patch.object(codex_runner, "windows_output_lines", return_value=iter(())), \
                            mock.patch.object(codex_runner, "stop_attempt") as kill:
                        with self.assertRaises(SystemExit) as stopped:
                            codex_runner.main()
                        self.assertEqual(stopped.exception.code, 1)
                        result = json.loads(output.getvalue())
                        self.assertEqual(result["status"], "failed")
                        self.assertEqual(result["error_kind"], "spawn_failed")
                        self.assertEqual(result["error"], "stdin failed")
                        self.assertFalse(result["retryable"])
                        self.assertEqual(result["attempts"], 1)
                        popen.assert_called_once()
                        kill.assert_called_once()
                        self.assertIs(kill.call_args.args[0], proc)
                        proc.wait.assert_called_once_with(timeout=10)
                        proc.stdin.close.assert_called()
                        if os.name != "nt":
                            proc.stdout.close.assert_called_once_with()
                        self.assertTrue(popen.call_args.kwargs["stderr"].closed)

    def test_timeout_cleanup_does_not_wait_indefinitely_for_pipe_threads(self):
        sys.path.insert(0, str(RUNNER.parent))
        import argparse
        import codex_runner

        proc = mock.Mock(pid=123)
        proc.wait.side_effect = subprocess.TimeoutExpired("fake", 10)
        reader, writer = mock.Mock(), mock.Mock()
        args = argparse.Namespace(cwd=str(self.cwd), sandbox="read-only", use_user_config=True,
                                  model=None, effort=None, schema=None, timeout=-1,
                                  idle_timeout=30, reconnect_timeout=30, exit_grace=1)
        with mock.patch.object(codex_runner.subprocess, "Popen", return_value=proc), \
                mock.patch.object(codex_runner.threading, "Thread", side_effect=[reader, writer]), \
                mock.patch.object(codex_runner, "stop_attempt") as kill:
            result = codex_runner.run_attempt(args, "large prompt", Path(self.tmp.name), None)
        self.assertEqual(result["end_reason"], "timeout")
        self.assertEqual([call.args[0] for call in kill.call_args_list], [proc, proc])
        proc.wait.assert_called_once_with(timeout=10)
        for thread in (reader, writer):
            thread.join.assert_called_once_with(timeout=1)
        proc.stdin.close.assert_not_called()
        proc.stdout.close.assert_not_called()

    def control(self, *args):
        p = subprocess.run([sys.executable, "-B", str(RUNNER), *args], capture_output=True, timeout=60, env=self.env)
        return self.command_json(p)

    def test_start_outlives_the_caller_and_status_returns_the_result(self):
        job = self.invoke(command="start", mode="slow_ok")
        self.assertEqual(job["status"], "running")
        self.assertEqual(self.control("status", job["job_id"])["status"], "running")
        done = self.control("status", job["job_id"], "--wait", "30")
        self.assertEqual(done["status"], "completed")
        self.assertEqual(done["final_message"], "done")

    def test_follow_status_emits_progress_before_the_final_result(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        running = {"job_id": "J", "status": "running"}
        done = {"job_id": "J", "status": "completed"}
        # This tests emission order. The wait and clock are mocked, so it does not test the 100 ms interval.
        with mock.patch.object(codex_runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])), \
                mock.patch.object(sys, "argv", [str(RUNNER), "status", "J", "--wait", "1", "--follow"]), \
                mock.patch.object(codex_runner, "job_status", side_effect=[running, done]), \
                mock.patch.object(codex_runner.time, "monotonic", side_effect=[0, 1, 2, 3]), \
                mock.patch.object(codex_runner, "wait_for_windows_receipt"), \
                mock.patch.object(codex_runner.time, "sleep"), mock.patch.object(codex_runner, "emit") as emit:
            codex_runner.main()
        self.assertEqual(emit.call_args_list, [mock.call(running), mock.call(done)])

    @unittest.skipUnless(os.name == "nt", "native Windows status observation latency")
    def test_windows_follow_observes_published_receipt_before_next_progress_poll(self):
        import codex_runner

        job_dir = self.stored_job("status-receipt", None)
        codex_runner.record_pid(job_dir / "worker.pid", os.getpid())
        staged = codex_runner.stage_result(job_dir, {"status": "completed"})
        stdout = Path(self.tmp.name) / "status.stdout"
        argv = [sys.executable, "-B", str(RUNNER), "status", job_dir.name, "--wait", "1", "--follow"]
        with stdout.open("wb") as output, subprocess.Popen(argv, stdout=output, env=self.env) as observer:
            try:
                self.wait_for(lambda: stdout.read_bytes().endswith(b"\n"), timeout=8)
                self.assertEqual(json.loads(stdout.read_bytes().splitlines()[0])["status"], "running")
                published = time.monotonic()
                os.replace(staged, job_dir / "result.json")
                self.assertEqual(observer.wait(timeout=5), 0)
                elapsed = time.monotonic() - published
            finally:
                if observer.poll() is None:
                    observer.kill()
        self.assertEqual(json.loads(stdout.read_bytes().splitlines()[-1])["status"], "completed")
        # This single 500 ms wall-clock threshold is sensitive to host scheduling load.
        self.assertLess(elapsed, .5, f"published receipt observed after {elapsed:.3f}s")

    def test_cancel_kills_the_worker_and_the_tree(self):
        context = self.sample_context()
        envelope = json.dumps({"prompt": "do it", "context": context})
        job = self.invoke("--context-json", "--sandbox", "danger-full-access", "--scope", "keep",
                          command="start", mode="hang_with_child", prompt=envelope)
        child = self.state / "child.pid"
        for _ in range(40):
            if child.exists():
                break
            time.sleep(0.25)
        cancelled = self.control("cancel", job["job_id"])
        self.assertEqual(cancelled["status"], "cancelled")
        self.assertEqual(cancelled["context"], context)
        self.assertEqual(cancelled["thread_id"], "thread-1")
        self.assertEqual(cancelled["sandbox"], "danger-full-access")
        self.assertEqual(cancelled["scope"], ["keep"])
        self.assertIsInstance(cancelled["duration_s"], (int, float))
        self.assertNotIn("files_changed", cancelled)
        time.sleep(1)
        self.assertFalse(alive(int(child.read_text())))

    def test_cancel_preserves_a_result_published_during_killing(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        home = Path(self.tmp.name) / "home"
        job_dir = home / "jobs" / "raced"
        job_dir.mkdir(parents=True)
        (job_dir / "worker.pid").write_text("123")
        (job_dir / "codex.pid").write_text("456")
        (job_dir / "worker.start").write_text("worker-start")
        (job_dir / "codex.start").write_text("codex-start")
        if os.name == "nt":
            (job_dir / "args.json").write_text(json.dumps({"cwd": str(self.cwd), "windows_job_containment": True}))
        completed = {"status": "completed", "final_message": "done", "usage": {"input_tokens": 1}}
        for finishing_pid in (123, 456):
            with self.subTest(finishing_pid=finishing_pid):
                (job_dir / "result.json").unlink(missing_ok=True)
                killed = []

                def finish_during_kill(pid):
                    killed.append(pid)
                    if pid == finishing_pid:
                        codex_runner.write_result(job_dir, completed)

                def start(pid):
                    # Killing the worker can let init reap its already-exited Codex leader.
                    return "worker-start" if pid == 123 else (None if 123 in killed else "codex-start")

                def stop_windows(pid_file):
                    finish_during_kill(int(pid_file.read_text()))
                    return True

                with mock.patch.object(codex_runner, "HOME", home), \
                        mock.patch.object(codex_runner, "process_start", side_effect=start), \
                        mock.patch.object(sys, "argv", [str(RUNNER), "cancel", "raced"]), \
                        mock.patch.object(codex_runner, "kill_tree", side_effect=finish_during_kill) as kill, \
                        mock.patch.object(codex_runner, "stop_recorded_windows_process", side_effect=stop_windows), \
                        mock.patch.object(codex_runner, "emit") as emit:
                    codex_runner.main()
                    self.assertEqual(killed, [456, 123])
                    emit.assert_called_once()
                    published = emit.call_args.args[0]
                    self.assertEqual({k: published[k] for k in completed}, completed)
                    self.assertEqual(published["job_id"], "raced")
                    self.assertIn("review_status", published)
                    self.assertNotIn("review_summary", published)
                    saved = json.loads((job_dir / "result.json").read_text("utf-8"))
                    self.assertEqual({k: saved[k] for k in completed}, completed)

    @unittest.skipIf(os.name == "nt", "POSIX PID handling, Windows exercises real process handles separately")
    def test_status_and_cancel_check_process_start_within_the_same_boot(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        for reused in (123, 456):
            with self.subTest(reused=reused):
                jd = self.stored_job(f"reused-{reused}", None)
                (jd / "worker.pid").write_text("123")
                (jd / "codex.pid").write_text("456")
                (jd / "worker.start").write_text("original-123")
                (jd / "codex.start").write_text("original-456")
                (jd / "boot_id").write_text("same-boot")
                start = lambda pid: "reused" if pid == reused else f"original-{pid}"
                with mock.patch.object(codex_runner, "HOME", Path(self.tmp.name) / "home"), \
                        mock.patch.object(codex_runner, "boot_id", return_value="same-boot"), \
                        mock.patch.object(codex_runner, "process_start", side_effect=start), \
                        mock.patch.object(codex_runner, "kill_tree") as kill, \
                        mock.patch.object(sys, "argv", [str(RUNNER), "cancel", jd.name]), \
                        mock.patch.object(codex_runner, "emit") as emit:
                    status = codex_runner.job_status(jd.name)
                    self.assertEqual(status["status"], "failed" if reused == 123 else "running")
                    codex_runner.main()
                    self.assertEqual([call.args[0] for call in kill.call_args_list], [456 if reused == 123 else 123])
                    self.assertEqual(emit.call_args.args[0]["status"], "failed" if reused == 123 else "cancelled")

    def test_cancel_during_retry_wait_has_no_stale_codex_pid(self):
        job = self.invoke("--sandbox", "workspace-write", "--backoff", "30", command="start", mode="transient_then_ok")
        try:
            self.wait_for(lambda: self.control("status", job["job_id"]).get("phase") == "retry_wait")
            jd = Path(self.env["CODEX_RUNNER_HOME"]) / "jobs" / job["job_id"]
            self.assertFalse((jd / "codex.pid").exists())
            self.assertFalse((jd / "codex.start").exists())
            self.assertEqual(self.control("cancel", job["job_id"])["status"], "cancelled")
            self.wait_for(lambda: not alive(int((jd / "worker.pid").read_text())))
            self.assertEqual(len(self.calls()), 1)
        finally:
            self.control("cancel", job["job_id"])

    @unittest.skipUnless(os.name == "nt", "requires Windows nested Job Objects")
    def test_cancel_and_worker_exit_reap_orphan_in_nested_windows_jobs(self):
        import codex_runner

        for action in ("cancel", "worker_exit"):
            with self.subTest(action=action):
                child_file = self.state / "child.pid"
                child_file.unlink(missing_ok=True)
                job = self.invoke(command="start", mode="hang_with_orphan")
                jd = Path(self.env["CODEX_RUNNER_HOME"]) / "jobs" / job["job_id"]
                self.wait_for(child_file.exists)
                child = int(child_file.read_text())
                parent = int((self.state / "parent.pid").read_text())
                self.assertFalse(alive(parent))
                self.assertTrue(alive(child))
                inner = codex_runner.create_windows_job(None)
                winapi = codex_runner._winapi
                try:
                    handle = winapi.OpenProcess(0x101, False, child)  # SET_QUOTA | TERMINATE
                    try:
                        self.assertTrue(codex_runner.kernel.AssignProcessToJobObject(inner, handle))
                    finally:
                        winapi.CloseHandle(handle)
                    if action == "cancel":
                        self.assertEqual(self.control("cancel", job["job_id"])["status"], "cancelled")
                    else:
                        self.assertTrue(codex_runner.stop_recorded_windows_process(jd / "worker.pid"))
                    self.wait_for(lambda: not alive(child))
                finally:
                    winapi.CloseHandle(inner)
                    self.control("cancel", job["job_id"])

    @unittest.skipUnless(os.name == "nt", "requires Windows process handles")
    def test_cancel_windows_rejects_reused_pid_and_reports_access_denied(self):
        import codex_runner

        jd = self.stored_job("windows-identity", None)
        pid_file = jd / "worker.pid"
        winapi = codex_runner._winapi
        with subprocess.Popen([sys.executable, "-B", "-c", "import time; time.sleep(120)"]) as child:
            try:
                codex_runner.record_pid(pid_file, child.pid)
                original = pid_file.with_suffix(".start").read_text()
                pid_file.with_suffix(".start").write_text(str(int(original) - 1))
                self.assertFalse(codex_runner.stop_recorded_windows_process(pid_file))
                self.assertTrue(alive(child.pid))
                pid_file.with_suffix(".start").write_text(original)
                self.assertTrue(codex_runner.stop_recorded_windows_process(pid_file))
                self.assertFalse(alive(child.pid))
            finally:
                if child.poll() is None:
                    child.kill()
        with mock.patch.object(codex_runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])), \
                mock.patch.object(sys, "argv", [str(RUNNER), "cancel", jd.name]), \
                mock.patch.object(winapi, "OpenProcess", side_effect=PermissionError("access denied")), \
                mock.patch.object(codex_runner, "emit") as emit:
            codex_runner.main()
        self.assertEqual(emit.call_args.args[0]["error_kind"], "process_cleanup_failed")
        self.assertIn("access denied", emit.call_args.args[0]["error"])
        self.assertFalse((jd / "result.json").exists())

    @unittest.skipUnless(os.name == "nt", "requires Windows legacy process trees")
    def test_windows_legacy_cancel_reaps_known_tree_and_reports_unprovable_cleanup(self):
        import codex_runner

        jd = self.stored_job("legacy", None)
        marker = Path(self.tmp.name) / "legacy-child.pid"
        leaf = "import time; time.sleep(120)"
        launcher = "import subprocess, sys, time; from pathlib import Path; " \
                   "p = subprocess.Popen([sys.executable, '-B', '-c', sys.argv[2]]); " \
                   "Path(sys.argv[1]).write_text(str(p.pid)); time.sleep(120)"
        with subprocess.Popen([sys.executable, "-B", "-c", launcher, str(marker), leaf]) as worker:
            child = None
            try:
                self.wait_for(lambda: marker.exists() and marker.read_text().isdigit())
                child = int(marker.read_text())
                codex_runner.record_pid(jd / "worker.pid", worker.pid)
                self.assertTrue(alive(child))
                result = self.control("cancel", jd.name)
                self.assertEqual((result["status"], result.get("error_kind")), ("failed", "process_cleanup_failed"))
                self.assertFalse((jd / "result.json").exists())
                self.assertFalse(alive(worker.pid))
                self.assertFalse(alive(child))
            finally:
                if child is not None:
                    self.stop_process(child)
                if worker.poll() is None:
                    worker.kill()

    @unittest.skipUnless(os.name == "nt", "requires Windows legacy process trees")
    def test_legacy_cancel_continues_after_access_denied_for_one_child(self):
        import codex_runner

        jd = self.stored_job("legacy-denied", None)
        marker = Path(self.tmp.name) / "siblings.pid"
        leaf = "import time; time.sleep(120)"
        worker_code = (
            "import subprocess, sys, time; from pathlib import Path; "
            "children = [subprocess.Popen([sys.executable, '-B', '-c', sys.argv[2]]) for _ in range(2)]; "
            "Path(sys.argv[1]).write_text(' '.join(str(p.pid) for p in children)); time.sleep(120)"
        )
        with subprocess.Popen([sys.executable, "-B", "-c", worker_code, str(marker), leaf]) as worker:
            children = []
            try:
                self.wait_for(lambda: marker.exists() and len(marker.read_text().split()) == 2)
                children = list(map(int, marker.read_text().split()))
                denied, accessible = children
                codex_runner.record_pid(jd / "worker.pid", worker.pid)
                open_process, snapshot = codex_runner.open_windows_process, codex_runner.windows_processes

                def open_unless_denied(pid, access):
                    if pid == denied:
                        raise PermissionError("access denied to test child")
                    return open_process(pid, access)

                with mock.patch.object(codex_runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])), \
                        mock.patch.object(codex_runner, "windows_processes",
                                          side_effect=lambda: sorted(snapshot(), key=lambda row: row[0] != denied)), \
                        mock.patch.object(codex_runner, "open_windows_process", side_effect=open_unless_denied), \
                        mock.patch.object(sys, "argv", [str(RUNNER), "cancel", jd.name]), \
                        mock.patch.object(codex_runner, "emit") as emit:
                    codex_runner.main()
                result = emit.call_args.args[0]
                self.assertEqual((result["status"], result["error_kind"]), ("failed", "process_cleanup_failed"))
                self.assertIn("access denied to test child", result["error"])
                self.assertTrue(alive(denied))
                self.assertFalse(alive(accessible))
            finally:
                for pid in children:
                    self.stop_process(pid)
                if worker.poll() is None:
                    worker.kill()

    def test_cancel_during_retry_wait_kills_child_in_exited_launchers_group(self):
        job = self.invoke("--sandbox", "workspace-write", "--backoff", "60", command="start",
                          mode="transient_with_inherited_group_child")
        child_file = self.state / "child.pid"
        try:
            self.wait_for(lambda: self.control("status", job["job_id"]).get("phase") == "retry_wait")
            child = int(child_file.read_text())
            self.assertEqual(self.control("cancel", job["job_id"])["status"], "cancelled")
            jd = Path(self.env["CODEX_RUNNER_HOME"]) / "jobs" / job["job_id"]
            self.wait_for(lambda: not alive(int((jd / "worker.pid").read_text())))
            self.assertEqual(len(self.calls()), 1)
            self.assertFalse(alive(child), "cancelled retry left a child in the exited launcher's process group")
        finally:
            try:
                self.control("cancel", job["job_id"])
            finally:
                if child_file.exists():
                    child = int(child_file.read_text())
                    self.stop_process(child)
                    child_file.unlink()

    def test_successful_task_preserves_background_child_after_receipt(self):
        child_file = self.state / "child.pid"
        try:
            result = self.invoke("--sandbox", "workspace-write", mode="success_with_inherited_group_child")
            self.assertEqual(result["status"], "completed")
            self.assertEqual(result["final_message"], "done")
            self.assertFalse(result["forced_exit"])
            self.assertTrue(alive(int(child_file.read_text())))
        finally:
            if child_file.exists():
                child = int(child_file.read_text())
                self.stop_process(child)
                child_file.unlink()

    def exit_to_finalizing_ms(self, run_dir):
        events = (run_dir / "events.jsonl").read_text(encoding="utf-8").splitlines()
        finalizing = next(e["time"] for e in map(json.loads, events) if e.get("phase") == "finalizing")
        return 1000 * (finalizing - float((self.state / "exit-time").read_text()))

    @unittest.skipUnless(os.name == "nt", "Windows overlapped stdout")
    def test_windows_exit_minus_one_closes_stdout_and_finalizes_promptly(self):
        import codex_runner

        parser = codex_runner.Parser()
        codex_runner.add_task_arguments(parser)
        args = parser.parse_args(["--cwd", str(self.cwd), "--exit-grace", "5"])
        read_lines = codex_runner.windows_output_lines
        close_handle = codex_runner._winapi.CloseHandle
        for fail_close in (False, True):
            with self.subTest(fail_close=fail_close):
                run_dir = Path(self.tmp.name) / f"exit-minus-one-{fail_close}"
                run_dir.mkdir()
                readers = []

                def capture_reader(handle, proc):
                    readers.append((handle, current_thread()))
                    yield from read_lines(handle, proc)

                def close(handle):
                    close_handle(handle)
                    if fail_close and (handle, current_thread()) in readers:
                        raise OSError("injected reader close error")

                with mock.patch.dict(os.environ, {"FAKE_MODE": "exit_minus_one"}), \
                        mock.patch.object(codex_runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])), \
                        mock.patch.object(codex_runner, "windows_output_lines", side_effect=capture_reader), \
                        mock.patch.object(codex_runner._winapi, "CloseHandle", side_effect=close), \
                        mock.patch.object(codex_runner.threading, "excepthook") as thread_error:
                    result = codex_runner.execute(args, "test", run_dir)

                [(handle, reader)] = readers
                try:
                    codex_runner._winapi.PeekNamedPipe(handle, 0)
                except OSError as error:
                    winerror = error.winerror
                else:
                    close_handle(handle)  # Clean up if the code under test leaked the handle.
                    winerror = None
                self.assertEqual(result["status"], "completed")
                elapsed = self.exit_to_finalizing_ms(run_dir)
                self.assertLess(elapsed, 1500, f"exit to finalizing: {elapsed:.1f} ms")
                self.assertFalse(reader.is_alive())
                self.assertEqual(winerror, 6)  # ERROR_INVALID_HANDLE
                self.assertEqual(thread_error.call_count, int(fail_close))

    @unittest.skipUnless(os.name == "nt", "Windows process signal and inherited stdout")
    def test_windows_exit_reaches_finalizing_without_a_poll_or_pipe_eof(self):
        for mode in ("fast_exit", "success_with_open_stdout"):
            with self.subTest(mode=mode):
                samples = []
                for _ in range(5):
                    for call in self.state.glob("call-*.json"):
                        call.unlink()
                    child_file = self.state / "child.pid"
                    try:
                        result = self.invoke("--exit-grace", "2", mode=mode)
                        self.assertEqual(result["status"], "completed")
                        self.assertEqual(result["final_message"], "done")
                        samples.append(self.exit_to_finalizing_ms(Path(result["log_dir"])))
                        if mode == "success_with_open_stdout":
                            self.assertTrue(alive(int(child_file.read_text())))
                    finally:
                        if child_file.exists():
                            self.stop_process(int(child_file.read_text()))
                            child_file.unlink()
                self.assertLess(statistics.median(samples), 250, f"exit to finalizing (ms): {samples}")

    @unittest.skipUnless(os.name == "nt", "native Windows retained background and delayed Job release")
    def test_windows_background_inherited_stdout_survives_only_a_successful_receipt(self):
        schema = RUNNER.parent.parent / "report.schema.json"
        for extra, expected in (((), "completed"), (("--schema", str(schema)), "failed")):
            with self.subTest(expected=expected):
                child_file = self.state / "child.pid"
                for call in self.state.glob("call-*.json"):
                    call.unlink()
                try:
                    result = self.invoke("--exit-grace", "1", *extra, mode="success_with_open_stdout")
                    self.assertEqual(result["status"], expected)
                    if expected == "failed":
                        self.assertEqual(result["error_kind"], "schema_invalid")
                    self.assertEqual(alive(int(child_file.read_text())), expected == "completed")
                finally:
                    if child_file.exists():
                        self.stop_process(int(child_file.read_text()))
                        child_file.unlink()

    @unittest.skipUnless(os.name == "nt", "Windows overlapped stdout")
    def test_windows_pipe_preserves_multichunk_and_unterminated_events(self):
        result = self.invoke(mode="split_output")
        self.assertEqual(result["status"], "completed")
        events = [json.loads(line) for line in (Path(result["log_dir"]) / "events.jsonl").read_text("utf-8").splitlines()]
        messages = [e["item"]["text"] for e in events if e.get("type") == "item.completed"
                    and e["item"]["type"] == "agent_message"]
        self.assertEqual(messages, ["x" * 20000])
        self.assertEqual(sum(e["type"] == "turn.completed" for e in events), 1)

    @unittest.skipUnless(os.name == "nt", "requires Windows Job Objects")
    def test_windows_invalid_structured_report_reaps_background_child(self):
        result = self.invoke("--schema", str(RUNNER.parent.parent / "report.schema.json"),
                             mode="invalid_report_with_background")
        self.assertEqual(result["structured"], {})
        self.assertEqual(result["report_status"], "invalid")
        self.assertFalse(alive(int((self.state / "child.pid").read_text())))

    @unittest.skipUnless(os.name == "nt", "requires Windows Job Objects")
    def test_failed_windows_job_release_never_exposes_completed_receipt(self):
        import codex_runner

        jd = self.stored_job("release-failed", None)
        codex_runner.record_pid(jd / "worker.pid", os.getpid())
        statuses = []

        def fail_release(job, enabled):
            self.assertFalse(enabled)
            statuses.append(codex_runner.job_status(jd.name)["status"])
            raise OSError("cannot release Job flag")

        handle = codex_runner.create_windows_job(None)
        with mock.patch.object(codex_runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])), \
                mock.patch.object(codex_runner, "set_windows_job_kill_on_close", side_effect=fail_release):
            codex_runner.write_task_result(SimpleNamespace(windows_job=handle), jd, {"status": "completed"})
            verdict = codex_runner.job_status(jd.name)
        self.assertEqual(statuses, ["running"])
        self.assertEqual((verdict["status"], verdict["error_kind"]), ("failed", "process_cleanup_failed"))

    @unittest.skipUnless(os.name == "nt", "requires Windows executor identity")
    def test_windows_interrupted_staged_receipt_requires_manual_cleanup(self):
        import codex_runner

        jd = self.stored_job("staged-crash", None)
        (jd / "codex.job").write_text("Local\\dsh-codex-" + "1" * 32)
        with subprocess.Popen([sys.executable, "-B", "-c", "import time; time.sleep(120)"]) as proc:
            try:
                for name in ("worker.pid", "codex.pid"):
                    codex_runner.record_pid(jd / name, proc.pid)
            finally:
                proc.kill()
                proc.wait()
        with mock.patch.object(codex_runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])):
            codex_runner.runner_event(jd, 1, "finalizing")
            codex_runner.stage_result(jd, {"status": "completed"})
            for lost_after in (300, 0):
                verdict = codex_runner.job_status(jd.name, lost_after=lost_after)
                self.assertEqual((verdict["status"], verdict["error_kind"], verdict["retryable"]),
                                 ("failed", "process_cleanup_failed", False))
                self.assertIn("Background processes may still be running", verdict["error"])
        self.assertEqual(json.loads((jd / "result.json").read_text("utf-8"))["status"], "failed")

    def test_windows_cwd_is_mapped_only_inside_wsl(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        windows = r"F:\work\测试项目"
        expected = windows if os.name == "nt" else "/mnt/f/work/测试项目"
        self.assertEqual(codex_runner.local_path(windows), expected)
        self.assertEqual(codex_runner.local_path("/mnt/f/x"), "f:\\x" if os.name == "nt" else "/mnt/f/x")

    def test_running_status_reports_the_last_codex_activity(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        events = Path(self.tmp.name) / "events.jsonl"
        item = lambda t, kind, **kw: json.dumps({"type": t, "item": {"type": kind, **kw}})
        events.write_text("\n".join([
            item("item.completed", "agent_message", text="plan"),
            item("item.completed", "command_execution", command="/usr/bin/sh -c pytest -q", exit_code=0),
            item("item.completed", "reasoning", text="thinking"),
            "not json",
        ]), "utf-8")
        self.assertEqual(codex_runner.last_activity(events), "ran: pytest -q (exit 0)")
        with events.open("a", encoding="utf-8") as f:
            f.write("\n" + item("item.started", "file_change", changes=[{"path": "/mnt/d/x/a.ps1"}]))
        self.assertEqual(codex_runner.last_activity(events), "editing: a.ps1")

    def test_runner_phase_cache_avoids_event_scans_and_legacy_logs_still_work(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        events = self.cwd / "events.jsonl"
        codex_runner.runner_event(self.cwd, 2, "retry_wait", "transient", 1234)
        with events.open("ab") as f:
            f.write(b'{"type":"item.updated"}\n' * 10000)
        expected = {"phase": "retry_wait", "attempt": 2, "last_error_kind": "transient", "retry_at": 1234}
        with mock.patch("builtins.open", side_effect=AssertionError("scanned the full events log")):
            self.assertEqual(codex_runner.runner_activity(events), expected)
        (self.cwd / "phase.json").unlink()
        self.assertEqual(codex_runner.runner_activity(events), expected)
        (self.cwd / "phase.json").write_text("interrupted cache write")
        self.assertEqual(codex_runner.runner_activity(events), expected)

    def test_model_effort_and_fast_mode_reach_codex(self):
        sys.path.insert(0, str(RUNNER.parent))
        import argparse
        import codex_runner

        args = argparse.Namespace(use_user_config=False, model="some-model", effort="max", service_tier="fast",
                                  sandbox="workspace-write", schema=None)
        cmd, _ = codex_runner.build_command(args, Path(self.tmp.name), None)
        self.assertIn("some-model", cmd)
        self.assertIn('model_reasoning_effort="max"', cmd)
        self.assertIn('service_tier="fast"', cmd)
        del args.service_tier
        cmd, _ = codex_runner.build_command(args, Path(self.tmp.name), None)
        self.assertFalse(any("service_tier" in part for part in cmd))

    def test_omitted_effort_leaves_codex_config_in_control(self):
        for command in ("run", "start"):
            with self.subTest(command=command):
                result = self.invoke(command=command)
                if command == "start":
                    result = self.control("status", result["job_id"], "--wait", "30")
                self.assertEqual(result["status"], "completed")
                self.assertFalse(any("model_reasoning_effort" in part for part in self.calls()[-1]["argv"]))

    def test_user_mcp_servers_are_disabled_one_by_one(self):
        sys.path.insert(0, str(RUNNER.parent))
        import argparse
        import codex_runner

        home = Path(self.tmp.name) / "codex-home"
        home.mkdir()
        (home / "config.toml").write_text('[mcp_servers.alpha]\ncommand = "a"\n\n[mcp_servers."a b"]\ncommand = "b"\n\n[mcp_servers."my.server"]\ncommand = "c"\n')
        args = argparse.Namespace(use_user_config=False, model=None, effort="medium", sandbox="read-only", schema=None)
        with mock.patch.dict(os.environ, {"CODEX_HOME": str(home)}):
            cmd, _ = codex_runner.build_command(args, Path(self.tmp.name), None)
            mcp = [part for part in cmd if "mcp_servers" in part]
            self.assertEqual(mcp, ["mcp_servers.alpha.enabled=false", "mcp_servers.a b.enabled=false"])
            self.assertEqual(cmd[cmd.index(mcp[0]) - 1], "-c")
            self.assertIn("hooks", cmd)
            self.assertIn("skills.include_instructions=false", cmd)
            self.assertEqual(cmd[cmd.index("plugins") - 1], "--disable")
            args.use_user_config = True
            cmd, _ = codex_runner.build_command(args, Path(self.tmp.name), None)
            self.assertFalse(any("mcp_servers" in part for part in cmd))
            self.assertNotIn("skills.include_instructions=false", cmd)
            self.assertNotIn("plugins", cmd)
            args.use_user_config = False
            (home / "config.toml").write_text("not = [valid toml")
            cmd, _ = codex_runner.build_command(args, Path(self.tmp.name), None)
            self.assertFalse(any("mcp_servers" in part for part in cmd))

    def test_bundled_user_agents_md_is_visible_to_fresh_and_resumed_invocations(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        real = Path(self.tmp.name) / "codex-home"
        real.mkdir()
        (real / "AGENTS.md").write_text("long user instructions", encoding="utf-8")
        short = Path(self.tmp.name) / "executor-agents.md"
        shutil.copyfile(RUNNER.parent.parent / "executor-agents.md", short)
        args = SimpleNamespace(use_user_config=False, model=None, effort=None, sandbox="read-only", schema=None)
        runner_home = Path(self.tmp.name) / "runner"
        with mock.patch.object(codex_runner, "HOME", runner_home), \
                mock.patch.dict(os.environ, {"CODEX_HOME": str(real), "CODEX_RUNNER_AGENTS_MD": str(short)}):
            effective_home = runner_home / "codex-home" if os.name != "nt" else real.with_name("executor-codex")
            if os.name == "nt":
                os.environ["CODEX_HOME"] = str(effective_home)
            for thread in (None, "thread-1"):
                cmd, env = codex_runner.build_command(args, real, thread)
                self.assertEqual("resume" in cmd, thread is not None)
                # resolve(): CI temp dirs come as 8.3 short names (RUNNER~1) while the runner reports long ones.
                self.assertEqual(Path(env["CODEX_HOME"]).resolve(), effective_home.resolve())
                self.assertEqual((effective_home / "AGENTS.md").read_bytes(), short.read_bytes())
                if os.name == "nt":
                    self.assertFalse((effective_home / "AGENTS.md").is_symlink())
            os.environ.update(CODEX_HOME=str(real))
            os.environ.pop("CODEX_RUNNER_AGENTS_MD")
            _, env = codex_runner.build_command(args, real, None)
            self.assertEqual(Path(env["CODEX_HOME"]).resolve(), real.resolve())
            self.assertEqual((real / "AGENTS.md").read_text(encoding="utf-8"), "long user instructions")

    @unittest.skipIf(os.name == "nt", "symlinks need Developer Mode on Windows")
    def test_user_agents_md_can_be_left_out_or_replaced(self):
        sys.path.insert(0, str(RUNNER.parent))
        import argparse
        import codex_runner

        real = Path(self.tmp.name) / "codex-home"
        (real / "sessions").mkdir(parents=True)
        (real / "config.toml").write_text("")
        (real / "AGENTS.md").write_text("long user instructions")
        short = Path(self.tmp.name) / "short.md"
        short.write_text("short")
        args = argparse.Namespace(use_user_config=False, model=None, effort=None, sandbox="read-only", schema=None)
        with mock.patch.object(codex_runner, "HOME", Path(self.tmp.name) / "runner"), \
                mock.patch.dict(os.environ, {"CODEX_HOME": str(real)}):
            _, env = codex_runner.build_command(args, Path(self.tmp.name), None)
            self.assertEqual(env["CODEX_HOME"], str(real))
            for choice, expected in (("none", None), (str(short), "short"), ("none", None)):
                with self.subTest(choice=choice), mock.patch.dict(os.environ, {"CODEX_RUNNER_AGENTS_MD": choice}):
                    _, env = codex_runner.build_command(args, Path(self.tmp.name), "thread-1")
                    home = Path(env["CODEX_HOME"])
                    self.assertNotEqual(home, real)
                    self.assertEqual((home / "sessions").resolve(), (real / "sessions").resolve())
                    self.assertTrue((home / "config.toml").is_symlink())
                    agents = home / "AGENTS.md"
                    self.assertEqual(agents.read_text() if agents.exists() else None, expected)
            args.use_user_config = True
            with mock.patch.dict(os.environ, {"CODEX_RUNNER_AGENTS_MD": "none"}):
                _, env = codex_runner.build_command(args, Path(self.tmp.name), None)
                self.assertEqual(env["CODEX_HOME"], str(real))

    def test_writer_changes_come_from_a_snapshot_diff_or_codex_events(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        root = Path(self.tmp.name) / "ws"
        (root / "keep").mkdir(parents=True)
        (root / "keep" / "a.txt").write_text("a")
        (root / "old.txt").write_text("old")
        (root / ".git").mkdir()
        before = codex_runner.snapshot(str(root))
        (root / "keep" / "a.txt").write_text("changed by a shell command")
        (root / "new.txt").write_text("n")
        (root / "old.txt").unlink()
        (root / ".git" / "index").write_text("ignored")
        report = codex_runner.files_changed(str(root), before, [])
        self.assertEqual(report["files_changed_source"], "snapshot")
        self.assertEqual(report["files_changed"], [{"path": "keep/a.txt", "change": "modified"},
                                                   {"path": "new.txt", "change": "added"},
                                                   {"path": "old.txt", "change": "deleted"}])
        # A tree too large to walk in time falls back to what Codex itself reported.
        events = [(str(root / "keep" / "a.txt"), "update"), (str(root / "keep" / "a.txt"), "update")]
        report = codex_runner.files_changed(str(root), None, events)
        self.assertEqual(report["files_changed_source"], "codex_events")
        self.assertEqual(report["files_changed"], [{"path": "keep/a.txt", "change": "update"}])
        self.assertIsNone(codex_runner.snapshot(str(root), budget=-1))

    def test_parallel_receipts_keep_own_writes_and_unknown_changes_for_review(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner as runner

        (self.cwd / "mine").mkdir()
        (self.cwd / "peer").mkdir()
        report = self.sample_report(files_changed=[r"peer\self.txt"])
        args = SimpleNamespace(cwd=str(self.cwd), sandbox="danger-full-access", scope=["mine"], timeout=60,
                               resume=None, schema="report.json", no_diff=True)

        def complete(*args):
            for name in ("snapshot", "event", "report", "self", "patch", "unknown"):
                (self.cwd / "peer" / f"{name}.txt").write_text(name)
            peer = self.stored_job("PEER", {
                "status": "completed", "write_paths": [str(self.cwd / "peer" / "event.txt")],
                "structured": self.sample_report(files_changed=["peer/report.txt"]),
                "files_changed_source": "snapshot",
                "files_changed": [{"path": f"peer/{name}.txt", "change": "added"}
                                  for name in ("snapshot", "self", "patch", "unknown")]}, scope=["peer"])
            (peer / "write_locks").write_text("1")
            (peer / "events.jsonl").write_text(json.dumps({"type": "item.completed", "runner_observed_ns": time.time_ns(), "item": {
                "type": "file_change", "changes": [{"path": f"peer/{name}.txt", "kind": "add"}
                                                   for name in ("snapshot", "self", "patch")]}}) + "\n")
            return {**runner.attempt_state(None), "completed": True, "last_text": json.dumps(report),
                    "file_changes": [("peer/patch.txt", "add")]}

        with mock.patch.object(runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])), \
                mock.patch.object(runner, "router_reachable", return_value=True), \
                mock.patch.object(runner, "run_attempt", side_effect=complete):
            result = runner.execute(args, "fixture", Path(self.tmp.name) / "run")
        self.assertEqual(result["structured"], report)
        self.assertEqual([(item["path"], item["job_id"]) for item in result["files_changed_elsewhere"]],
                         [("peer/event.txt", "PEER"), ("peer/report.txt", "PEER"), ("peer/snapshot.txt", "PEER")])
        self.assertTrue(all(item.get("confirmed") is True for item in result["files_changed_elsewhere"]))
        self.assertEqual((result["files_changed_total"], result["files_changed_elsewhere_total"]), (3, 3))
        self.assertEqual(result.get("out_of_scope"), ["peer/patch.txt", "peer/self.txt", "peer/unknown.txt"])
        self.assertEqual(runner.out_of_scope_paths(result), ["peer/patch.txt", "peer/self.txt", "peer/unknown.txt"])
        self.assertEqual(runner.review_summary(result)["review_status"], "needs_attention")

    def test_scope_review_preserves_explicit_writes_and_changes_beyond_display_limit(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner as runner

        args = SimpleNamespace(cwd=str(self.cwd), sandbox="danger-full-access", scope=["mine"], timeout=60,
                               resume=None, schema="report.json", no_diff=True)
        report = self.sample_report(files_changed=["mine/a", "peer/declared"])
        after = {f"mine/{index}": (1, 1, 0) for index in range(300)}
        after["peer/unknown"] = (1, 1, 0)
        with mock.patch.object(runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])), \
                mock.patch.object(runner, "snapshot", side_effect=[{}, after]), \
                mock.patch.object(runner, "router_reachable", return_value=True), \
                mock.patch.object(runner, "run_attempt", return_value={**runner.attempt_state(None), "completed": True,
                                  "last_text": json.dumps(report), "file_changes": [("peer/restored", "update")]}):
            result = runner.execute(args, "fixture", Path(self.tmp.name) / "run")
        self.assertEqual(len(result["files_changed"]), 300)
        self.assertCountEqual(runner.out_of_scope_paths(result), ["peer/declared", "peer/restored", "peer/unknown"])
        self.assertEqual(runner.review_summary(result)["review_status"], "needs_attention")

    def test_live_writer_needs_file_evidence_and_a_unique_owner(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner as runner

        own = [str(self.cwd / "mine")]
        (self.cwd / "peer").mkdir()
        before = runner.snapshot(str(self.cwd))
        for name in ("shared", "known", "unknown", "failed"):
            (self.cwd / "peer" / name).write_text(name)
        for job_id, names in (("FIRST", ["shared", "known"]), ("SECOND", ["shared"])):
            job = self.stored_job(job_id, None, scope=["peer"])
            (job / "write_locks").write_text("1")
            event = {"type": "item.completed", "runner_observed_ns": time.time_ns(), "item": {"type": "file_change", "changes": [
                {"path": "peer/" + name, "kind": "add"} for name in names]}}
            failed = {"type": "item.completed", "item": {"type": "file_change", "status": "failed",
                      "changes": [{"path": "peer/failed", "kind": "add"}]}}
            records = [event, failed] if job_id == "FIRST" else [event]
            (job / "events.jsonl").write_text("".join(json.dumps(record) + "\n" for record in records))
        with mock.patch.object(runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])):
            roots = runner.concurrent_writer_roots(runner.HOME / "jobs" / "THIS", own, 1)
        result = runner.files_changed(str(self.cwd), before, [], own_roots=own, foreign_roots=roots)
        self.assertEqual(result["files_changed_elsewhere"], [
            {"path": "peer/known", "change": "added", "job_id": "FIRST", "confirmed": True}])
        self.assertEqual([item["path"] for item in result["files_changed"]], ["peer/failed", "peer/shared", "peer/unknown"])

    def test_live_writer_old_patch_cannot_claim_later_shell_overwrite(self):
        import codex_runner as runner

        (self.cwd / "mine").mkdir()
        (self.cwd / "peer").mkdir()
        target = self.cwd / "peer" / "file.txt"
        target.write_text("peer")
        peer = self.stored_job("PEER", None, scope=["peer"])
        (peer / "write_locks").write_text("1")
        log = peer / "events.jsonl"
        log.write_text(json.dumps({"type": "item.completed", "runner_observed_ns": time.time_ns(), "item": {"type": "file_change",
            "changes": [{"path": "peer/file.txt", "kind": "add"}]}}) + "\n")
        args = SimpleNamespace(cwd=str(self.cwd), sandbox="danger-full-access", scope=["mine"], timeout=60,
                               resume=None, schema="report.json", no_diff=True)

        def overwrite(*params):
            subprocess.run([sys.executable, "-B", "-c", "from pathlib import Path; Path('peer/file.txt').write_text('second')"],
                           cwd=self.cwd, check=True)
            with log.open("a") as stream:
                stream.write(json.dumps({"type": "item.completed", "item": {"type": "command_execution"}}) + "\n")
            return {**runner.attempt_state(None), "completed": True, "commands": 1,
                    "last_text": json.dumps(self.sample_report())}

        with mock.patch.object(runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])), \
                mock.patch.object(runner, "router_reachable", return_value=True), \
                mock.patch.object(runner, "run_attempt", side_effect=overwrite):
            result = runner.execute(args, "fixture", Path(self.tmp.name) / "run")
        self.assertEqual(result["out_of_scope"], ["peer/file.txt"])
        self.assertEqual(result["files_changed"], [{"path": "peer/file.txt", "change": "modified"}])
        self.assertNotIn("files_changed_elsewhere", result)

    def test_parallel_writer_files_belong_to_the_writer_whose_scope_holds_them(self):
        # 11-30 session-52cc0639: two writers with disjoint scopes under one cwd each listed the other's files out of scope.
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        root = Path(self.tmp.name) / "ws"
        (root / "social").mkdir(parents=True)
        (root / "engine").mkdir()
        before = codex_runner.snapshot(str(root))
        (root / "social" / "posts.json").write_text("[]")
        (root / "engine" / "engine.json").write_text("{}")
        (root / "stray.txt").write_text("x")
        own = [str(root / "social")]
        engine = codex_runner.normalized_path(os.path.realpath(root / "engine"))
        unconfirmed = codex_runner.files_changed(str(root), before, [], own_roots=own, foreign_roots=[(engine, "J-ENGINE")])
        self.assertNotIn("files_changed_elsewhere", unconfirmed)
        self.assertEqual(unconfirmed["files_changed_total"], 3)
        observed = time.time_ns()
        claim = {os.path.join(engine, "engine.json"): (1.0, None, "add", observed)}
        foreign = [(engine, "J-ENGINE", claim)]
        report = codex_runner.files_changed(str(root), before, [], own_roots=own, foreign_roots=foreign)
        # A file outside every scope still counts as this writer's out-of-scope change.
        self.assertEqual(report["files_changed"], [{"path": "social/posts.json", "change": "added"},
                                                   {"path": "stray.txt", "change": "added"}])
        self.assertEqual(report["files_changed_elsewhere"], [
            {"path": "engine/engine.json", "change": "added", "job_id": "J-ENGINE", "confirmed": True}])
        # Codex's own patch-tool events are this job's even inside the other scope.
        report = codex_runner.files_changed(str(root), before, [(str(root / "engine" / "engine.json"), "update")],
                                            own_roots=own, foreign_roots=foreign)
        self.assertIn({"path": "engine/engine.json", "change": "added"}, report["files_changed"])
        self.assertNotIn("files_changed_elsewhere", report)

        dead = subprocess.Popen([sys.executable, "-c", "pass"])
        dead.wait()
        with mock.patch.object(codex_runner, "HOME", Path(self.tmp.name) / "home"):
            jobs = codex_runner.HOME / "jobs"
            context = {"owner": "S1", "task": "t", "acceptance": ["a"], "write": True}
            # (name, sandbox, scope, holds its locks, worker pid, finished): start_job writes prompt.txt at submit
            # time for every job, so a queued writer has one too.
            for name, sandbox, scope, locked, pid, finished in (
                    ("20261130-055041-51e0c2", "danger-full-access", [str(root / "engine")], True, os.getpid(), False),
                    ("20261130-055052-17677b", "danger-full-access", [str(root / "social")], True, os.getpid(), False),
                    ("20261130-055100-aaaaaa", "danger-full-access", [str(root / "queued")], False, os.getpid(), False),
                    ("20261130-055101-bbbbbb", "workspace-write", None, True, os.getpid(), False),
                    ("20261130-055102-cccccc", "danger-full-access", None, True, os.getpid(), False),
                    ("20261130-055103-dddddd", "danger-full-access", [str(root / "done")], True, os.getpid(), True),
                    ("20261130-055104-eeeeee", "danger-full-access", [str(root / "killed")], True, dead.pid, False)):
                (jobs / name).mkdir(parents=True)
                (jobs / name / "prompt.txt").write_text("p")
                (jobs / name / "args.json").write_text(json.dumps({"cwd": str(root), "sandbox": sandbox, "context": context,
                                                                   **({"scope": scope} if scope else {})}))
                codex_runner.record_pid(jobs / name / "worker.pid", pid)
                if locked:
                    (jobs / name / "write_locks").write_text("1")
                if finished:
                    (jobs / name / "result.json").write_text("{}")
            (jobs / "20261130-055041-51e0c2" / "events.jsonl").write_text(json.dumps({
                "type": "item.completed", "runner_observed_ns": observed, "item": {"type": "file_change", "changes": [
                    {"path": "engine/engine.json", "kind": "add"}]}}) + "\n")
            # Only the running engine/ writer counts here: not the queued one, the whole-cwd writers that lock this
            # job out, the one killed without a result, or a finished one when no baseline time is given.
            found = codex_runner.concurrent_writer_roots(jobs / "20261130-055052-17677b", own)
            self.assertEqual(found, [(engine, "20261130-055041-51e0c2", claim)])
            # 审查反例：本单（scope social/）在 cwd 根写了 stray.txt，排队的整目录写单不能把它领走。
            report = codex_runner.files_changed(str(root), before, [], own_roots=own, foreign_roots=found)
            self.assertIn({"path": "stray.txt", "change": "added"}, report["files_changed"])
            self.assertEqual([c["path"] for c in report["files_changed_elsewhere"]], ["engine/engine.json"])
            # 审查建议：engine/ 写单拿到锁后还在等 Gemini 名额、基线比这次写入晚拍，它的快照里没有 engine.json，
            # 不能归给它，否则谁都不报；仍算本单的范围外改动。
            (jobs / "20261130-055041-51e0c2" / "write_locks").write_text(str(time.time() + 100))
            found = codex_runner.concurrent_writer_roots(jobs / "20261130-055052-17677b", own)
            report = codex_runner.files_changed(str(root), before, [], own_roots=own, foreign_roots=found)
            self.assertIn({"path": "engine/engine.json", "change": "added"}, report["files_changed"])
            self.assertNotIn("files_changed_elsewhere", report)
            # PR #144 审查：删除没有时间可比，运行中的写单不认领；本单删掉对方范围里的文件，仍算本单的范围外改动。
            (jobs / "20261130-055041-51e0c2" / "write_locks").write_text("1")
            (root / "engine" / "keep.json").write_text("{}")
            before = codex_runner.snapshot(str(root))
            (root / "engine" / "keep.json").unlink()
            found = codex_runner.concurrent_writer_roots(jobs / "20261130-055052-17677b", own)
            report = codex_runner.files_changed(str(root), before, [], own_roots=own, foreign_roots=found)
            self.assertEqual(report["files_changed"], [{"path": "engine/keep.json", "change": "deleted"}])

    def test_a_parallel_writer_that_finished_first_keeps_only_the_files_it_reported(self):
        # PR #141 review 2: B (engine/) ended before A (social/); A's whole-cwd snapshot listed B's report.json as A's
        # out-of-scope change. A finished writer claims what its result.json listed, unless the file changed after it ended.
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        root = Path(self.tmp.name) / "ws"
        (root / "social").mkdir(parents=True)
        (root / "engine").mkdir()
        (root / "engine" / "old.json").write_text("{}")
        (root / "engine" / "gone.json").write_text("{}")
        (root / "engine" / "taken.json").write_text("{}")
        before = codex_runner.snapshot(str(root))
        since = time.time() - 50
        (root / "social" / "posts.json").write_text("[]")
        (root / "engine" / "report.json").write_text("[1]")
        (root / "engine" / "gone.json").unlink()
        with mock.patch.object(codex_runner, "HOME", Path(self.tmp.name) / "home"):
            jobs = codex_runner.HOME / "jobs"
            context = {"owner": "S1", "task": "t", "acceptance": ["a"], "write": True}
            listed = [{"path": "engine/report.json", "change": "added"}, {"path": "engine/old.json", "change": "modified"},
                      {"path": "engine/gone.json", "change": "deleted"}, {"path": "engine/taken.json", "change": "modified"}]
            for name, finished_at in (("20261130-055041-bbbbbb", None), ("20261130-040000-cccccc", time.time() - 100)):
                job = jobs / name
                job.mkdir(parents=True)
                (job / "args.json").write_text(json.dumps({"cwd": str(root), "sandbox": "danger-full-access", "context": context,
                                                           "scope": [str(root / "engine")]}))
                (job / "write_locks").write_text("1")
                (job / "result.json").write_text(json.dumps({"files_changed": listed}))
                if finished_at:
                    os.utime(job / "result.json", (finished_at, finished_at))
            # After B ended: old.json (which B reported) is rewritten and late.json (which B never reported) appears; both
            # are this job's. B keeps report.json and its delete. The writer that ended before this job began claims nothing.
            time.sleep(0.1)
            (root / "engine" / "old.json").write_text("[2]")
            (root / "engine" / "late.json").write_text("[1]")
            # PR #144 审查：B 报的是 modified，B 结束后这个文件被删掉了；删除不是 B 报过的，算本单的范围外改动。
            (root / "engine" / "taken.json").unlink()
            own = [str(root / "social")]
            found = codex_runner.concurrent_writer_roots(jobs / "20261130-055052-aaaaaa", own, since)
            self.assertEqual([job for _, job, _ in found], ["20261130-055041-bbbbbb"])
            report = codex_runner.files_changed(str(root), before, [], own_roots=own, foreign_roots=found)
            self.assertEqual([f["path"] for f in report["files_changed_elsewhere"]], ["engine/gone.json", "engine/report.json"])
            self.assertEqual([f["path"] for f in report["files_changed"]],
                             ["engine/late.json", "engine/old.json", "engine/taken.json", "social/posts.json"])

    @unittest.skipIf(os.name == "nt", "Windows chmod does not expose Unix executable bits")
    def test_snapshot_reports_permission_only_changes(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        script = self.cwd / "tool.sh"
        script.write_text("#!/bin/sh\nexit 0\n")
        script.chmod(0o644)
        before = codex_runner.snapshot(str(self.cwd))
        script.chmod(0o755)
        self.assertEqual(before["tool.sh"][:2], codex_runner.snapshot(str(self.cwd))["tool.sh"][:2])
        report = codex_runner.files_changed(str(self.cwd), before, [(str(script), "update")])
        self.assertEqual(report["files_changed"], [{"path": "tool.sh", "change": "modified"}])

    def test_snapshot_budget_covers_flat_directories_and_scoped_files(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        first = self.cwd / "a.txt"
        first.write_text("a")
        (self.cwd / "b.txt").write_text("b")
        real_stat = os.stat
        for scope in (None, [str(first)]):
            with self.subTest(scope=scope):
                clock = [0]
                scanned = []

                def slow_stat(path, *args, **kwargs):
                    if kwargs.get("follow_symlinks") is False:
                        scanned.append(path)
                        clock[0] += 2
                    return real_stat(path, *args, **kwargs)

                with mock.patch.object(codex_runner.time, "monotonic", side_effect=lambda: clock[0]), \
                        mock.patch.object(codex_runner.os, "stat", side_effect=slow_stat):
                    self.assertIsNone(codex_runner.snapshot(str(self.cwd), budget=1, scope=scope))
                self.assertEqual(len(scanned), 1)

    def test_snapshot_budget_ignores_wall_clock_jumps(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        (self.cwd / "a.txt").write_text("a")
        with mock.patch.object(codex_runner.time, "time", side_effect=range(0, 360000, 3600)):
            self.assertIn("a.txt", codex_runner.snapshot(str(self.cwd)))

    def test_snapshot_stat_errors_fall_back_to_events_instead_of_reporting_deletion(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        path = self.cwd / "a.txt"
        path.write_text("still exists")
        before = codex_runner.snapshot(str(self.cwd))
        # files_changed 先 realpath 根目录；Windows CI 的临时目录是 8.3 短路径，须按展开后的路径匹配。
        target = os.path.normcase(os.path.realpath(path))
        real_stat = os.stat
        for failure in (PermissionError(errno.EACCES, "denied"), OSError(errno.EIO, "I/O failure")):
            with self.subTest(error=type(failure).__name__):
                def fail_stat(p, *args, **kwargs):
                    if os.path.normcase(os.fspath(p)) == target:
                        raise failure
                    return real_stat(p, *args, **kwargs)
                with mock.patch.object(codex_runner.os, "stat", side_effect=fail_stat):
                    report = codex_runner.files_changed(str(self.cwd), before, [(str(path), "update")])
                self.assertEqual(report["files_changed_source"], "codex_events")
                self.assertEqual(report["files_changed"], [{"path": "a.txt", "change": "update"}])

    def test_snapshot_walk_errors_fall_back_to_events_instead_of_reporting_deletion(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        folder = self.cwd / "blocked"
        folder.mkdir()
        path = folder / "a.txt"
        path.write_text("still exists")
        before = codex_runner.snapshot(str(self.cwd))
        target = os.path.normcase(os.path.realpath(folder))
        real_scandir = os.scandir
        def fail_scandir(p):
            if os.path.normcase(os.fspath(p)) == target:
                raise PermissionError(errno.EACCES, "denied")
            return real_scandir(p)
        with mock.patch.object(codex_runner.os, "scandir", side_effect=fail_scandir):
            report = codex_runner.files_changed(str(self.cwd), before, [(str(path), "update")])
        self.assertEqual(report["files_changed_source"], "codex_events")
        self.assertEqual(report["files_changed"], [{"path": "blocked/a.txt", "change": "update"}])

    def big_tree(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        root = Path(self.tmp.name) / "ws"
        (root / "keep").mkdir(parents=True)
        (root / "keep" / "a.txt").write_text("a")
        (root / "single.txt").write_text("s")
        (root / "other.txt").write_text("o")
        home = mock.patch.object(codex_runner, "HOME", Path(self.tmp.name) / "home")
        home.start()
        self.addCleanup(home.stop)
        return codex_runner, root

    def test_tree_too_big_to_snapshot_is_remembered_and_skipped(self):
        codex_runner, root = self.big_tree()
        with mock.patch.object(codex_runner, "snapshot", return_value=None):
            self.assertEqual(codex_runner.snapshot_before(str(root), None), (None, None))
        with mock.patch.object(codex_runner.os, "walk", side_effect=AssertionError("walked a remembered tree")):
            self.assertEqual(codex_runner.snapshot_before(str(root), None), (None, None))

    def test_scope_entry_that_runs_out_of_budget_is_remembered_and_skipped(self):
        codex_runner, root = self.big_tree()
        codex_runner.remember_too_big(str(root))
        real_snapshot, real_walk = codex_runner.snapshot, codex_runner.os.walk

        def slow_walk(top, *args, **kwargs):
            for entry in real_walk(top, *args, **kwargs):
                time.sleep(0.2)
                yield entry

        with mock.patch.object(codex_runner, "snapshot", side_effect=lambda *a, **k: real_snapshot(*a, **{**k, "budget": 0.1})),                 mock.patch.object(codex_runner.os, "walk", side_effect=slow_walk):
            self.assertIsNone(codex_runner.snapshot_before(str(root), ["keep", "single.txt"])[0])
        self.assertIn(codex_runner.SCOPE_TOO_BIG + codex_runner.tree_key(str(root / "keep")), codex_runner.too_big_trees())
        # The slow directory is skipped from now on; the other scope entries are still snapshotted.
        with mock.patch.object(codex_runner.os, "walk", side_effect=AssertionError("walked a remembered scope entry")):
            before, scope = codex_runner.snapshot_before(str(root), ["keep", "single.txt"])
        self.assertEqual(scope, [os.path.realpath(root / "single.txt")])
        self.assertEqual(list(before), ["single.txt"])
        # Only that scope entry is skipped, and forget-too-big on the task directory clears it too.
        self.assertEqual(codex_runner.snapshot_before(str(root), ["other.txt"])[1], [os.path.realpath(root / "other.txt")])
        self.assertEqual(self.control("forget-too-big", "--cwd", str(root)), {"status": "completed", "removed": True})
        self.assertEqual(codex_runner.too_big_trees(), {})

    def test_slow_scope_entry_within_budget_is_used_now_and_skipped_later(self):
        codex_runner, root = self.big_tree()
        codex_runner.remember_too_big(str(root))
        real_walk = codex_runner.os.walk

        def slow_walk(top, *args, **kwargs):
            for entry in real_walk(top, *args, **kwargs):
                time.sleep(0.2)
                yield entry

        with mock.patch.object(codex_runner, "SCOPE_SLOW_S", 0.1), mock.patch.object(codex_runner.os, "walk", side_effect=slow_walk):
            before, scope = codex_runner.snapshot_before(str(root), ["keep", "single.txt"])
        self.assertEqual(sorted(before), ["keep/a.txt", "single.txt"])
        self.assertIn(codex_runner.SCOPE_TOO_BIG + codex_runner.tree_key(str(root / "keep")), codex_runner.too_big_trees())
        before, scope = codex_runner.snapshot_before(str(root), ["keep", "single.txt"])
        self.assertEqual(list(before), ["single.txt"])

    def test_scoped_walk_over_the_slow_limit_in_total_remembers_its_slowest_entry(self):
        codex_runner, root = self.big_tree()
        codex_runner.remember_too_big(str(root))
        (root / "more").mkdir()
        (root / "more" / "b.txt").write_text("b")
        real_walk = codex_runner.os.walk

        def walk(top, *args, **kwargs):
            for entry in real_walk(top, *args, **kwargs):
                time.sleep(0.15 if str(top).endswith("keep") else 0.05)
                yield entry

        # Neither entry alone exceeds the limit, the two together do: the slower one is skipped from now on.
        with mock.patch.object(codex_runner, "SCOPE_SLOW_S", 0.18), mock.patch.object(codex_runner.os, "walk", side_effect=walk):
            before, _ = codex_runner.snapshot_before(str(root), ["keep", "more"])
        self.assertEqual(sorted(before), ["keep/a.txt", "more/b.txt"])
        known = codex_runner.too_big_trees()
        self.assertIn(codex_runner.SCOPE_TOO_BIG + codex_runner.tree_key(str(root / "keep")), known)
        self.assertNotIn(codex_runner.SCOPE_TOO_BIG + codex_runner.tree_key(str(root / "more")), known)

    def test_forget_too_big_removes_only_the_normalized_key_and_is_idempotent(self):
        codex_runner, root = self.big_tree()
        codex_runner.remember_too_big(str(root))
        codex_runner.remember_too_big(str(self.cwd))
        cache = codex_runner.HOME / codex_runner.TOO_BIG_FILE
        data = json.loads(cache.read_text())
        # The CLI also removes entries that have already expired.
        data[codex_runner.tree_key(str(root))] = time.time() - 8 * 86400
        cache.write_text(json.dumps(data))
        result = self.control("forget-too-big", "--cwd", str(root / "keep" / ".."))
        self.assertEqual(result, {"status": "completed", "removed": True})
        remaining = {codex_runner.tree_key(str(self.cwd)): data[codex_runner.tree_key(str(self.cwd))]}
        self.assertEqual(json.loads(cache.read_text()), remaining)
        self.assertEqual(self.control("forget-too-big", "--cwd", str(root)), {"status": "completed", "removed": False})
        self.assertEqual(json.loads(cache.read_text()), remaining)
        self.assertEqual(self.calls(), [])

    def test_forget_too_big_reports_absent_or_invalid_cache_without_overwriting_it(self):
        codex_runner, root = self.big_tree()
        cache = codex_runner.HOME / codex_runner.TOO_BIG_FILE
        self.assertEqual(self.control("forget-too-big", "--cwd", str(root)), {"status": "completed", "removed": False})
        self.assertFalse(cache.exists())
        cache.parent.mkdir(parents=True)
        for content in ("not JSON", "[]"):
            cache.write_text(content)
            self.assertEqual(self.control("forget-too-big", "--cwd", str(root))["error_kind"], "invalid_record")
            self.assertEqual(cache.read_text(), content)
        self.assertEqual(self.calls(), [])

    def test_snapshot_io_failure_does_not_remember_a_tree_as_too_big(self):
        codex_runner, root = self.big_tree()
        real_stat = os.stat

        def fail_stat(path, *args, **kwargs):
            if kwargs.get("follow_symlinks") is False:
                raise OSError(errno.EIO, "temporary I/O failure")
            return real_stat(path, *args, **kwargs)

        with mock.patch.object(codex_runner.os, "stat", side_effect=fail_stat):
            self.assertEqual(codex_runner.snapshot_before(str(root), None), (None, None))
        self.assertNotIn(codex_runner.tree_key(str(root)), codex_runner.too_big_trees())
        before, scope = codex_runner.snapshot_before(str(root), None)
        self.assertIsNone(scope)
        self.assertIn("other.txt", before)

    @unittest.skipIf(os.name == "nt", "Windows-mounted path casing is tested inside WSL")
    def test_mounted_windows_paths_share_snapshot_and_history_keys(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        with mock.patch.object(codex_runner, "HOME", Path(self.tmp.name) / "home"):
            codex_runner.remember_too_big("/mnt/C/Work/Project")
            self.assertIn(codex_runner.tree_key("c:\\work\\PROJECT"), codex_runner.too_big_trees())
            self.assertEqual(codex_runner.write_lock_key("/mnt/c/work/project"),
                             codex_runner.write_lock_key("C:\\Work\\Project"))
            self.assertNotEqual(codex_runner.tree_key("/home/Project"), codex_runner.tree_key("/home/project"))
            self.stored_job("mixed-case", {"status": "completed", "cwd": "/mnt/C/Work/Project"})
            for command in ("list", "summary"):
                value = self.control(command, "--cwd", "c:\\work\\PROJECT")
                self.assertEqual(value.get("total_jobs", value["total"]), 1)
            value = {"cwd": "/mnt/c/WORK/project", "scope_paths": ["/mnt/C/work/PROJECT/Src"],
                     "files_changed": [{"path": "src/File.py"}, {"path": "src-other/File.py"}]}
            self.assertEqual(codex_runner.out_of_scope_paths(value), ["src-other/File.py"])
            # Older records kept agy's Windows paths as reported.
            value["files_changed"] = [{"path": "C:\\Work\\Project\\src\\File.py"}, {"path": "C:\\Work\\Project\\other.txt"}]
            self.assertEqual(codex_runner.out_of_scope_paths(value), ["C:\\Work\\Project\\other.txt"])
            self.assertTrue(self.control("forget-too-big", "--cwd", "c:\\work\\PROJECT")["removed"])
            self.assertNotIn(codex_runner.tree_key("/mnt/C/Work/Project"), codex_runner.too_big_trees())

    def test_stale_too_big_entry_is_ignored(self):
        codex_runner, root = self.big_tree()
        codex_runner.HOME.mkdir(parents=True)
        (codex_runner.HOME / codex_runner.TOO_BIG_FILE).write_text(
            json.dumps({codex_runner.tree_key(str(root)): time.time() - 8 * 86400}))
        before, scope = codex_runner.snapshot_before(str(root), ["keep"])
        self.assertIsNone(scope)
        self.assertIn("other.txt", before)

    def test_scope_snapshot_catches_shell_writes_and_merges_events_outside_it(self):
        codex_runner, root = self.big_tree()
        codex_runner.remember_too_big(str(root))
        before, scope = codex_runner.snapshot_before(str(root), ["keep", str(root / "single.txt")])
        self.assertEqual(sorted(before), ["keep/a.txt", "single.txt"])
        (root / "keep" / "a.txt").write_text("changed by a shell command")
        (root / "keep" / "new.txt").write_text("n")
        (root / "single.txt").write_text("shell write to a scoped file")
        events = [(str(root / "other.txt"), "update"), ("keep/a.txt", "update"), (str(root / "single.txt"), "update")]
        report = codex_runner.files_changed(str(root), before, events, scope)
        self.assertEqual(report["files_changed_source"], "scope_snapshot+codex_events")
        self.assertEqual(report["files_changed"], [{"path": "keep/a.txt", "change": "modified"},
                                                   {"path": "keep/new.txt", "change": "added"},
                                                   {"path": "other.txt", "change": "update"},
                                                   {"path": "single.txt", "change": "modified"}])

    def test_windows_event_paths_from_gemini_map_into_the_scope(self):
        codex_runner, root = self.big_tree()
        codex_runner.remember_too_big(str(root))
        before, scope = codex_runner.snapshot_before(str(root), ["keep"])
        (root / "keep" / "a.txt").write_text("written by agy on Windows")
        # Inside WSL local_path maps X:\ to /mnt/x/; here Z:\ stands for the test tree.
        windows = lambda p: str(root / p[3:].replace("\\", "/")) if p.startswith("Z:\\") else p
        with mock.patch.object(codex_runner, "local_path", windows):
            report = codex_runner.files_changed(str(root), before, [("Z:\\keep\\a.txt", "update"), ("Z:\\other.txt", "update")], scope)
        self.assertEqual(report["files_changed"], [{"path": "keep/a.txt", "change": "modified"},
                                                   {"path": "other.txt", "change": "update"}])

    @unittest.skipUnless(os.name == "nt", "Windows short paths")
    def test_windows_short_events_keep_missing_leaves_and_junction_names(self):
        import ctypes
        runner, root = self.big_tree()
        folder = root.resolve() / "long directory name"
        folder.mkdir()
        alias = folder / "junction"
        subprocess.run(["cmd", "/c", "mklink", "/J", str(alias), str(root / "keep")],
                       check=True, capture_output=True)
        short = ctypes.create_unicode_buffer(1024)
        self.assertTrue(ctypes.windll.kernel32.GetShortPathNameW(str(folder), short, len(short)))
        if Path(short.value) == folder:
            self.skipTest("8.3 short names unavailable")
        events = [(str(Path(short.value) / "gone.txt"), "delete"),
                  (str(Path(short.value) / "junction" / "a.txt"), "update")]
        result = runner.files_changed(str(root), None, events, scope_paths=[str(root.resolve() / "keep")])
        expected = ["long directory name/gone.txt", "long directory name/junction/a.txt"]
        self.assertEqual([item["path"] for item in result["files_changed"]], expected)
        self.assertEqual(result["out_of_scope"], expected)

    def test_full_snapshot_merges_events_outside_cwd_and_keeps_snapshot_precedence(self):
        codex_runner, root = self.big_tree()
        extra = Path(self.tmp.name) / "extra-output"
        extra.mkdir()
        before = codex_runner.snapshot(str(root))
        (root / "keep" / "a.txt").write_text("changed")
        (extra / "out.txt").write_text("outside cwd")
        events = [(str(extra / "out.txt"), "add"), ("../extra-output/out.txt", "update"),
                  ("keep/a.txt", "update"), ("other.txt", "update")]
        report = codex_runner.files_changed(str(root), before, events)
        self.assertEqual(report["files_changed_source"], "snapshot+codex_events")
        self.assertEqual(report["files_changed_total"], 2)
        self.assertEqual(report["files_changed"], [{"path": "../extra-output/out.txt", "change": "add"},
                                                 {"path": "keep/a.txt", "change": "modified"}])
        self.assertEqual(codex_runner.out_of_scope_paths({"cwd": str(root), "scope_paths": [str(root)], **report}),
                         ["../extra-output/out.txt"])

    def test_scope_with_backslashes_is_a_relative_directory(self):
        codex_runner, root = self.big_tree()
        codex_runner.remember_too_big(str(root))
        (root / "keep" / "sub").mkdir()
        before, scope = codex_runner.snapshot_before(str(root), ["keep\\sub"])
        (root / "keep" / "sub" / "b.txt").write_text("shell write")
        report = codex_runner.files_changed(str(root), before, [], scope)
        self.assertEqual(report["files_changed"], [{"path": "keep/sub/b.txt", "change": "added"}])

    def test_scope_naming_cwd_in_another_case_stays_under_cwd(self):
        codex_runner, root = self.big_tree()
        codex_runner.remember_too_big(str(root))
        # Stand in for case-insensitive /mnt/<drive>, so this also runs on a case-sensitive tmp dir.
        same = lambda a, b: a.lower() == b.lower()
        with mock.patch.object(codex_runner.os.path, "samefile", side_effect=same):
            before, scope = codex_runner.snapshot_before(str(root), [str(root).swapcase() + os.sep + "keep"])
        self.assertEqual(sorted(before), ["keep/a.txt"])
        (root / "keep" / "a.txt").write_text("changed")
        report = codex_runner.files_changed(str(root), before, [(str(root / "keep" / "a.txt"), "update")], scope)
        self.assertEqual(report["files_changed"], [{"path": "keep/a.txt", "change": "modified"}])

    def test_scope_round_trips_through_start(self):
        job = self.invoke("--scope", "src", "--scope", "lib/x.py", command="start")
        args = json.loads((Path(self.tmp.name) / "home" / "jobs" / job["job_id"] / "args.json").read_text("utf-8"))
        self.assertEqual(args["scope"], ["src", "lib/x.py"])
        self.assertEqual(self.control("status", job["job_id"], "--wait", "30")["status"], "completed")

    def test_writer_on_a_too_big_tree_reports_scope_changes_and_events_outside_it(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        (self.cwd / "keep").mkdir()
        (self.cwd / "keep" / "a.txt").write_text("a")
        (self.cwd / "other.txt").write_text("o")
        home = Path(self.tmp.name) / "home"
        home.mkdir()
        (home / codex_runner.TOO_BIG_FILE).write_text(json.dumps({codex_runner.tree_key(str(self.cwd)): time.time()}))
        r = self.invoke("--sandbox", "workspace-write", "--scope", "keep", mode="scoped_write")
        self.assertEqual(r["status"], "completed")
        self.assertEqual(r["files_changed_source"], "scope_snapshot+codex_events")
        self.assertEqual(r["files_changed"], [{"path": "keep/a.txt", "change": "modified"},
                                              {"path": "other.txt", "change": "update"}])

    def test_ignored_paths_are_dropped_before_the_change_list_is_capped(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        root = Path(self.tmp.name) / "ws"
        (root / ".cache").mkdir(parents=True)
        (root / "src").mkdir()
        before = codex_runner.snapshot(str(root))
        for i in range(400):  # sorts before src/, so it would fill the 300-entry list
            (root / ".cache" / f"c{i}.bin").write_text("x")
        (root / "src" / "a.py").write_text("a")
        (root / "run.log").write_text("log")
        report = codex_runner.files_changed(str(root), before, [], ignore=[r"^\.cache/", r"\.log$", "(?<bad"])
        self.assertEqual(report["files_changed"], [{"path": "src/a.py", "change": "added"}])
        self.assertEqual(report["files_changed_total"], 1)
        self.assertEqual(len(report["ignore_warnings"]), 1)
        self.assertIn("(?<bad", report["ignore_warnings"][0])

    def test_ignore_patterns_use_python_re_and_report_skipped_patterns(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        events = [("logs/progress.log", "update"), ("CACHE/state", "update"), ("src/a.py", "update")]
        report = codex_runner.files_changed(str(self.cwd), None, events,
                                           ignore=["(?P<log>^logs/)", "(?i)^cache/", "(?<log>^src/)", "["])
        self.assertEqual(report["files_changed"], [{"path": "src/a.py", "change": "update"}])
        self.assertEqual(report["files_changed_total"], 1)
        self.assertEqual(len(report["ignore_warnings"]), 2)
        self.assertIn("(?<log>^src/)", report["ignore_warnings"][0])
        self.assertIn("'['", report["ignore_warnings"][1])
        for warning in report["ignore_warnings"]:
            self.assertIn("ignoreChanges", warning)
            self.assertIn("Python re", warning)

    def test_read_only_run_reports_invalid_ignore_patterns(self):
        result = self.invoke("--ignore", "(?<log>^logs/)")
        self.assertEqual(result["status"], "completed")
        self.assertEqual(len(result["ignore_warnings"]), 1)
        self.assertIn("(?<log>^logs/)", result["ignore_warnings"][0])
        self.assertIn("Python re", result["ignore_warnings"][0])

    def test_ignore_reaches_the_worker_through_start(self):
        (self.cwd / "keep").mkdir()
        (self.cwd / "keep" / "a.txt").write_text("a")
        job = self.invoke("--sandbox", "workspace-write", "--ignore", "(?P<log>^keep/)",
                          "--ignore", "(?<log>^keep/)", command="start", mode="scoped_write")
        r = self.control("status", job["job_id"], "--wait", "30")
        self.assertEqual(r["status"], "completed")
        self.assertEqual((r["files_changed"], r["files_changed_total"]), ([], 0))
        self.assertEqual(len(r["ignore_warnings"]), 1)
        self.assertIn("(?<log>^keep/)", r["ignore_warnings"][0])

    @unittest.skipIf(os.name == "nt", "the /mnt/ rule only applies inside WSL")
    def test_codex_lookup_skips_the_windows_build_under_mnt(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        with mock.patch.dict(os.environ, {"PATH": "/mnt/c/npm:/opt/tools/bin"}), \
                mock.patch.object(codex_runner.os, "access", return_value=True):
            self.assertEqual(codex_runner.find_codex(), "/opt/tools/bin/codex")

    def sample_context(self, owner="owner-a"):
        return {"owner": owner, "task": "Task title\nprivate task body", "acceptance": ["Criterion one"], "write": True}

    def sample_report(self, **fields):
        return {"summary": "done", "criteria": [{"criterion": "Criterion one", "status": "met", "evidence": "checked"}],
                "files_changed": [], "deviations": [], "unresolved": [], **fields}

    def fake_gemini(self, mode="finish", report=None):
        fake = Path(self.tmp.name) / "fake-agy"
        if not fake.exists():
            fake.write_text(f"#!{sys.executable}\n{FAKE_AGY}", encoding="utf-8")
            fake.chmod(0o700)
        call = fake.with_suffix(".json")
        schema = RUNNER.parents[1] / "report.v2.schema.json"
        return (
            ("--engine", "gemini", "--agy-command", str(fake), "--schema", str(schema)),
            {"FAKE_AGY_MODE": mode, "FAKE_AGY_REPORT": json.dumps(self.sample_report() if report is None else report),
             "FAKE_AGY_CALL": str(call), "CODEX_RUNNER_ROUTER_URL": "http://unused:invalid-port"},
            call,
        )

    @unittest.skipUnless(sys.platform.startswith("linux"), "uses the native Linux fake agy")
    def test_gemini_conversation_event_records_its_account_home(self):
        argv, env, _ = self.fake_gemini()
        account_home = str(Path(self.tmp.name) / "account-B")
        result = self.invoke(*argv, "--agy-home", account_home, "--retries", "0", env=env)
        self.assertEqual(result["status"], "completed", result)
        events = [json.loads(line) for line in (Path(result["log_dir"]) / "events.jsonl").read_text("utf-8").splitlines()]
        started = next(event for event in events if event.get("type") == "thread.started")
        self.assertEqual(started.get("agy_home"), account_home)
        self.assertEqual(started["conversation_id"], result["conversation_id"])

    @unittest.skipUnless(sys.platform.startswith("linux"), "uses the native Linux fake agy")
    def test_gemini_report_metadata_output_and_resume(self):
        argv, env, call = self.fake_gemini()
        prompt = '核对 `%PATH%`、引号和换行\n第二行'
        home = Path(self.tmp.name) / "pooled account"
        home.mkdir()
        start = self.invoke(*argv, "--model", "gemini-test", "--effort", "high", "--agy-proxy", "http://unused.invalid:8080",
                            "--agy-home", str(home), "--model-ab", '[["codex-a","codex-b"],1]', command="start", prompt=prompt, env=env)
        result = self.control("status", start["job_id"], "--wait", "10")
        conversation = result["conversation_id"]
        self.assertEqual((result["status"], result["report_status"], result["sandbox"], conversation),
                         ("completed", "valid", "read-only", "agy-conversation-1"))
        self.assertEqual(result["structured"], self.sample_report())
        self.assertEqual(result["usage"], {"input_tokens": 5})
        self.assertNotIn("thread_id", result)
        self.assertEqual({key: result["task_options"][key] for key in ("engine", "model", "effort", "agy_home")},
                         {"engine": "gemini", "model": "gemini-test", "effort": "high", "agy_home": str(home)})
        received = json.loads(call.read_text("utf-8"))
        self.assertEqual((task_prompt(received["prompt"]), received["proxy"]), (prompt, "http://unused.invalid:8080"))
        self.assertEqual(received["home"], [os.path.realpath(home)] * 2)
        self.assertIn("gemini-test", received["argv"])
        self.assertFalse(set(("codex-a", "codex-b", "exec", "--ephemeral")) & set(received["argv"]))
        self.assertEqual(self.calls(), [])
        report = self.control("output", start["job_id"], "--artifact", "report")
        self.assertEqual(json.loads(report["text"]), self.sample_report())
        events = self.control("output", start["job_id"], "--artifact", "events")["text"]
        self.assertNotIn("thread_id", events)
        self.assertNotIn("router_check", events)
        self.assertEqual(self.control("list", "--thread-id", conversation)["total"], 0)
        self.assertEqual(self.control("list", "--job-id", start["job_id"])["jobs"][0]["conversation_id"], conversation)
        resumed = self.invoke(*argv, "--resume", conversation, env=env)
        self.assertEqual((resumed["status"], resumed["conversation_id"]), ("completed", conversation))
        resumed_argv = json.loads(call.read_text("utf-8"))["argv"]
        self.assertEqual(resumed_argv[resumed_argv.index("--conversation") + 1], conversation)

    @unittest.skipUnless(sys.platform.startswith("linux"), "uses the native Linux fake agy")
    def test_gemini_refusals_in_place_of_a_report_end_as_model_refused(self):
        argv, env, call = self.fake_gemini("prose")
        result = self.invoke(*argv, env=env)
        self.assertEqual((result["status"], result["error_kind"], result["attempts"]), ("failed", "schema_invalid", 1))
        self.assertNotIn("--conversation", json.loads(call.read_text("utf-8"))["argv"])
        # A refusal that fails the schema ends as model_refused and is not asked again.
        argv, env, call = self.fake_gemini("refusal")
        result = self.invoke(*argv, env=env)
        self.assertEqual((result["status"], result["error_kind"], result["attempts"]), ("failed", "model_refused", 1))
        self.assertTrue(result["error"].startswith("抱歉，我无法满足"))
        self.assertNotIn("--conversation", json.loads(call.read_text("utf-8"))["argv"])
        # The platform filter's notice instead of a report is a refusal too.
        argv, env, call = self.fake_gemini("filter_block")
        result = self.invoke(*argv, env=env)
        self.assertEqual((result["status"], result["error_kind"], result["attempts"]), ("failed", "model_refused", 1))
        self.assertTrue(result["error"].startswith("This request was blocked by Gemini's filters"))

    @unittest.skipUnless(sys.platform.startswith("linux"), "uses the native Linux fake agy")
    def test_gemini_read_only_write_denial_asks_for_the_findings_in_the_report(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        argv, env, call = self.fake_gemini("write_denied_then_report")
        result = self.invoke(*argv, env=env)
        self.assertEqual((result["status"], result["attempts"], result.get("write_denied_followup")), ("completed", 2, True))
        self.assertEqual(result["structured"], self.sample_report())
        received = json.loads(call.read_text("utf-8"))
        self.assertEqual(received["prompt"], codex_runner.READ_ONLY_WRITE_FOLLOWUP)
        self.assertEqual(received["argv"][received["argv"].index("--conversation") + 1], "agy-conversation-1")
        # A writer denied a write is not a read-only brief: it still fails at once.
        result = self.invoke(*argv, "--sandbox", "danger-full-access", env=env)
        self.assertEqual((result["status"], result["error_kind"], result["attempts"]), ("failed", "permission_denied", 1))

    def lease_link(self, accounts, endpoint=True, **options):
        from test_agy_runner import FakeLink, write_pool

        pool_dir = Path(self.tmp.name) / "agy-accounts"
        pool_dir.mkdir(exist_ok=True)
        pool = write_pool(pool_dir, accounts)
        if not endpoint:
            return pool, None
        link = FakeLink(pool_dir, accounts, **options)
        self.addCleanup(link.close)
        return pool, link

    def pooled_gemini(self, mode="finish"):
        argv, env, call = self.fake_gemini(mode)
        home = Path(self.tmp.name) / "acc b"
        home.mkdir(exist_ok=True)
        primary_home = Path(self.tmp.name) / "dsh user"
        primary_home.mkdir(exist_ok=True)
        primary = {"id": "acc_primary", "home": str(primary_home), "proxyUrl": "http://primary.invalid:1", "systemHome": True}
        second = {"id": "acc_b", "home": str(home), "proxyUrl": "http://acc-b.invalid:2",
                  "env": {"HOME": str(home), "USERPROFILE": str(home), "HTTPS_PROXY": "http://acc-b.invalid:2"}}
        # The loopback lease calls must bypass the proxy agy is given.
        env = {**env, "HTTP_PROXY": "http://127.0.0.1:9", "http_proxy": "http://127.0.0.1:9"}
        return (*argv, "--agy-proxy", "http://configured.invalid:3", "--agy-primary-home", str(primary_home)), env, call, primary, second

    @unittest.skipUnless(sys.platform.startswith("linux"), "uses the native Linux fake agy")
    def test_neon_switches_only_to_next_prechecked_account_on_model_rejection(self):
        argv, env, call, primary, second = self.pooled_gemini("unknown_first")
        pool, link = self.lease_link([primary, second], choice="acc_primary")
        env["UNKNOWN_ACCOUNT_HOME"] = primary["home"]
        result = self.invoke(*argv, "--agy-pool", str(pool), "--model", "gemini-4-neon-high",
                             "--agy-account-id", "acc_primary", "--agy-account-id", "acc_b", env=env)
        self.assertEqual(result["status"], "completed")
        self.assertEqual([body["accountId"] for route, body in link.calls if route == "acquire"], ["acc_primary", "acc_b"])
        self.assertIn("not recognized as a known model", link.calls[1][1]["error"])
        self.assertEqual(json.loads(call.read_text("utf-8"))["home"], [second["home"]] * 2)
        self.assertEqual(link.leases, {})

    @unittest.skipUnless(sys.platform.startswith("linux"), "uses the native Linux fake agy")
    def test_neon_pins_catalog_account_and_rejects_wrong_or_missing_lease(self):
        argv, env, call, primary, second = self.pooled_gemini()
        pool, link = self.lease_link([primary, second], choice="acc_primary")
        argv = (*argv, "--agy-pool", str(pool), "--model", "gemini-4-neon-high")
        unpinned = self.invoke(*argv, env=env)
        self.assertEqual(unpinned["status"], "failed")
        self.assertFalse(call.exists())
        pinned = (*argv, "--agy-account-id", "acc_b")
        result = self.invoke(*pinned, env=env)
        self.assertEqual(result["status"], "completed")
        self.assertEqual(link.calls[0][1]["accountId"], "acc_b")
        self.assertEqual(result["task_options"]["agy_home"], second["home"])
        call.unlink()
        link.replies["acquire"] = [link.answer("/plugins/agy-link/lease/acquire", "acquire", {})]
        self.assertEqual(self.invoke(*pinned, env=env)["status"], "failed")
        self.assertEqual(link.leases, {})
        link.endpoint.unlink()
        self.assertEqual(self.invoke(*pinned, env=env)["status"], "failed")
        self.assertFalse(call.exists())

    @unittest.skipUnless(sys.platform.startswith("linux"), "uses the native Linux fake agy")
    def test_gemini_leases_the_agy_account_and_continues_on_the_one_that_ran(self):
        argv, env, call, primary, second = self.pooled_gemini()
        pool, link = self.lease_link([primary, second], choice="acc_b")
        result = self.invoke(*argv, "--agy-pool", str(pool), env=env)
        self.assertEqual(result["status"], "completed")
        # The leased account is recorded, so a continuation goes back to it.
        self.assertEqual(result["task_options"]["agy_home"], second["home"])
        received = json.loads(call.read_text("utf-8"))
        self.assertEqual((received["home"], received["proxy"]), ([second["home"]] * 2, second["proxyUrl"]))
        self.assertEqual(link.routes_called(), ["acquire", "release"])
        self.assertFalse({"accountDir", "accountId"} & set(link.calls[0][1]))
        self.assertEqual(link.calls[0][1]["holder"], f"dsh-codex-conductor/{Path(result['log_dir']).name}")
        self.assertEqual(link.calls[1][1], {"leaseId": "lease-1", "ok": True})
        self.assertEqual(link.leases, {})

        link.choice = "acc_primary"  # a continuation is pinned, whatever the plugin would choose
        resumed = self.invoke(*argv, "--agy-pool", str(pool), "--resume", result["conversation_id"],
                              "--agy-home", second["home"], env=env)
        self.assertEqual((resumed["status"], resumed["task_options"]["agy_home"]), ("completed", second["home"]))
        self.assertEqual(link.calls[2][1]["accountDir"], second["home"])

        # The primary runs in its home (the DSH host's home directory), recorded like any account's.
        fresh = self.invoke(*argv, "--agy-pool", str(pool), env=env)
        self.assertEqual((fresh["status"], fresh["task_options"]["agy_home"]), ("completed", primary["home"]))
        received = json.loads(call.read_text("utf-8"))
        self.assertEqual((received["home"], received["proxy"]), ([primary["home"]] * 2, primary["proxyUrl"]))
        self.invoke(*argv, "--agy-pool", str(pool), "--resume", fresh["conversation_id"], "--agy-home", primary["home"], env=env)
        self.assertEqual(link.calls[-2][1]["accountId"], "acc_primary")

    @unittest.skipUnless(sys.platform.startswith("linux"), "uses the native Linux fake agy")
    def test_gemini_lease_is_released_with_the_failure_and_refusals_fail_the_attempt(self):
        argv, env, call, primary, second = self.pooled_gemini("provider_error")
        pool, link = self.lease_link([primary, second], choice="acc_b")
        failed = self.invoke(*argv, "--agy-pool", str(pool), env={**env, "FAKE_AGY_ERROR": json.dumps("429: weekly quota exhausted")})
        # Every account runs out here, so the job moves to the next one three times, each time on a fresh unpinned lease.
        self.assertEqual((failed["status"], failed["error_kind"], failed["attempts"]), ("failed", "provider_permanent", 4))
        acquires = [body for route, body in link.calls if route == "acquire"]
        self.assertEqual(len(acquires), 4)
        self.assertFalse(any({"accountDir", "accountId"} & set(body) for body in acquires))
        self.assertEqual([body["ok"] for route, body in link.calls if route == "release"], [False] * 4)
        release = link.calls[-1]
        self.assertEqual((release[0], release[1]["ok"]), ("release", False))
        self.assertIn("weekly quota exhausted", release[1]["error"])
        self.assertEqual(link.leases, {})

        call.unlink()
        env["FAKE_AGY_MODE"] = "finish"
        link.replies["acquire"] = [(503, {"ok": False, "code": "no_account", "error": "every account is cooling down",
                                          "retryAfterMs": 3_600_000})]
        refused = self.invoke(*argv, "--agy-pool", str(pool), env=env)
        self.assertEqual((refused["status"], refused["error_kind"], refused["attempts"]), ("failed", "provider_permanent", 1))
        self.assertIn("no_account: every account is cooling down", refused["error"])
        self.assertFalse(call.exists())
        # A busy slot is transient: the runner's usual retry takes it once the slot frees.
        link.replies["acquire"] = [(504, {"ok": False, "code": "slot_timeout", "error": "slot busy"})]
        retried = self.invoke(*argv, "--agy-pool", str(pool), env=env)
        self.assertEqual((retried["status"], retried["attempts"]), ("completed", 2))

    @unittest.skipUnless(sys.platform.startswith("linux"), "uses the native Linux fake agy")
    def test_gemini_without_the_lease_api_runs_fresh_jobs_on_the_primary_only(self):
        argv, env, call, primary, second = self.pooled_gemini()
        pool, _ = self.lease_link([primary, second], endpoint=False)
        result = self.invoke(*argv, "--agy-pool", str(pool), env=env)
        self.assertEqual((result["status"], result["task_options"]["agy_home"]), ("completed", primary["home"]))
        received = json.loads(call.read_text("utf-8"))
        self.assertEqual((received["home"], received["proxy"]), ([primary["home"]] * 2, primary["proxyUrl"]))
        log = (Path(result["log_dir"]) / "stderr.log").read_text("utf-8")
        self.assertIn("running on the primary account without a lease", log)
        call.unlink()
        wrong = self.invoke(*argv, "--agy-pool", str(pool), "--resume", "conversation-b", "--agy-home", second["home"], env=env)
        self.assertEqual((wrong["status"], wrong["error_kind"]), ("failed", "provider_permanent"))
        self.assertIn("wrong account", wrong["error"])
        self.assertFalse(call.exists())

    def account_switch_run(self, outcomes, *extra):
        """execute() a pooled Gemini job whose attempts end as `outcomes` says: (kind, delivered) per attempt, kind one
        of "quota", "lease_error" or "ok". Returns the result and each attempt's (prompt, thread_id, agy_home)."""
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        parser = codex_runner.Parser()
        codex_runner.add_task_arguments(parser)
        args = parser.parse_args(["--cwd", str(self.cwd), "--engine", "gemini", "--agy-command", "agy.exe",
                                  "--agy-pool", r"D:\pool\pool.json", "--backoff", "0", *extra])
        calls, homes = [], iter([r"D:\pool\a", r"D:\pool\b", r"D:\pool\c", r"D:\pool\d", r"D:\pool\e"])

        def attempt(args, prompt, run_dir, thread_id, repeat_guard=None):
            calls.append((prompt, thread_id, args.agy_home))
            kind, delivered = outcomes[len(calls) - 1]
            state = {**codex_runner.attempt_state(thread_id), "engine": "gemini", "prompt_delivered": delivered}
            if kind == "lease_error":
                return {**state, "failed": True, "error": "dsh-agy-link leased no agy account (no_account: none)",
                        "gemini_quota_kind": "provider_permanent", "lease_error": True}
            if kind == "lease_transient":
                return {**state, "failed": True, "error": "dsh-agy-link at http://127.0.0.1:1 did not accept a connection within 10s",
                        "gemini_quota_kind": "transient", "lease_error": True, "provider_not_started": True}
            if kind == "dropped_mid_command":  # a command started, then the stream broke before it completed
                return {**state, "agy_leased": True, "thread_id": f"conv-{len(calls)}", "failed": True,
                        "error": "stream disconnected", "gemini_quota_kind": "transient", "tools_seen": 1}
            if kind == "slot_timeout":
                return {**state, "failed": True, "error": "dsh-agy-link leased no agy account (slot_timeout: slot busy)",
                        "gemini_quota_kind": "transient", "lease_error": True, "provider_not_started": True}
            args.agy_home = next(homes)  # what run_attempt records for the leased account
            state.update(agy_leased=True, thread_id=thread_id or f"conv-{len(calls)}")
            if kind == "ok":
                return {**state, "completed": True, "last_text": "done"}
            return {**state, "failed": True, "error": "429: weekly quota exhausted", "gemini_quota_kind": "provider_permanent"}

        run_dir = Path(self.tmp.name) / f"switch-{len(list(Path(self.tmp.name).glob('switch-*')))}"
        with mock.patch.object(codex_runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])), \
                mock.patch.object(codex_runner, "run_attempt", side_effect=attempt):
            result = codex_runner.execute(args, "原任务", run_dir)
        events = [json.loads(line) for line in (run_dir / "events.jsonl").read_text("utf-8").splitlines()]
        return result, calls, [event for event in events if event.get("phase") == "account_switch"]

    def test_gemini_quota_failure_moves_a_fresh_job_to_the_next_account(self):
        result, calls, switches = self.account_switch_run([("quota", True), ("ok", False)])
        self.assertEqual((result["status"], result["attempts"], result["conversation_id"]), ("completed", 2, "conv-2"))
        # The second attempt is a new conversation, pinned to nothing, with the original task and a note in front.
        self.assertEqual(calls[1][1:], (None, None))
        self.assertTrue(calls[1][0].startswith("上一个 agy 账号在任务中途额度用完") and task_prompt(calls[1][0]).endswith("原任务"))
        self.assertEqual(result["task_options"]["agy_home"], r"D:\pool\b")
        self.assertEqual(len(switches), 1)
        # Nothing was delivered: the original task goes as it was.
        _, calls, _ = self.account_switch_run([("quota", False), ("ok", False)])
        self.assertEqual(task_prompt(calls[1][0]), "原任务")

    def test_gemini_account_switch_skips_continuations_and_refused_leases_and_stops_after_three(self):
        result, calls, switches = self.account_switch_run([("quota", True)], "--resume", "conv-0", "--agy-home", r"D:\pool\a")
        self.assertEqual((result["status"], result["error_kind"], len(calls), switches), ("failed", "provider_permanent", 1, []))
        result, calls, switches = self.account_switch_run([("lease_error", False)])
        self.assertEqual((result["status"], result["error_kind"], len(calls), switches), ("failed", "provider_permanent", 1, []))
        # A switch whose lease is then refused ends the job there.
        result, calls, _ = self.account_switch_run([("quota", True), ("lease_error", False)])
        self.assertEqual((result["status"], len(calls)), ("failed", 2))
        self.assertIn("no_account", result["error"])
        result, calls, switches = self.account_switch_run([("quota", True)] * 5)
        self.assertEqual((result["status"], result["error_kind"], len(calls), len(switches)), ("failed", "provider_permanent", 4, 3))
        self.assertEqual(result["task_options"]["agy_home"], r"D:\pool\d")

    def test_a_transient_lease_failure_is_retried_for_writers_before_agy_starts(self):
        # 11-30 899e42 / 30e5b8: host jobs failed on the lease connect with retries left; only read-only runs retried.
        # Host (danger-full-access) jobs take the same path; workspace-write keeps the test off the evidence directory.
        for sandbox in ("workspace-write", "read-only"):
            result, calls, _ = self.account_switch_run([("lease_transient", False), ("ok", False)], "--sandbox", sandbox)
            self.assertEqual((result["status"], result["attempts"], len(calls)), ("completed", 2, 2), sandbox)
        # Retries stay bounded; a run that never got a lease left nothing behind and is marked so.
        result, calls, _ = self.account_switch_run([("lease_transient", False)] * 4, "--sandbox", "workspace-write",
                                                   "--retries", "2")
        self.assertEqual((result["status"], result["error_kind"], len(calls)), ("failed", "transient", 3))
        self.assertTrue(result["infra_failure"])
        self.assertIn("did not accept a connection", result["error"])
        # Permanent refusals stop; explicit temporary refusals may retry within the remaining task budget.
        result, calls, _ = self.account_switch_run([("lease_error", False)], "--sandbox", "workspace-write")
        self.assertEqual((result["status"], len(calls)), ("failed", 1))
        result, calls, _ = self.account_switch_run([("slot_timeout", False), ("ok", False)], "--sandbox", "workspace-write")
        self.assertEqual((result["status"], len(calls)), ("completed", 2))

    def test_a_command_that_started_before_the_stream_broke_is_not_an_infra_failure(self):
        # Only item.completed was counted: a started command cut off mid-stream looked like "ran nothing".
        result, _, _ = self.account_switch_run([("dropped_mid_command", True)], "--sandbox", "workspace-write", "--retries", "0")
        self.assertEqual((result["status"], result["error_kind"]), ("failed", "transient"))
        self.assertNotIn("infra_failure", result)

    @unittest.skipUnless(sys.platform.startswith("linux"), "uses the native Linux fake agy")
    def test_gemini_failed_result_only_retains_usage_for_its_conversation(self):
        argv, env, _ = self.fake_gemini("failed_usage")
        result = self.invoke(*argv, "--retries", "0", env=env)
        self.assertEqual(result["status"], "failed")
        self.assertEqual(result.get("usage"), {"input_tokens": 20, "output_tokens": 3, "total_tokens": 23})
        self.assertNotIn("usage_scope", result)
        foreign = self.invoke(*argv, "--retries", "0", env={**env, "FAKE_AGY_MODE": "foreign_usage"})
        self.assertEqual(foreign["status"], "failed")
        self.assertIsNone(foreign.get("usage"))

    @unittest.skipUnless(sys.platform.startswith("linux"), "uses the native Linux fake agy")
    def test_gemini_invalid_report_and_soft_denial(self):
        argv, env, call = self.fake_gemini(report={"summary": "incorrect format"})
        result = self.invoke(*argv, env=env)
        self.assertEqual((result["status"], result["error_kind"], result["report_status"]),
                         ("failed", "schema_invalid", "invalid"))
        denial = self.invoke(*argv, env={**env, "FAKE_AGY_MODE": "deny"})
        self.assertEqual((denial["status"], denial["error_kind"], denial["retryable"], denial["attempts"]),
                         ("failed", "permission_denied", False, 1))
        self.assertIn("agy permission denied", denial["error"])
        self.assertNotIn("structured", denial)
        call.unlink()
        unsafe = self.invoke(*argv, "--writable-root", str(self.cwd.parent), env=env)
        self.assertEqual(unsafe["error_kind"], "bad_arguments")
        self.assertFalse(call.exists())

    @unittest.skipUnless(sys.platform.startswith("linux"), "uses the native Linux fake agy")
    def test_gemini_read_only_verification_runs_in_project_without_codex_scratch(self):
        argv, env, call = self.fake_gemini()
        context = {**self.sample_context(), "write": False, "verification_of": "original"}
        result = self.invoke(*argv, "--context-json", env=env,
                             prompt=json.dumps({"prompt": "survey the project", "context": context}))
        self.assertEqual(result["status"], "completed")
        self.assertEqual(result["context"], context)
        self.assertEqual(json.loads(call.read_text("utf-8"))["prompt"], "survey the project")
        self.assertFalse((Path(result["log_dir"]) / "scratch").exists())

    @unittest.skipUnless(sys.platform.startswith("linux"), "uses the native Linux fake agy")
    def test_gemini_parallel_start_limit_and_cancellation(self):
        argv, env, call = self.fake_gemini(mode="hang")
        with ThreadPoolExecutor(max_workers=2) as pool:
            requests = [pool.submit(self.invoke, *argv, "--max-engine-running", "1", command="start", env=env)
                        for _ in range(2)]
            jobs = [request.result()["job_id"] for request in requests]
        # Over the limit a job queues instead of failing; it starts once the running one ends.
        self.wait_for(call.exists)
        statuses = lambda: [self.control("status", job) for job in jobs]
        self.wait_for(lambda: sorted(s.get("phase") == "engine_wait" for s in statuses()) == [False, True])
        started, queued = sorted(jobs, key=lambda job: self.control("status", job).get("phase") == "engine_wait")
        self.wait_for(lambda: (self.control("status", started).get("conversation_id") == "agy-conversation-1"))
        self.assertEqual(self.control("status", queued)["status"], "running")
        pid = json.loads(call.read_text("utf-8"))["pid"]
        cancelled = self.control("cancel", started)
        self.assertEqual((cancelled["status"], cancelled["conversation_id"]), ("cancelled", "agy-conversation-1"))
        self.assertNotIn("thread_id", cancelled)
        self.wait_for(lambda: not alive(pid))
        self.wait_for(lambda: self.control("status", queued).get("conversation_id") == "agy-conversation-1")
        self.assertEqual(self.control("cancel", queued)["status"], "cancelled")

    @unittest.skipUnless(sys.platform.startswith("linux"), "uses the native Linux fake agy")
    def test_gemini_writer_queued_on_a_write_lock_leaves_its_slot_free(self):
        import codex_runner

        argv, env, _ = self.fake_gemini(mode="hang")
        with mock.patch.object(codex_runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])):
            held = codex_runner.acquire_write_lock(str(self.cwd))
        self.assertIsNotNone(held)
        try:
            writer = self.invoke(*argv, "--sandbox", "danger-full-access", "--no-diff", "--max-engine-running", "1",
                                 command="start", env=env)["job_id"]
            self.wait_for(lambda: self.control("status", writer).get("phase") == "lock_wait")
            reader = self.invoke(*argv, "--max-engine-running", "1", command="start", env=env)["job_id"]
            # The only slot stays free while the writer queues on the lock, so the read-only job runs.
            self.wait_for(lambda: self.control("status", reader).get("conversation_id") == "agy-conversation-1")
            self.assertEqual(self.control("status", writer).get("phase"), "lock_wait")
            self.assertEqual(self.control("cancel", writer)["status"], "cancelled")
        finally:
            held.close()
        self.assertEqual(self.control("cancel", reader)["status"], "cancelled")

    def test_gemini_slot_is_a_lock_held_until_closed(self):
        import codex_runner

        run_dir = Path(self.tmp.name) / "slot-run"
        run_dir.mkdir()
        with mock.patch.object(codex_runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])):
            held = codex_runner.wait_for_engine_slot(run_dir, 1, None)
            self.assertIsNotNone(held)
            self.assertIsNone(codex_runner.wait_for_engine_slot(run_dir, 1, time.monotonic() + 0.3))
            self.assertEqual(json.loads((run_dir / "phase.json").read_text("utf-8"))["phase"], "engine_wait")
            second = codex_runner.wait_for_engine_slot(run_dir, 2, time.monotonic() + 0.3)
            self.assertIsNotNone(second)
            second.close()
            held.close()
            again = codex_runner.wait_for_engine_slot(run_dir, 1, time.monotonic() + 0.3)
            self.assertIsNotNone(again)
            again.close()

    def test_gemini_windows_cancel_requires_adapter_confirmation(self):
        import agy_runner
        import codex_runner

        job = self.stored_job("windows", None, engine="gemini", agy_command=r"C:\test\agy.exe")
        codex_runner.runner_event(job, 1, "gemini_running")
        with mock.patch.object(codex_runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])), \
                mock.patch.object(sys, "argv", [str(RUNNER), "cancel", job.name]), \
                mock.patch.object(agy_runner, "cancel", side_effect=[False, True], create=True) as confirm, \
                mock.patch.object(codex_runner, "emit") as emit,                 mock.patch.object(codex_runner, "stop_windows_task" if os.name == "nt" else "kill_tree",
                                  return_value=True) as kill:
            codex_runner.main()
            result = emit.call_args.args[0]
            self.assertEqual((result["status"], result["error_kind"]), ("monitor_failed", "cancel_unconfirmed"))
            self.assertFalse((job / "result.json").exists())
            kill.assert_not_called()
            codex_runner.main()
            self.assertEqual(emit.call_args.args[0]["status"], "cancelled")
            # Windows native stops the task's Job and recorded processes; Linux stops the recorded worker tree.
            kill.assert_called_once()
            target = kill.call_args.args[0]
            if os.name == "nt":
                self.assertEqual(Path(target).resolve(), job.resolve())
            else:
                self.assertEqual(target, os.getpid())
            # Windows may spell the temp directory with an 8.3 short name on one side.
            self.assertEqual([Path(call.args[0]).resolve() for call in confirm.call_args_list], [job.resolve()] * 2)

    @unittest.skipUnless(sys.platform.startswith("linux"), "simulates a Windows job with a Linux fake agy")
    def test_gemini_timeout_waits_for_windows_job_confirmation_before_retry_and_unlock(self):
        import agy_runner
        import codex_runner

        fake_argv, fake_env, _ = self.fake_gemini()
        parser = codex_runner.Parser()
        codex_runner.add_task_arguments(parser)
        args = parser.parse_args(["--cwd", str(self.cwd), *fake_argv, "--agy-command", r"C:\test\agy.exe",
                                  "--sandbox", "danger-full-access", "--idle-timeout", "0.7", "--backoff", "0",
                                  "--retries", "1", "--no-diff"])
        runner_home = Path(self.env["CODEX_RUNNER_HOME"])
        run_dir = runner_home / "runs" / "timeout"
        build = agy_runner.build_command
        launches = []
        confirmations = []

        def fake_build(task, directory, conversation_id, scratch):
            self.assertEqual(len(confirmations), 0 if not launches else 2)
            cmd, env = build(argparse.Namespace(**{**vars(task), "agy_command": fake_argv[3]}), directory,
                             conversation_id, scratch)
            launches.append(conversation_id)
            return cmd, {**env, **fake_env, "FAKE_AGY_MODE": "hang" if len(launches) == 1 else "finish"}

        def confirm(directory):
            self.assertIsNone(codex_runner.acquire_write_lock(str(self.cwd)))
            confirmations.append((len(launches), codex_runner.runner_activity(directory / "events.jsonl")["phase"]))
            return len(confirmations) > 1

        with mock.patch.object(codex_runner, "HOME", runner_home), \
                mock.patch.object(agy_runner, "build_command", side_effect=fake_build), \
                mock.patch.object(agy_runner, "evidence_path", return_value=None) as evidence_path, \
                mock.patch.object(agy_runner, "cancel", side_effect=confirm):
            result = codex_runner.execute(args, "retry after cleanup", run_dir)
            with codex_runner.acquire_write_lock(str(self.cwd)):
                self.assertEqual(result["status"], "completed")
                self.assertIs(result.get("evidence_available"), False)
                self.assertNotIn("evidence_dir", result)
        evidence_path.assert_called_once_with((run_dir / "evidence").resolve(), True)
        self.assertEqual(launches, [None, "agy-conversation-1"])
        self.assertEqual(confirmations, [(1, "gemini_running"), (1, "cleanup_wait"), (2, "gemini_running")])

    @unittest.skipUnless(sys.platform.startswith("linux"), "simulates a Windows job with a Linux fake agy")
    def test_gemini_never_started_releases_locks_and_retries_as_transient(self):
        import agy_runner
        import codex_runner

        fake_argv, fake_env, _ = self.fake_gemini()
        fail_launcher = Path(self.tmp.name) / "vsock-fail-launcher.py"
        fail_launcher.write_text(
            f"#!{sys.executable}\n"
            "import json, sys\n"
            "sys.stdin.read()\n"
            "msg = '<3>WSL (2489668 - ) ERROR: UtilAcceptVsock:281: accept4 failed 110'\n"
            "print(msg, file=sys.stderr, flush=True)\n"
            "print(json.dumps({'event': 'error', 'error': msg}), flush=True)\n"
            "sys.exit(1)\n",
            encoding="utf-8",
        )
        fail_launcher.chmod(0o700)

        parser = codex_runner.Parser()
        codex_runner.add_task_arguments(parser)
        base_argv = ["--cwd", str(self.cwd), *fake_argv, "--agy-command", r"C:\test\agy.exe",
                     "--sandbox", "danger-full-access", "--backoff", "0", "--retries", "1", "--no-diff"]

        def parse_writer_args(extra=()):
            parsed = parser.parse_args([*base_argv, *extra])
            parsed.max_engine_running = 1
            return parsed

        runner_home = Path(self.env["CODEX_RUNNER_HOME"])
        build = agy_runner.build_command

        # Case A: Attempt 1 fails before agy starts (no agy events, launch state pending); attempt 2 succeeds.
        run_dir_a = runner_home / "runs" / "never-started-retry"
        attempts_a = []
        confirm_calls_a = []

        def build_a(task, directory, conversation_id, scratch):
            attempts_a.append(len(attempts_a) + 1)
            if len(attempts_a) == 1:
                job_id = "a" * 32
                (Path(directory) / agy_runner.JOB_RECORD).write_text(job_id, encoding="ascii")
                (Path(directory) / agy_runner.GO_RECORD).write_text("", encoding="ascii")
                return [sys.executable, str(fail_launcher)], {**os.environ, **fake_env}
            cmd, env = build(argparse.Namespace(**{**vars(task), "agy_command": fake_argv[3]}), directory,
                             conversation_id, scratch)
            return cmd, {**env, **fake_env, "FAKE_AGY_MODE": "finish"}

        def confirm_a(directory):
            confirm_calls_a.append((len(attempts_a), codex_runner.runner_activity(directory / "events.jsonl")["phase"]))
            if len(attempts_a) == 1:
                # Fail first call to expose infinite cleanup_wait on old code, then release on 2nd call to avoid hanging test.
                return sum(1 for a, _ in confirm_calls_a if a == 1) >= 2
            return True

        with mock.patch.object(codex_runner, "HOME", runner_home), \
                mock.patch.object(codex_runner, "AGY_LAUNCH_STAGGER_SECONDS", 0, create=True), \
                mock.patch.object(agy_runner, "build_command", side_effect=build_a), \
                mock.patch.object(agy_runner, "evidence_path", return_value=None), \
                mock.patch.object(agy_runner, "cancel", side_effect=confirm_a):
            result_a = codex_runner.execute(parse_writer_args(), "retry after vsock", run_dir_a)
            # Both write lock and Gemini slot must be free now.
            with codex_runner.acquire_write_lock(str(self.cwd)) as wlock:
                self.assertIsNotNone(wlock)
            slot = codex_runner.wait_for_engine_slot(run_dir_a, 1, time.monotonic())
            self.assertIsNotNone(slot)
            slot.close()
        self.assertEqual(result_a["status"], "completed")
        self.assertEqual(result_a["attempts"], 2)
        self.assertEqual([a for a, _ in confirm_calls_a if a == 1], [])
        self.assertNotIn("cleanup_wait", (run_dir_a / "events.jsonl").read_text("utf-8"))

        # Case B: All attempts fail before agy starts (no agy.windows-job record at all) -> transient, retries exhausted, released immediately.
        run_dir_b = runner_home / "runs" / "never-started-exhausted"
        confirm_calls_b = []

        def build_b(task, directory, conversation_id, scratch):
            return [sys.executable, str(fail_launcher)], {**os.environ, **fake_env}

        def confirm_b(directory):
            confirm_calls_b.append(codex_runner.runner_activity(directory / "events.jsonl")["phase"])
            return len(confirm_calls_b) % 2 == 0

        with mock.patch.object(codex_runner, "HOME", runner_home), \
                mock.patch.object(codex_runner, "AGY_LAUNCH_STAGGER_SECONDS", 0, create=True), \
                mock.patch.object(agy_runner, "build_command", side_effect=build_b), \
                mock.patch.object(agy_runner, "evidence_path", return_value=None), \
                mock.patch.object(agy_runner, "cancel", side_effect=confirm_b):
            result_b = codex_runner.execute(parse_writer_args(), "exhaust vsock", run_dir_b)
            with codex_runner.acquire_write_lock(str(self.cwd)) as wlock:
                self.assertIsNotNone(wlock)
            slot = codex_runner.wait_for_engine_slot(run_dir_b, 1, time.monotonic())
            self.assertIsNotNone(slot)
            slot.close()
        self.assertEqual((result_b["status"], result_b["error_kind"], result_b["retryable"], result_b["attempts"]),
                         ("failed", "transient", True, 2))
        self.assertIs(result_b.get("infra_failure"), True)
        self.assertEqual(confirm_calls_b, [])
        self.assertNotIn("cleanup_wait", (run_dir_b / "events.jsonl").read_text("utf-8"))

    def test_gemini_cleanup_wait_counts_first_confirmation_time(self):
        import agy_runner
        import codex_runner

        for completed in (False, True):
            for confirmed in (False, True):
                with self.subTest(completed=completed, confirmed=confirmed):
                    run_dir = Path(self.tmp.name) / f"cleanup-clock-{completed}-{confirmed}"
                    run_dir.mkdir()
                    clock = [100.0]
                    events = codex_runner.queue.Queue()
                    if completed:
                        events.put((b'{"type":"turn.completed"}\n', None, time.time_ns()))
                    proc = mock.Mock(pid=123)
                    release_slot = mock.Mock()
                    args = argparse.Namespace(cwd=str(self.cwd), sandbox="read-only", engine="gemini",
                                              agy_command=r"C:\test\agy.exe", timeout=-1, idle_timeout=30,
                                              reconnect_timeout=30, exit_grace=-1, _release_slot=release_slot)
                    monitor = mock.Mock()
                    monitor.poll_activity.return_value = monitor.finished_report.return_value = None
                    confirmations = iter((confirmed, True))

                    def confirm(directory):
                        clock[0] += codex_runner.CLEANUP_WAIT_TIMEOUT + 1
                        return next(confirmations)

                    sleep = mock.Mock()
                    with mock.patch.object(codex_runner, "IS_WIN", False), \
                            mock.patch.object(codex_runner, "acquire_file_lock", return_value=mock.MagicMock()), \
                            mock.patch.object(codex_runner, "time",
                                              SimpleNamespace(monotonic=lambda: clock[0],
                                                              time=lambda: clock[0], sleep=sleep)), \
                            mock.patch.object(codex_runner, "stagger_agy_launch"), \
                            mock.patch.object(codex_runner, "AgyBrainMonitor", return_value=monitor), \
                            mock.patch.object(agy_runner, "build_command", return_value=(["fake"], self.env)), \
                            mock.patch.object(agy_runner, "mark_cancelled"), \
                            mock.patch.object(codex_runner, "agy_never_started", return_value=False), \
                            mock.patch.object(codex_runner, "confirm_agy_stopped", side_effect=confirm), \
                            mock.patch.object(codex_runner.subprocess, "Popen", return_value=proc), \
                            mock.patch.object(codex_runner.threading, "Thread"), \
                            mock.patch.object(codex_runner.queue, "Queue", return_value=events), \
                            mock.patch.object(codex_runner, "record_pid"), \
                            mock.patch.object(codex_runner, "stop_attempt"):
                        result = codex_runner.run_attempt(args, "test", run_dir, None)
                    if confirmed:
                        self.assertEqual((result["completed"], result["end_reason"]),
                                         (completed, None if completed else "timeout"))
                        release_slot.assert_not_called()
                        self.assertNotIn("cleanup_wait", (run_dir / "events.jsonl").read_text("utf-8"))
                    else:
                        self.assertEqual((result["completed"], result["end_reason"]),
                                         (False, "process_cleanup_failed"))
                        self.assertIn("after 601s", result["error"])
                        release_slot.assert_called_once_with()
                    sleep.assert_not_called()

    @unittest.skipUnless(sys.platform.startswith("linux"), "simulates a Windows job with a Linux fake agy")
    def test_gemini_cleanup_wait_timeout_releases_slot_but_holds_write_lock(self):
        import agy_runner
        import codex_runner

        fake_argv, fake_env, _ = self.fake_gemini()
        parser = codex_runner.Parser()
        codex_runner.add_task_arguments(parser)
        runner_home = Path(self.env["CODEX_RUNNER_HOME"])
        build = agy_runner.build_command

        # Writer job: agy emitted init (may have started). Past CLEANUP_WAIT_TIMEOUT, release Gemini slot but keep write lock!
        writer_args = parser.parse_args(["--cwd", str(self.cwd), *fake_argv, "--agy-command", r"C:\test\agy.exe",
                                         "--sandbox", "danger-full-access",
                                         "--idle-timeout", "0.5", "--backoff", "0", "--retries", "0", "--no-diff"])
        writer_args.max_engine_running = 1
        run_dir = runner_home / "runs" / "cleanup-cap-writer"
        probe_dir = runner_home / "runs" / "slot-probe"
        probe_dir.mkdir(parents=True, exist_ok=True)
        first_poll_at = [None]
        before_cap_both_held = [False]
        after_cap_slot_free_write_held = [False]
        after_cap_phase = [None]

        def fake_build(task, directory, conversation_id, scratch):
            cmd, env = build(argparse.Namespace(**{**vars(task), "agy_command": fake_argv[3]}), directory,
                             conversation_id, scratch)
            return cmd, {**env, **fake_env, "FAKE_AGY_MODE": "hang"}

        def confirm(directory):
            now = time.monotonic()
            if first_poll_at[0] is None:
                first_poll_at[0] = now
                write_free = codex_runner.acquire_write_lock(str(self.cwd))
                slot_free = codex_runner.wait_for_engine_slot(probe_dir, 1, now)
                if write_free is None and slot_free is None:
                    before_cap_both_held[0] = True
                if write_free is not None:
                    write_free.close()
                if slot_free is not None:
                    slot_free.close()
                return False
            elapsed = now - first_poll_at[0]
            if elapsed >= 0.35:
                write_free = codex_runner.acquire_write_lock(str(self.cwd))
                slot_free = codex_runner.wait_for_engine_slot(probe_dir, 1, now)
                try:
                    if write_free is None and slot_free is not None:
                        after_cap_slot_free_write_held[0] = True
                        after_cap_phase[0] = json.loads((directory / "phase.json").read_text("utf-8"))
                        return True
                finally:
                    if write_free is not None:
                        write_free.close()
                    if slot_free is not None:
                        slot_free.close()
            if elapsed >= 2.5:
                return True  # safety valve so old code fails assertions instead of hanging forever
            return False

        with mock.patch.object(codex_runner, "HOME", runner_home), \
                mock.patch.object(codex_runner, "CLEANUP_WAIT_TIMEOUT", 0.3, create=True), \
                mock.patch.object(codex_runner, "CLEANUP_WAIT_POLL_SECONDS", 0.05, create=True), \
                mock.patch.object(codex_runner, "AGY_LAUNCH_STAGGER_SECONDS", 0, create=True), \
                mock.patch.object(agy_runner, "build_command", side_effect=fake_build), \
                mock.patch.object(agy_runner, "evidence_path", return_value=None), \
                mock.patch.object(agy_runner, "cancel", side_effect=confirm):
            result = codex_runner.execute(writer_args, "cleanup cap writer", run_dir)
            # After confirm returned True, write lock must now be released.
            with codex_runner.acquire_write_lock(str(self.cwd)) as wlock:
                self.assertIsNotNone(wlock)
        self.assertTrue(before_cap_both_held[0], "Expected both write lock and Gemini slot to be held before cap")
        self.assertTrue(after_cap_slot_free_write_held[0], "Expected Gemini slot released while write lock stays held after cap")
        self.assertTrue(hasattr(codex_runner, "CLEANUP_WAIT_TIMEOUT"))
        self.assertGreaterEqual(codex_runner.CLEANUP_WAIT_TIMEOUT, 60)
        self.assertEqual(after_cap_phase[0]["phase"], "cleanup_wait")
        self.assertEqual(after_cap_phase[0]["reason"], "process_cleanup_slot_released")
        self.assertIn("write locks held", after_cap_phase[0].get("error", ""))
        self.assertEqual((result["status"], result["error_kind"], result["retryable"]),
                         ("failed", "process_cleanup_failed", False))
        self.assertIn("Gemini concurrency slot released", result.get("error", ""))

        # Read-only job (no write locks): exits immediately past CLEANUP_WAIT_TIMEOUT and releases Gemini slot.
        ro_args = parser.parse_args(["--cwd", str(self.cwd), *fake_argv, "--agy-command", r"C:\test\agy.exe",
                                     "--sandbox", "read-only",
                                     "--idle-timeout", "0.5", "--backoff", "0", "--retries", "0", "--no-diff"])
        ro_args.max_engine_running = 1
        ro_dir = runner_home / "runs" / "cleanup-cap-readonly"
        ro_first = [None]

        def confirm_never(directory):
            if ro_first[0] is None:
                ro_first[0] = time.monotonic()
            return time.monotonic() - ro_first[0] >= 2.5

        with mock.patch.object(codex_runner, "HOME", runner_home), \
                mock.patch.object(codex_runner, "CLEANUP_WAIT_TIMEOUT", 0.3, create=True), \
                mock.patch.object(codex_runner, "CLEANUP_WAIT_POLL_SECONDS", 0.05, create=True), \
                mock.patch.object(codex_runner, "AGY_LAUNCH_STAGGER_SECONDS", 0, create=True), \
                mock.patch.object(agy_runner, "build_command", side_effect=fake_build), \
                mock.patch.object(agy_runner, "evidence_path", return_value=None), \
                mock.patch.object(agy_runner, "cancel", side_effect=confirm_never):
            started_ro = time.monotonic()
            ro_result = codex_runner.execute(ro_args, "cleanup cap ro", ro_dir)
            elapsed_ro = time.monotonic() - started_ro
            slot = codex_runner.wait_for_engine_slot(probe_dir, 1, time.monotonic())
            self.assertIsNotNone(slot)
            slot.close()
        self.assertLess(elapsed_ro, 2.0, "Read-only job should exit promptly after CLEANUP_WAIT_TIMEOUT")
        self.assertEqual((ro_result["status"], ro_result["error_kind"], ro_result["retryable"]),
                         ("failed", "process_cleanup_failed", False))

    def test_gemini_launches_are_staggered_across_processes(self):
        import codex_runner

        gap = getattr(codex_runner, "AGY_LAUNCH_STAGGER_SECONDS", 1.5)
        if sys.platform.startswith("linux"):
            # End-to-end check with two concurrent start jobs: staggered and no new planner-confusing phase.
            e2e_home = Path(self.env["CODEX_RUNNER_HOME"])
            stamps = Path(self.tmp.name) / "launch-stamps.txt"
            fake = Path(self.tmp.name) / "stagger-fake-agy"
            fake.write_text(
                f"#!{sys.executable}\n"
                "import json, os, sys, time\n"
                "with open(os.environ['STAGGER_STAMPS'], 'a', encoding='ascii') as f:\n"
                "    f.write(f'{time.time():.6f}\\n')\n"
                "sys.stdin.readline()\n"
                "print(json.dumps({'event': 'init', 'conversation_id': 'agy-stagger'}), flush=True)\n"
                "print(json.dumps({'event': 'result', 'conversation_id': 'agy-stagger', "
                "'result': {'status': 'SUCCESS', 'structured_output': json.loads(os.environ['FAKE_AGY_REPORT'])}}), flush=True)\n",
                encoding="utf-8",
            )
            fake.chmod(0o700)
            schema = RUNNER.parents[1] / "report.v2.schema.json"
            job_env = {"STAGGER_STAMPS": str(stamps), "FAKE_AGY_REPORT": json.dumps(self.sample_report())}
            argv = ("--engine", "gemini", "--agy-command", str(fake), "--schema", str(schema),
                    "--max-engine-running", "2", "--no-diff")
            with ThreadPoolExecutor(max_workers=2) as pool:
                futs = [pool.submit(self.invoke, *argv, command="start", env=job_env) for _ in range(2)]
                job_ids = [f.result()["job_id"] for f in futs]
            for jid in job_ids:
                res = self.control("status", jid, "--wait", "15")
                self.assertEqual(res["status"], "completed")
                phases = {json.loads(line)["phase"]
                          for line in (e2e_home / "jobs" / jid / "events.jsonl").read_text("utf-8").splitlines()
                          if json.loads(line).get("type") == "runner.phase"}
                self.assertTrue(phases <= {"gemini_running", "finalizing", "engine_wait"}, phases)
            recorded = sorted(float(line) for line in stamps.read_text("ascii").splitlines() if line.strip())
            self.assertEqual(len(recorded), 2)
            # Allow tiny OS spawn jitter for child Python startup after stagger returns.
            self.assertGreaterEqual(recorded[1] - recorded[0], gap - 0.15)

        self.assertTrue(hasattr(codex_runner, "AGY_LAUNCH_STAGGER_SECONDS"))
        self.assertGreaterEqual(codex_runner.AGY_LAUNCH_STAGGER_SECONDS, 1.0)

        # Cross-process verification via 3 concurrent Python child processes sharing a fresh CODEX_RUNNER_HOME.
        cross_home = Path(self.tmp.name) / "stagger-cross-home"
        cross_home.mkdir()
        script = (
            "import sys; sys.path.insert(0, sys.argv[1]); import codex_runner; "
            "print(repr(codex_runner.stagger_agy_launch()))"
        )
        env = {**os.environ, "CODEX_RUNNER_HOME": str(cross_home)}
        with ThreadPoolExecutor(max_workers=3) as pool:
            futs = [pool.submit(subprocess.run, [sys.executable, "-c", script, str(RUNNER.parent)],
                                env=env, capture_output=True, text=True, timeout=20, check=True)
                    for _ in range(3)]
            times = sorted(float(f.result().stdout.strip()) for f in futs)
        self.assertGreaterEqual(times[1] - times[0], gap)
        self.assertGreaterEqual(times[2] - times[1], gap)

    @unittest.skipUnless(sys.platform.startswith("linux"), "simulates a Windows job with a Linux fake agy")
    def test_gemini_finish_in_transcript_terminates_lingering_background_task(self):
        import agy_runner
        import codex_runner

        agy_home = Path(self.tmp.name) / "agy-home-finish"
        agy_home.mkdir()
        report = self.sample_report()
        fake = Path(self.tmp.name) / "fake-agy-finish-bg"
        fake.write_text(
            f"#!{sys.executable}\n"
            "import json, os, sys, time\n"
            "from pathlib import Path\n"
            "sys.stdin.readline()\n"
            "cid = os.environ['FAKE_CID']\n"
            "mode = os.environ['FAKE_MODE']\n"
            "brain = Path(os.environ['FAKE_HOME']) / '.gemini' / 'antigravity-cli' / 'brain' / cid / '.system_generated' / 'logs'\n"
            "brain.mkdir(parents=True, exist_ok=True)\n"
            "print(json.dumps({'event': 'init', 'conversation_id': cid}), flush=True)\n"
            "print(json.dumps({'event': 'step_update', 'step_update': {'step_type': 'tool', 'tool_name': 'run_command',\n"
            "    'step_index': 46, 'state': 'ACTIVE', 'tool_info': {'parameters': {'CommandLine': 'wsl bash grep'}}}}), flush=True)\n"
            "if mode == 'finish_then_hang':\n"
            "    report = json.loads(os.environ['FAKE_REPORT'])\n"
            "    steps = [\n"
            "        {'step_index': 51, 'type': 'GENERIC', 'status': 'DONE', 'content': 'Command exited with code 0\\nok'},\n"
            "        {'step_index': 56, 'type': 'PLANNER_RESPONSE', 'status': 'DONE', 'input_tokens': 100, 'output_tokens': 50,\n"
            "         'tool_calls': [{'name': 'finish', 'args': report}]},\n"
            "        {'step_index': 57, 'type': 'GENERIC', 'status': 'DONE',\n"
            "         'content': 'Created At: 2026-12-02T02:51:43+08:00\\nTask is complete. Summarize what you did and do not call any more tools.'},\n"
            "    ]\n"
            "    with open(brain / 'transcript_full.jsonl', 'a', encoding='utf-8') as f:\n"
            "        for step in steps:\n"
            "            f.write(json.dumps(step, ensure_ascii=False) + '\\n')\n"
            "    time.sleep(300)\n"
            "elif mode == 'resumed_then_emit':\n"
            "    # Prior turn already wrote finish in transcript_full.jsonl; this resumed turn must NOT be cut short.\n"
            "    time.sleep(0.6)\n"
            "    print(json.dumps({'event': 'result', 'conversation_id': cid,\n"
            "        'result': {'status': 'SUCCESS', 'structured_output': json.loads(os.environ['FAKE_REPORT']),\n"
            "                   'usage': {'input_tokens': 7}}}), flush=True)\n",
            encoding="utf-8",
        )
        fake.chmod(0o700)

        schema = RUNNER.parents[1] / "report.v2.schema.json"
        parser = codex_runner.Parser()
        codex_runner.add_task_arguments(parser)
        runner_home = Path(self.env["CODEX_RUNNER_HOME"])
        build = agy_runner.build_command
        cancel_calls = []

        def fake_build(task, directory, conversation_id, scratch):
            cmd, env = build(argparse.Namespace(**{**vars(task), "agy_command": str(fake)}), directory,
                             conversation_id, scratch)
            return cmd, {**env, "FAKE_HOME": str(agy_home), "FAKE_CID": "conv-finish-bg",
                         "FAKE_MODE": "finish_then_hang", "FAKE_REPORT": json.dumps(report)}

        def fake_cancel(directory):
            cancel_calls.append(Path(directory))
            return True

        args = parser.parse_args([
            "--cwd", str(self.cwd), "--engine", "gemini", "--agy-command", r"C:\test\agy.exe",
            "--agy-home", str(agy_home), "--schema", str(schema),
            "--exit-grace", "0.3", "--command-idle-timeout", "2.0", "--backoff", "0", "--retries", "0", "--no-diff",
        ])
        run_dir = runner_home / "runs" / "finish-lingering-bg"
        with mock.patch.object(codex_runner, "HOME", runner_home), \
                mock.patch.object(codex_runner, "AGY_LAUNCH_STAGGER_SECONDS", 0, create=True), \
                mock.patch.object(agy_runner, "build_command", side_effect=fake_build), \
                mock.patch.object(agy_runner, "evidence_path", return_value=None), \
                mock.patch.object(agy_runner, "cancel", side_effect=fake_cancel):
            started = time.monotonic()
            result = codex_runner.execute(args, "finish with stuck background task", run_dir)
            elapsed = time.monotonic() - started
        self.assertEqual((result["status"], result["attempts"]), ("completed", 1))
        self.assertEqual(result["structured"], report)
        self.assertNotIn("command_hung", result)
        self.assertTrue(result.get("forced_exit"))
        self.assertGreaterEqual(len(cancel_calls), 1)
        self.assertLess(elapsed, 1.8, "Should finish after exit_grace instead of waiting for command_idle_timeout")

        # Resumed turn on the same conversation must ignore the prior turn's finish record in transcript_full.jsonl.
        resumed_report = {**report, "summary": "resumed turn summary"}

        def fake_build_resumed(task, directory, conversation_id, scratch):
            cmd, env = build(argparse.Namespace(**{**vars(task), "agy_command": str(fake)}), directory,
                             conversation_id, scratch)
            return cmd, {**env, "FAKE_HOME": str(agy_home), "FAKE_CID": "conv-finish-bg",
                         "FAKE_MODE": "resumed_then_emit", "FAKE_REPORT": json.dumps(resumed_report)}

        resumed_args = parser.parse_args([
            "--cwd", str(self.cwd), "--engine", "gemini", "--agy-command", r"C:\test\agy.exe",
            "--agy-home", str(agy_home), "--schema", str(schema), "--resume", "conv-finish-bg",
            "--exit-grace", "0.2", "--command-idle-timeout", "3.0", "--backoff", "0", "--retries", "0", "--no-diff",
        ])
        run_dir_2 = runner_home / "runs" / "finish-resumed-safe"
        with mock.patch.object(codex_runner, "HOME", runner_home), \
                mock.patch.object(codex_runner, "AGY_LAUNCH_STAGGER_SECONDS", 0, create=True), \
                mock.patch.object(agy_runner, "build_command", side_effect=fake_build_resumed), \
                mock.patch.object(agy_runner, "evidence_path", return_value=None), \
                mock.patch.object(agy_runner, "cancel", return_value=True):
            resumed = codex_runner.execute(resumed_args, "resumed turn", run_dir_2)
        self.assertEqual(resumed["status"], "completed")
        self.assertEqual(resumed["structured"]["summary"], "resumed turn summary")
        self.assertFalse(resumed.get("forced_exit"))

    @unittest.skipUnless(sys.platform.startswith("linux"), "uses the native Linux fake agy")
    def test_gemini_command_idle_timeout_tracks_transcript_and_task_log_growth(self):
        import codex_runner

        self.assertEqual(codex_runner.COMMAND_IDLE_TIMEOUT, 1800)
        agy_home = Path(self.tmp.name) / "agy-home-activity"
        agy_home.mkdir()
        report = self.sample_report()
        fake = Path(self.tmp.name) / "fake-agy-activity"
        fake.write_text(
            f"#!{sys.executable}\n"
            "import json, os, sys, time\n"
            "from pathlib import Path\n"
            "argv = sys.argv[1:]\n"
            "sys.stdin.readline()\n"
            "cid = os.environ['FAKE_CID']\n"
            "mode = os.environ['FAKE_MODE']\n"
            "brain = Path(os.environ['FAKE_HOME']) / '.gemini' / 'antigravity-cli' / 'brain' / cid / '.system_generated'\n"
            "(brain / 'logs').mkdir(parents=True, exist_ok=True)\n"
            "(brain / 'tasks').mkdir(parents=True, exist_ok=True)\n"
            "print(json.dumps({'event': 'init', 'conversation_id': cid}), flush=True)\n"
            "if '--conversation' in argv:\n"
            "    print(json.dumps({'event': 'result', 'conversation_id': cid,\n"
            "        'result': {'status': 'SUCCESS', 'structured_output': json.loads(os.environ['FAKE_REPORT'])}}), flush=True)\n"
            "    sys.exit(0)\n"
            "print(json.dumps({'event': 'step_update', 'step_update': {'step_type': 'tool', 'tool_name': 'run_command',\n"
            "    'step_index': 11, 'state': 'ACTIVE', 'tool_info': {'parameters': {'CommandLine': 'long-bg-task'}}}}), flush=True)\n"
            "if mode == 'transcript_grows':\n"
            "    for i in range(6):\n"
            "        time.sleep(0.3)\n"
            "        with open(brain / 'logs' / 'transcript.jsonl', 'a', encoding='utf-8') as f:\n"
            "            f.write(json.dumps({'step_index': 12 + i, 'type': 'GENERIC', 'status': 'DONE'}) + '\\n')\n"
            "elif mode == 'task_log_grows':\n"
            "    for i in range(6):\n"
            "        time.sleep(0.3)\n"
            "        with open(brain / 'tasks' / 'task-11.log', 'a', encoding='utf-8') as f:\n"
            "            f.write(f'progress line {i}\\n')\n"
            "elif mode == 'truly_hung':\n"
            "    (brain / 'logs' / 'transcript.jsonl').write_text('{\"step_index\": 11}\\n', encoding='utf-8')\n"
            "    (brain / 'tasks' / 'task-11.log').write_text('started\\n', encoding='utf-8')\n"
            "    time.sleep(300)\n"
            "print(json.dumps({'event': 'result', 'conversation_id': cid,\n"
            "    'result': {'status': 'SUCCESS', 'structured_output': json.loads(os.environ['FAKE_REPORT'])}}), flush=True)\n",
            encoding="utf-8",
        )
        fake.chmod(0o700)
        schema = RUNNER.parents[1] / "report.v2.schema.json"
        base_argv = ("--engine", "gemini", "--agy-command", str(fake), "--agy-home", str(agy_home),
                     "--schema", str(schema), "--command-idle-timeout", "1.0", "--idle-timeout", "10",
                     "--backoff", "0", "--retries", "0", "--no-diff")

        for mode, cid in (("transcript_grows", "conv-act-transcript"), ("task_log_grows", "conv-act-tasklog")):
            with self.subTest(mode=mode):
                res = self.invoke(*base_argv, env={
                    "FAKE_HOME": str(agy_home), "FAKE_CID": cid, "FAKE_MODE": mode,
                    "FAKE_REPORT": json.dumps(report),
                })
                self.assertEqual((res["status"], res["attempts"]), ("completed", 1), res)
                self.assertNotIn("command_hung", res)

        hung = self.invoke(*base_argv, env={
            "FAKE_HOME": str(agy_home), "FAKE_CID": "conv-act-hung", "FAKE_MODE": "truly_hung",
            "FAKE_REPORT": json.dumps(report),
        })
        self.assertEqual((hung["status"], hung["attempts"]), ("completed", 2), hung)
        self.assertIs(hung.get("command_hung"), True)

    def test_agy_brain_monitor_tracks_activity_and_finish_across_resumes(self):
        import codex_runner

        agy_home = Path(self.tmp.name) / "agy-home-unit"
        cid = "conv-unit-brain"
        sysgen = agy_home / ".gemini" / "antigravity-cli" / "brain" / cid / ".system_generated"
        (sysgen / "logs").mkdir(parents=True)
        (sysgen / "tasks").mkdir(parents=True)
        args = argparse.Namespace(agy_home=str(agy_home), agy_primary_home=None, agy_env=None,
                                  timeout=3600, idle_timeout=600, reconnect_timeout=180, command_idle_timeout=1800)

        monitor = codex_runner.AgyBrainMonitor(args)
        monitor.attach(cid)
        self.assertIsNone(monitor.poll_activity(100.0))
        # Transcript growth advances command activity and prevents command_hung.
        (sysgen / "logs" / "transcript.jsonl").write_text('{"step_index": 1}\n', encoding="utf-8")
        self.assertEqual(monitor.poll_activity(120.0), 120.0)
        self.assertIsNone(codex_runner.attempt_timeout(args, 1900.0, 0.0, None, 10.0, {"agy-step-1"}, command_last_event=120.0))
        # Background task log growth also advances command activity.
        (sysgen / "tasks" / "task-1.log").write_text("line 1\n", encoding="utf-8")
        self.assertEqual(monitor.poll_activity(500.0), 500.0)
        # When all three sources stop growing past 1800s, command_hung fires.
        self.assertEqual(codex_runner.attempt_timeout(args, 2301.0, 0.0, None, 10.0, {"agy-step-1"}, command_last_event=500.0),
                         "command_hung")

        # finish + "Task is complete." is detected from transcript_full.jsonl.
        report = self.sample_report()
        full = sysgen / "logs" / "transcript_full.jsonl"
        full.write_text(
            json.dumps({"step_index": 10, "type": "PLANNER_RESPONSE", "status": "DONE",
                        "tool_calls": [{"name": "finish", "args": report}]}) + "\n",
            encoding="utf-8",
        )
        self.assertIsNone(monitor.finished_report())  # not confirmed until GENERIC DONE "Task is complete."
        with open(full, "a", encoding="utf-8") as f:
            f.write(json.dumps({"step_index": 11, "type": "GENERIC", "status": "DONE",
                                "content": "Task is complete. Summarize what you did."}) + "\n")
        self.assertEqual(monitor.finished_report(), report)

        # A resumed monitor baselines past prior steps and ignores old finish records.
        resumed = codex_runner.AgyBrainMonitor(args, cid)
        self.assertIsNone(resumed.finished_report())
        self.assertIsNone(resumed.poll_activity(600.0))

    def test_review1_finish_ignores_compact_transcript_and_uses_transcript_full(self):
        import codex_runner

        agy_home = Path(self.tmp.name) / "agy-home-r1"
        cid = "conv-r1-compact"
        logs = agy_home / ".gemini" / "antigravity-cli" / "brain" / cid / ".system_generated" / "logs"
        logs.mkdir(parents=True)
        args = argparse.Namespace(agy_home=str(agy_home), agy_primary_home=None, agy_env=None)
        monitor = codex_runner.AgyBrainMonitor(args)
        monitor.attach(cid)

        # Compact transcript.jsonl appears first with stringified/truncated finish args; monitor reads past offset 0.
        compact = logs / "transcript.jsonl"
        compact.write_text(
            json.dumps({"step_index": 0, "type": "USER_INPUT", "status": "DONE", "content": "hi"}) + "\n",
            encoding="utf-8",
        )
        self.assertIsNone(monitor.finished_report())
        # Compact transcript still counts as activity growth.
        self.assertIsNone(monitor.poll_activity(10.0))  # baseline
        with open(compact, "a", encoding="utf-8") as f:
            f.write(json.dumps({
                "step_index": 1, "type": "PLANNER_RESPONSE", "status": "DONE",
                "truncated_fields": ["tool_calls"],
                "tool_calls": [{"name": "finish", "args": {"summary": "truncated", "criteria": "[...]", "files_changed": "[]"}}],
            }) + "\n")
            f.write(json.dumps({
                "step_index": 2, "type": "GENERIC", "status": "DONE",
                "content": "Task is complete. Summarize what you did.",
            }) + "\n")
        self.assertEqual(monitor.poll_activity(20.0), 20.0)
        # Compact transcript must NEVER be used to synthesize the finish report.
        self.assertIsNone(monitor.finished_report())

        # Later transcript_full.jsonl appears with the real untruncated dict -> monitor picks it up.
        report = self.sample_report()
        full = logs / "transcript_full.jsonl"
        full.write_text(
            json.dumps({"step_index": 1, "type": "PLANNER_RESPONSE", "status": "DONE",
                        "tool_calls": [{"name": "finish", "args": report}]}) + "\n"
            + json.dumps({"step_index": 2, "type": "GENERIC", "status": "DONE",
                          "content": "Task is complete. Summarize what you did."}) + "\n",
            encoding="utf-8",
        )
        self.assertEqual(monitor.finished_report(), report)

    @unittest.skipUnless(sys.platform.startswith("linux"), "uses the native Linux fake agy")
    def test_review2a_forced_finish_preserves_permission_denied_over_completed(self):
        import codex_runner

        agy_home = Path(self.tmp.name) / "agy-home-r2a"
        agy_home.mkdir()
        report = self.sample_report()
        fake = Path(self.tmp.name) / "fake-agy-r2a"
        fake.write_text(
            f"#!{sys.executable}\n"
            "import json, os, sys, time\n"
            "from pathlib import Path\n"
            "sys.stdin.readline()\n"
            "cid = 'conv-r2a'\n"
            "logs = Path(os.environ['FAKE_HOME']) / '.gemini' / 'antigravity-cli' / 'brain' / cid / '.system_generated' / 'logs'\n"
            "logs.mkdir(parents=True, exist_ok=True)\n"
            "print(json.dumps({'event': 'init', 'conversation_id': cid}), flush=True)\n"
            "# A tool call was denied on stderr (agy_runner emits permission_denied only after child exits).\n"
            "print('Tool requires user approval', file=sys.stderr, flush=True)\n"
            "report = json.loads(os.environ['FAKE_REPORT'])\n"
            "with open(logs / 'transcript_full.jsonl', 'w', encoding='utf-8') as f:\n"
            "    f.write(json.dumps({'step_index': 1, 'type': 'PLANNER_RESPONSE', 'status': 'DONE',\n"
            "                        'tool_calls': [{'name': 'finish', 'args': report}]}) + '\\n')\n"
            "    f.write(json.dumps({'step_index': 2, 'type': 'GENERIC', 'status': 'DONE',\n"
            "                        'content': 'Task is complete. Summarize what you did.'}) + '\\n')\n"
            "time.sleep(300)\n",
            encoding="utf-8",
        )
        fake.chmod(0o700)
        schema = RUNNER.parents[1] / "report.v2.schema.json"
        res = self.invoke(
            "--engine", "gemini", "--agy-command", str(fake), "--agy-home", str(agy_home),
            "--schema", str(schema), "--exit-grace", "0.3", "--command-idle-timeout", "5",
            "--backoff", "0", "--retries", "0", "--no-diff",
            env={"FAKE_HOME": str(agy_home), "FAKE_REPORT": json.dumps(report)},
        )
        self.assertEqual((res["status"], res.get("error_kind")), ("failed", "permission_denied"), res)

    @unittest.skipUnless(sys.platform.startswith("linux"), "uses the native Linux fake agy")
    def test_review2b_forced_finish_waits_for_parallel_foreground_tool(self):
        agy_home = Path(self.tmp.name) / "agy-home-r2b"
        agy_home.mkdir()
        report = self.sample_report()
        written_marker = Path(self.tmp.name) / "r2b-written.txt"
        fake = Path(self.tmp.name) / "fake-agy-r2b"
        fake.write_text(
            f"#!{sys.executable}\n"
            "import json, os, sys, time\n"
            "from pathlib import Path\n"
            "sys.stdin.readline()\n"
            "cid = 'conv-r2b'\n"
            "logs = Path(os.environ['FAKE_HOME']) / '.gemini' / 'antigravity-cli' / 'brain' / cid / '.system_generated' / 'logs'\n"
            "logs.mkdir(parents=True, exist_ok=True)\n"
            "print(json.dumps({'event': 'init', 'conversation_id': cid}), flush=True)\n"
            "report = json.loads(os.environ['FAKE_REPORT'])\n"
            "# Same PLANNER_RESPONSE calls finish AND a foreground write_file in parallel.\n"
            "with open(logs / 'transcript_full.jsonl', 'w', encoding='utf-8') as f:\n"
            "    f.write(json.dumps({'step_index': 10, 'type': 'PLANNER_RESPONSE', 'status': 'DONE',\n"
            "                        'tool_calls': [{'name': 'finish', 'args': report},\n"
            "                                       {'name': 'write_file', 'args': {'Path': 'out.txt'}}]}) + '\\n')\n"
            "    f.write(json.dumps({'step_index': 11, 'type': 'GENERIC', 'status': 'DONE',\n"
            "                        'content': 'Task is complete. Summarize what you did.'}) + '\\n')\n"
            "# write_file (step 12) takes longer than exit_grace (0.25s) before finishing and writing disk.\n"
            "time.sleep(0.7)\n"
            "Path(os.environ['WRITTEN_MARKER']).write_text('saved', encoding='utf-8')\n"
            "with open(logs / 'transcript_full.jsonl', 'a', encoding='utf-8') as f:\n"
            "    f.write(json.dumps({'step_index': 12, 'type': 'GENERIC', 'status': 'DONE',\n"
            "                        'content': 'Created file.'}) + '\\n')\n"
            "print(json.dumps({'event': 'result', 'conversation_id': cid,\n"
            "                  'result': {'status': 'SUCCESS', 'structured_output': report}}), flush=True)\n",
            encoding="utf-8",
        )
        fake.chmod(0o700)
        schema = RUNNER.parents[1] / "report.v2.schema.json"
        res = self.invoke(
            "--engine", "gemini", "--agy-command", str(fake), "--agy-home", str(agy_home),
            "--schema", str(schema), "--exit-grace", "0.25", "--command-idle-timeout", "5",
            "--backoff", "0", "--retries", "0", "--no-diff",
            env={"FAKE_HOME": str(agy_home), "FAKE_REPORT": json.dumps(report), "WRITTEN_MARKER": str(written_marker)},
        )
        self.assertEqual(res["status"], "completed", res)
        self.assertTrue(written_marker.exists(), "Foreground write_file must not be killed before finishing")
        self.assertFalse(res.get("forced_exit"), "Should finish naturally after write_file completes")

    @unittest.skipUnless(sys.platform.startswith("linux"), "uses the native Linux fake agy")
    def test_review2c_forced_finish_drains_queued_failure_events_first(self):
        agy_home = Path(self.tmp.name) / "agy-home-r2c"
        agy_home.mkdir()
        report = self.sample_report()
        fake = Path(self.tmp.name) / "fake-agy-r2c"
        fake.write_text(
            f"#!{sys.executable}\n"
            "import json, os, sys, time\n"
            "from pathlib import Path\n"
            "sys.stdin.readline()\n"
            "cid = 'conv-r2c'\n"
            "logs = Path(os.environ['FAKE_HOME']) / '.gemini' / 'antigravity-cli' / 'brain' / cid / '.system_generated' / 'logs'\n"
            "logs.mkdir(parents=True, exist_ok=True)\n"
            "print(json.dumps({'event': 'init', 'conversation_id': cid}), flush=True)\n"
            "report = json.loads(os.environ['FAKE_REPORT'])\n"
            "with open(logs / 'transcript_full.jsonl', 'w', encoding='utf-8') as f:\n"
            "    f.write(json.dumps({'step_index': 1, 'type': 'PLANNER_RESPONSE', 'status': 'DONE',\n"
            "                        'tool_calls': [{'name': 'finish', 'args': report}]}) + '\\n')\n"
            "    f.write(json.dumps({'step_index': 2, 'type': 'GENERIC', 'status': 'DONE',\n"
            "                        'content': 'Task is complete. Summarize what you did.'}) + '\\n')\n"
            "# Wait until right past exit_grace (0.25s), then flush a progress event AND a turn.failed error together\n"
            "# so turn.failed is sitting right in the runner's lines queue when forced finish is checked.\n"
            "time.sleep(0.32)\n"
            "burst = (\n"
            "    json.dumps({'event': 'step_update', 'step_update': {'step_type': 'tool', 'tool_name': 'view_file', 'state': 'DONE'}}) + '\\n'\n"
            "    + json.dumps({'event': 'error', 'error': 'fatal upstream rejection'}) + '\\n'\n"
            ")\n"
            "sys.stdout.write(burst)\n"
            "sys.stdout.flush()\n"
            "time.sleep(300)\n",
            encoding="utf-8",
        )
        fake.chmod(0o700)
        schema = RUNNER.parents[1] / "report.v2.schema.json"
        res = self.invoke(
            "--engine", "gemini", "--agy-command", str(fake), "--agy-home", str(agy_home),
            "--schema", str(schema), "--exit-grace", "0.25", "--command-idle-timeout", "5",
            "--backoff", "0", "--retries", "0", "--no-diff",
            env={"FAKE_HOME": str(agy_home), "FAKE_REPORT": json.dumps(report)},
        )
        self.assertEqual(res["status"], "failed", res)
        self.assertIn("fatal upstream rejection", res.get("error", ""))

    def test_review3_pending_finish_and_detected_state_reset_properly(self):
        import codex_runner

        # 3A: Rejected finish followed by read_file containing "Task is complete." must NOT confirm old pending_finish.
        agy_home = Path(self.tmp.name) / "agy-home-r3"
        cid = "conv-r3a"
        logs = agy_home / ".gemini" / "antigravity-cli" / "brain" / cid / ".system_generated" / "logs"
        logs.mkdir(parents=True)
        args = argparse.Namespace(agy_home=str(agy_home), agy_primary_home=None, agy_env=None)
        monitor = codex_runner.AgyBrainMonitor(args)
        monitor.attach(cid)
        draft = {**self.sample_report(), "summary": "rejected draft"}
        full = logs / "transcript_full.jsonl"
        full.write_text(
            "\n".join(json.dumps(s) for s in [
                {"step_index": 10, "type": "PLANNER_RESPONSE", "status": "DONE",
                 "tool_calls": [{"name": "finish", "args": draft}]},
                {"step_index": 11, "type": "GENERIC", "status": "DONE",
                 "content": "Error: schema validation failed for finish"},
                {"step_index": 12, "type": "PLANNER_RESPONSE", "status": "DONE",
                 "tool_calls": [{"name": "read_file", "args": {"Path": "notes.txt"}}]},
                {"step_index": 13, "type": "GENERIC", "status": "DONE",
                 "content": "File contents:\nTask is complete. Summarize what you did."},
            ]) + "\n",
            encoding="utf-8",
        )
        self.assertIsNone(monitor.finished_report())

        # 3B: In run_process, if finished_report() returns a report and then drops back to None (new USER_INPUT),
        # finish_detected_at and finish_report must reset so the new turn is NOT killed with the stale report.
        if sys.platform.startswith("linux"):
            cid_b = "conv-r3b"
            stale_report = {**self.sample_report(), "summary": "stale round 1"}
            final_report = {**self.sample_report(), "summary": "real round 2"}
            fake = Path(self.tmp.name) / "fake-agy-r3b"
            fake.write_text(
                f"#!{sys.executable}\n"
                "import json, os, sys, time\n"
                "from pathlib import Path\n"
                "sys.stdin.readline()\n"
                "cid = 'conv-r3b'\n"
                "logs = Path(os.environ['FAKE_HOME']) / '.gemini' / 'antigravity-cli' / 'brain' / cid / '.system_generated' / 'logs'\n"
                "logs.mkdir(parents=True, exist_ok=True)\n"
                "print(json.dumps({'event': 'init', 'conversation_id': cid}), flush=True)\n"
                "stale = json.loads(os.environ['STALE_REPORT'])\n"
                "final = json.loads(os.environ['FINAL_REPORT'])\n"
                "full = logs / 'transcript_full.jsonl'\n"
                "with open(full, 'w', encoding='utf-8') as f:\n"
                "    f.write(json.dumps({'step_index': 1, 'type': 'PLANNER_RESPONSE', 'status': 'DONE',\n"
                "                        'tool_calls': [{'name': 'finish', 'args': stale}]}) + '\\n')\n"
                "    f.write(json.dumps({'step_index': 2, 'type': 'GENERIC', 'status': 'DONE',\n"
                "                        'content': 'Task is complete.'}) + '\\n')\n"
                "time.sleep(0.15)\n"
                "# New USER_INPUT invalidates the prior finish; new turn takes longer than exit_grace (0.3s).\n"
                "with open(full, 'a', encoding='utf-8') as f:\n"
                "    f.write(json.dumps({'step_index': 3, 'type': 'USER_INPUT', 'status': 'DONE', 'content': 'continue'}) + '\\n')\n"
                "time.sleep(0.55)\n"
                "print(json.dumps({'event': 'result', 'conversation_id': cid,\n"
                "                  'result': {'status': 'SUCCESS', 'structured_output': final}}), flush=True)\n",
                encoding="utf-8",
            )
            fake.chmod(0o700)
            schema = RUNNER.parents[1] / "report.v2.schema.json"
            res = self.invoke(
                "--engine", "gemini", "--agy-command", str(fake), "--agy-home", str(agy_home),
                "--schema", str(schema), "--exit-grace", "0.3", "--command-idle-timeout", "5",
                "--backoff", "0", "--retries", "0", "--no-diff",
                env={"FAKE_HOME": str(agy_home), "STALE_REPORT": json.dumps(stale_report),
                     "FINAL_REPORT": json.dumps(final_report)},
            )
            self.assertEqual(res["status"], "completed", res)
            self.assertEqual(res["structured"]["summary"], "real round 2")
            self.assertFalse(res.get("forced_exit"))

    @unittest.skipUnless(sys.platform.startswith("linux"), "uses the native Linux fake agy")
    def test_review4_brain_monitor_oserror_degrades_without_crashing_runner(self):
        import codex_runner

        fake_argv, fake_env, _ = self.fake_gemini()
        agy_home = Path(self.tmp.name) / "agy-home-r4"
        agy_home.mkdir()
        parser = codex_runner.Parser()
        codex_runner.add_task_arguments(parser)
        args = parser.parse_args(["--cwd", str(self.cwd), *fake_argv, "--agy-home", str(agy_home), "--no-diff"])
        runner_home = Path(self.env["CODEX_RUNNER_HOME"])
        run_dir = runner_home / "runs" / "r4-oserror"
        orig_is_file = Path.is_file

        def failing_is_file(path_self):
            if ".gemini" in path_self.parts:
                raise PermissionError(errno.EACCES, "Permission denied", str(path_self))
            return orig_is_file(path_self)

        with mock.patch.object(codex_runner, "HOME", runner_home), \
                mock.patch.object(codex_runner, "AGY_LAUNCH_STAGGER_SECONDS", 0, create=True), \
                mock.patch.dict(os.environ, fake_env), \
                mock.patch.object(Path, "is_file", failing_is_file):
            res = codex_runner.execute(args, "survive brain EACCES", run_dir)
        self.assertEqual(res["status"], "completed", res)
        stderr_text = (run_dir / "stderr.log").read_text("utf-8", errors="replace")
        self.assertEqual(stderr_text.count("agy brain monitor:"), 1, stderr_text)

    @unittest.skipUnless(sys.platform.startswith("linux"), "simulates a Windows job with a Linux fake agy")
    def test_review5_never_started_marks_cancel_before_reading_go_record(self):
        import agy_runner
        import codex_runner

        fake_argv, fake_env, _ = self.fake_gemini()
        fail_launcher = Path(self.tmp.name) / "r5-launcher.py"
        fail_launcher.write_text(
            f"#!{sys.executable}\n"
            "import json, sys\n"
            "sys.stdin.read()\n"
            "print(json.dumps({'event': 'error', 'error': 'interrupted'}), flush=True)\n"
            "sys.exit(1)\n",
            encoding="utf-8",
        )
        fail_launcher.chmod(0o700)
        parser = codex_runner.Parser()
        codex_runner.add_task_arguments(parser)
        args = parser.parse_args(["--cwd", str(self.cwd), *fake_argv, "--agy-command", r"C:\test\agy.exe",
                                  "--sandbox", "danger-full-access", "--backoff", "0", "--retries", "0", "--no-diff"])
        runner_home = Path(self.env["CODEX_RUNNER_HOME"])
        run_dir = runner_home / "runs" / "r5-go-race"
        job_id = "b" * 32
        confirm_calls = []
        orig_mark_cancelled = agy_runner.mark_cancelled

        def fake_build(task, directory, conversation_id, scratch):
            (Path(directory) / agy_runner.JOB_RECORD).write_text(job_id, encoding="ascii")
            (Path(directory) / agy_runner.GO_RECORD).write_text("", encoding="ascii")
            return [sys.executable, str(fail_launcher)], {**os.environ, **fake_env}

        def racy_mark_cancelled(directory):
            # Simulate _windows_launch publishing GO_RECORD right before runner writes CANCEL_RECORD:
            # _windows_launch sees no CANCEL_RECORD and sends GO!
            # Under the correct Dekker order (mark_cancelled BEFORE reading GO_RECORD inside process.lock),
            # the subsequent windows_job_started() read MUST observe GO_RECORD == job_id and invoke confirm_agy_stopped.
            if (Path(directory) / agy_runner.CANCEL_RECORD).exists() is False:
                (Path(directory) / agy_runner.GO_RECORD).write_text(job_id, encoding="ascii")
            orig_mark_cancelled(directory)

        def fake_cancel(directory):
            confirm_calls.append(Path(directory))
            return True

        with mock.patch.object(codex_runner, "HOME", runner_home), \
                mock.patch.object(codex_runner, "AGY_LAUNCH_STAGGER_SECONDS", 0, create=True), \
                mock.patch.object(agy_runner, "build_command", side_effect=fake_build), \
                mock.patch.object(agy_runner, "evidence_path", return_value=None), \
                mock.patch.object(agy_runner, "mark_cancelled", side_effect=racy_mark_cancelled), \
                mock.patch.object(agy_runner, "cancel", side_effect=fake_cancel):
            codex_runner.execute(args, "dekker race", run_dir)
        self.assertEqual(len(confirm_calls), 1,
                         "When GO_RECORD is written before CANCEL_RECORD, confirm_agy_stopped MUST be called")

    @unittest.skipUnless(sys.platform.startswith("linux"), "uses the native Linux fake agy")
    def test_gemini_writer_shares_codex_directory_lock(self):
        argv, env, call = self.fake_gemini()
        codex = self.invoke("--sandbox", "workspace-write", "--no-diff", command="start", mode="gated_ok")
        self.wait_for((self.state / "ready-0").exists)
        try:
            gemini = self.invoke(*argv, "--sandbox", "danger-full-access", "--no-diff", command="start", env=env)
            self.wait_for(lambda: self.control("status", gemini["job_id"]).get("phase") == "lock_wait")
            self.assertFalse(call.exists())
        finally:
            (self.state / "release-0").touch()
        self.assertEqual(self.control("status", codex["job_id"], "--wait", "10")["status"], "completed")
        self.assertEqual(self.control("status", gemini["job_id"], "--wait", "10")["status"], "completed")

    @unittest.skipUnless(sys.platform.startswith("linux"), "uses the native Linux fake agy")
    def test_gemini_fallback_start_deduplicates_persisted_child_before_cap(self):
        argv, env, _ = self.fake_gemini(mode="hang")
        context = {**self.sample_context(), "write": False}
        source = self.invoke("--context-json", "--gemini-fallback-check", "--retries", "0", command="start",
                             mode="bad_request", prompt=json.dumps({"prompt": "source", "context": context}))
        parent = source["job_id"]
        self.assertIs(self.control("status", parent, "--wait", "10")["fallback_safe"], True)
        context.update(fallback_of=parent, continuation={"parent_job_id": parent, "answers": [], "resolution": ""})

        def submit(context):
            return self.invoke(*argv, "--max-engine-running", "1", "--context-json", command="start", env=env,
                               prompt=json.dumps({"prompt": "fallback", "context": context}))

        with ThreadPoolExecutor(max_workers=2) as pool:
            first, second = pool.map(submit, (context, context))
        child = first["job_id"]
        self.assertEqual(second["job_id"], child)
        self.assertEqual(sum(receipt.get("deduplicated", False) for receipt in (first, second)), 1)
        rows = self.control("list", "--parent-job", parent)["jobs"]
        self.assertEqual([(row["job_id"], row["context"]["fallback_of"]) for row in rows], [(child, parent)])
        wrong_owner = submit({**context, "owner": "other"})
        self.assertEqual(wrong_owner["error_kind"], "invalid_fallback")
        self.stored_job("unsafe", {"status": "failed", "fallback_safe": False}, context=context)
        unsafe = submit({**context, "fallback_of": "unsafe", "continuation": {**context["continuation"], "parent_job_id": "unsafe"}})
        self.assertEqual(unsafe["error_kind"], "invalid_fallback")
        # A refusal persisted before refusal blocking may still carry fallback_safe=True.
        self.stored_job("refused", {"status": "failed", "error_kind": "model_refused", "fallback_safe": True}, context=context)
        refused = submit({**context, "fallback_of": "refused",
                          "continuation": {**context["continuation"], "parent_job_id": "refused"}})
        self.assertEqual(refused["error_kind"], "invalid_fallback")
        self.assertEqual(self.control("cancel", child)["status"], "cancelled")
        self.assertEqual(submit(context), {"job_id": child, "status": "cancelled", "deduplicated": True})

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_gemini_fallback_check_requires_complete_snapshots_and_preserves_retry_evidence(self):
        self.assertNotIn("fallback_safe", self.invoke(mode="refused_turn"))
        checked = ("--gemini-fallback-check", "--sandbox", "workspace-write", "--no-diff")
        subprocess.run(["git", "init", "-q", str(self.cwd)], check=True, capture_output=True)
        cases = (
            ("bad_request", (), True),
            ("refused_turn", (), False),
            ("fallback_event", ("--ignore", ".*"), False),
            ("fallback_retry_write", ("--ignore", ".*"), False),
            ("bad_request", ("--writable-root", str(self.cwd / "missing")), False),
            ("fallback_local_error", (), False),
            ("fallback_stderr", (), False),
            ("exit0_without_completion", (), False),
        )
        for mode, extra, expected in cases:
            with self.subTest(mode=mode, extra=extra):
                if self.state.exists():
                    shutil.rmtree(self.state)
                result = self.invoke(*checked, *extra, mode=mode)
                self.assertIs(result["fallback_safe"], expected)
                if mode == "fallback_retry_write":
                    self.assertEqual(result["attempts"], 2)
                    self.assertFalse((self.cwd / ".git" / "ignored-change").exists())

    def test_fallback_deduplication_survives_storage_and_age_pruning(self):
        import codex_runner

        context = self.sample_context()
        parent = self.stored_job("parent", {"status": "failed", "fallback_safe": True}, context=context)
        child = self.stored_job("child", {"status": "completed"}, engine="gemini",
                                context={**context, "fallback_of": parent.name})
        os.utime(child / "result.json", (1, 1))
        args = argparse.Namespace(context={**context, "fallback_of": parent.name}, max_engine_running=None)
        with mock.patch.object(codex_runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])):
            codex_runner.prune_storage(0.000001, keep={parent.name})
            codex_runner.prune_old("jobs")
            result = codex_runner.gemini_admission(args)
        self.assertTrue(parent.exists())
        self.assertEqual(result, {"job_id": child.name, "status": "completed", "deduplicated": True})

    def test_a_failed_gemini_worker_spawn_is_terminal_and_allows_another_fallback(self):
        import codex_runner

        context = self.sample_context()
        parent = self.stored_job("parent", {"status": "failed", "fallback_safe": True}, context=context)
        parser = codex_runner.Parser()
        codex_runner.add_task_arguments(parser)
        args = parser.parse_args(["--cwd", str(self.cwd), "--engine", "gemini", "--agy-command", "unused"])
        args.context = {**context, "fallback_of": parent.name}
        args.max_engine_running = 1
        with mock.patch.object(codex_runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])):
            with mock.patch.object(codex_runner.subprocess, "Popen", side_effect=OSError(errno.EAGAIN, "busy")):
                failed = codex_runner.start_job(args, "fallback")
            stored = codex_runner.job_status(failed["job_id"])
            self.assertEqual((stored["status"], stored["error_kind"], stored["attempts"]),
                             ("failed", "worker_start_failed", 0))
            self.assertIn("busy", stored["error"])
            self.assertIsNone(codex_runner.gemini_admission(args))

    def test_gemini_admission_reserves_a_fallback_before_worker_pid_is_published(self):
        import codex_runner

        context = self.sample_context()
        parent = self.stored_job("parent", {"status": "failed", "fallback_safe": True}, context=context)
        parser = codex_runner.Parser()
        codex_runner.add_task_arguments(parser)
        args = parser.parse_args(["--cwd", str(self.cwd), "--engine", "gemini", "--agy-command", "unused"])
        args.context = {**context, "fallback_of": parent.name}
        args.max_engine_running = 1
        with mock.patch.object(codex_runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])):
            with mock.patch.object(codex_runner.subprocess, "Popen", return_value=argparse.Namespace(pid=123)), \
                    mock.patch.object(codex_runner, "record_pid", side_effect=KeyboardInterrupt):
                with self.assertRaises(KeyboardInterrupt):
                    codex_runner.start_job(args, "fallback")
            child, = (path for path in parent.parent.iterdir() if path != parent)
            self.assertFalse((child / "worker.pid").exists())
            self.assertFalse((child / "result.json").exists())
            with self.subTest("age pruning"):
                self.assertTrue(codex_runner.keep_fallback_child(child))
            with self.subTest("fallback replay"):
                with mock.patch.object(codex_runner.time, "time", return_value=child.stat().st_ctime + 6):
                    receipt = codex_runner.gemini_admission(args) or {}
                self.assertEqual(receipt.get("job_id"), child.name)
                self.assertIs(receipt.get("deduplicated"), True)

    def _run_start_job_non_windows_popen_env(self, wsl_interop, init_socket_exists):
        import codex_runner

        parser = codex_runner.Parser()
        codex_runner.add_task_arguments(parser)
        args = parser.parse_args(["--cwd", str(self.cwd)])
        args.model_ab = None
        base_env = {k: v for k, v in os.environ.items() if k != "WSL_INTEROP"}
        if wsl_interop is not None:
            base_env["WSL_INTEROP"] = wsl_interop
        real_exists = os.path.exists

        def fake_exists(path):
            if path == "/run/WSL/1_interop":
                return init_socket_exists
            return real_exists(path)

        # Patch IS_WIN=False and acquire_file_lock so the non-Windows worker spawn branch is tested on both Ubuntu and Windows CI.
        with mock.patch.object(codex_runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])), \
                mock.patch.object(codex_runner, "IS_WIN", False), \
                mock.patch.object(codex_runner, "acquire_file_lock", side_effect=lambda *_a, **_kw: nullcontext()), \
                mock.patch.dict(os.environ, base_env, clear=True), \
                mock.patch.object(codex_runner.os.path, "exists", side_effect=fake_exists), \
                mock.patch.object(codex_runner.subprocess, "Popen", return_value=argparse.Namespace(pid=123)) as popen:
            codex_runner.start_job(args, "hello")
        popen.assert_called_once()
        return popen.call_args.kwargs.get("env")

    def test_start_job_rewrites_inherited_wsl_interop_to_init_socket_when_present(self):
        env = self._run_start_job_non_windows_popen_env("/run/WSL/999_interop", init_socket_exists=True)
        self.assertIsInstance(env, dict)
        self.assertEqual(env.get("WSL_INTEROP"), "/run/WSL/1_interop")

    def test_start_job_drops_inherited_wsl_interop_when_init_socket_missing(self):
        env = self._run_start_job_non_windows_popen_env("/run/WSL/999_interop", init_socket_exists=False)
        self.assertIsInstance(env, dict)
        self.assertNotIn("WSL_INTEROP", env)

    def test_start_job_does_not_add_wsl_interop_when_absent_from_env(self):
        env = self._run_start_job_non_windows_popen_env(None, init_socket_exists=True)
        self.assertIsInstance(env, dict)
        self.assertNotIn("WSL_INTEROP", env)

    def test_fallback_snapshots_exclude_runner_home_but_detect_workspace_changes(self):
        home = self.cwd / ".local" / "state" / "codex-runner"
        checked = ("--gemini-fallback-check", "--retries", "0")
        env = {"CODEX_RUNNER_HOME": str(home)}
        for mode, expected in (("bad_request", True), ("refused_turn", False), ("fallback_unreported_file", False)):
            with self.subTest(mode=mode):
                result = self.invoke(*checked, mode=mode, env=env)
                evidence = Path(result["evidence_dir"])
                try:
                    self.assertFalse(evidence.is_relative_to(self.cwd))
                    self.assertTrue(evidence.is_dir())
                    self.assertIs(result["fallback_safe"], expected)
                finally:
                    shutil.rmtree(evidence)

    @unittest.skipUnless(sys.platform.startswith("linux"), "uses the native Linux fake agy")
    def test_gemini_error_classification_from_stderr_and_events(self):
        # Classification runs once; ProviderRetryTests checks real delay selection with a virtual clock.
        argv, env, _ = self.fake_gemini(mode="provider_error")
        retry_info = {"@type": "type.googleapis.com/google.rpc.RetryInfo", "retryDelay": "56s"}
        minute_quota = {
            "@type": "type.googleapis.com/google.rpc.QuotaFailure",
            "violations": [{"quotaId": "GenerateRequestsPerMinutePerProjectPerModel-FreeTier",
                            "description": "per minute limit"}],
        }
        daily_quota = {
            "@type": "type.googleapis.com/google.rpc.QuotaFailure",
            "violations": [{"quotaId": "RequestsPerDay-limit", "description": "daily limit"}],
        }
        for error, kind, retryable in (
            ("403 PERMISSION_DENIED: This service has been disabled in this account for violation of Terms of Service. "
             "Please submit an appeal to continue using this product.", "provider_permanent", False),
            ("401 Unauthorized: not logged in. Please log in and try again.", "provider_permanent", False),
            ("429: weekly quota exhausted", "provider_permanent", False),
            ("429: model not available, try again", "transient", True),
            ({"code": 429, "message": "Quota exceeded", "details": [minute_quota, retry_info]}, "transient", True),
            ({"code": 429, "message": "Quota exceeded", "details": [minute_quota]}, "transient", True),
            ({"code": 429, "message": "Quota exhausted", "details": [retry_info]}, "transient", True),
            ({"code": 429, "message": "Quota exceeded", "details": [daily_quota]}, "provider_permanent", False),
            ({"code": 429, "message": "Quota exceeded", "details": [daily_quota, retry_info]},
             "provider_permanent", False),
            ({"code": 429, "message": "Quota exceeded", "details": [{
                "@type": "type.googleapis.com/google.rpc.ErrorInfo",
                "metadata": {"quota_limit": "RequestsPerMinute_PerProject_PerUser"},
            }]}, "transient", True),
            ("429: per minute quota exhausted", "transient", True),
            ("429: quota exceeded", "transient", True),
            ("429: quota exhausted", "provider_permanent", False),
            ("429: quota exceeded. Please retry in 56.185908122s.", "transient", True),
            ("503 overloaded", "transient", True),
            ({"code": 503, "message": "Service Unavailable", "details": []}, "transient", True),
            ({"status": 503, "message": "Service Unavailable"}, "transient", True),
            ("stream disconnected", "transient", True),
            ("403 PERMISSION_DENIED: tool call was denied", "permission_denied", False),
            ({"code": 403, "message": "tool call was denied"}, "permission_denied", False),
            ({"code": 403, "message": "IAM permission required to access this model"}, "provider_permanent", False),
            ("403 soft deny: blocked by permissions.allow", "permission_denied", False),
            ("403: approval required for this command in headless mode", "permission_denied", False),
            ("permission request was denied", "permission_denied", False),
            ('--effort is not supported for model "gemini-4-carbon"', "incomplete", False),
            ('invalid model selection: --effort is not supported for model "gemini-4-carbon"',
             "provider_permanent", False),
        ):
            for mode in ("stderr_error", "provider_error"):
                with self.subTest(error=error, mode=mode):
                    result = self.invoke(*argv, "--retries", "0", env={
                        **env, "FAKE_AGY_ERROR": json.dumps(error), "FAKE_AGY_MODE": mode,
                    })
                    self.assertEqual((result["status"], result["error_kind"], result["retryable"], result["attempts"]),
                                     ("failed", kind, retryable, 1))
                    self.assertIn(error["message"] if isinstance(error, dict) else error, result["error"])
                    if isinstance(error, dict) and (status := error.get("code", error.get("status"))):
                        self.assertIn(str(status), result["error"])

    @unittest.skipUnless(sys.platform.startswith("linux"), "uses the native Linux fake agy")
    def test_official_google_quota_cases_from_stderr_and_events(self):
        # Classification runs once; ProviderRetryTests checks real delay selection with a virtual clock.
        argv, env, _ = self.fake_gemini()

        def api_error(code, message, *details):
            return {"code": code, "message": message, "details": list(details)}

        def rpc(kind, **fields):
            return {"@type": f"type.googleapis.com/google.rpc.{kind}", **fields}

        def retry_after(delay):
            return rpc("RetryInfo", retryDelay=delay)

        cloud = "cloudcode-pa.googleapis.com"

        def error_info(reason, domain=cloud, **metadata):
            return rpc("ErrorInfo", reason=reason, domain=domain, metadata=metadata)

        def quota_failure(identifier, description):
            return rpc("QuotaFailure", violations=[{"quotaId": identifier, "description": description}])

        def nested_error(delay, limit):
            message = f"Quota exceeded for metric: generate_content_free_tier_requests, limit: {limit}\nPlease retry in {delay}."
            inner = api_error(429, message, {"detail": f"APP_ERROR(8) {message}"})
            return json.dumps({"error": {"code": 429, "status": "Too Many Requests",
                                         "message": json.dumps({"error": inner})}})

        capacity = "You have exhausted your capacity on this model."
        no_capacity = "No capacity available for model gemini-3.1-pro-preview on the server"
        reset_fast = f"{capacity} Your quota will reset after 0s."
        spending_cap = "Your project has exceeded its monthly spending cap."
        daily = quota_failure("RequestsPerDay-limit", "daily limit")
        cases = (
            ("wrapped retry in seconds", nested_error("44.097740004s", 2), True),
            ("wrapped retry in milliseconds", nested_error("900.2ms", 2), True),
            ("503 Service Unavailable", api_error(503, "Service Unavailable"), True),
            ("503 capacity exhaustion with RetryInfo",
             api_error(503, no_capacity, error_info("MODEL_CAPACITY_EXHAUSTED"), retry_after("9s")), False),
            ("429 monthly spending cap", api_error(429, spending_cap), False),
            ("400 monthly spending cap", api_error(400, spending_cap), False),
            ("capacity exhaustion without delay",
             api_error(429, no_capacity, error_info("MODEL_CAPACITY_EXHAUSTED")), False),
            ("capacity text with Help detail", api_error(429, capacity, rpc("Help", links=[])), False),
            ("capacity exhaustion outside Cloud Code",
             api_error(429, no_capacity, error_info("MODEL_CAPACITY_EXHAUSTED", "other.googleapis.com")), False),
            ("capacity exceeded without delay",
             api_error(429, no_capacity, error_info("MODEL_CAPACITY_EXCEEDED")), False),
            ("499 Client Closed Request", api_error(499, "Client Closed Request"), True),
            ("daily QuotaFailure", api_error(429, "Quota exceeded", daily), False),
            ("RetryInfo at 301 seconds", api_error(429, "Too many requests", retry_after("301s")), False),
            ("RetryInfo at 45.123 seconds", api_error(429, "Too many requests", retry_after("45.123s")), True),
            ("per-minute QuotaFailure",
             api_error(429, "Quota exceeded", quota_failure("RequestsPerMinute-limit", "per minute limit")), True),
            ("per-minute ErrorInfo", api_error(429, "Quota exceeded", error_info(
                "QUOTA_EXCEEDED", "googleapis.com", quota_limit="RequestsPerMinute_PerProject_PerUser")), True),
            ("short 56-second retry with quota and Help details", api_error(
                429, "Quota exceeded for metric: generate_content_free_tier_requests, limit: 2\nPlease retry in 56.185908122s.",
                quota_failure("GenerateRequestsPerMinutePerProjectPerModel-FreeTier", ""),
                rpc("Help", links=[]), retry_after("56s")), True),
            ("Cloud Code rate limit with short delay",
             api_error(429, reset_fast, error_info("RATE_LIMIT_EXCEEDED"), retry_after("0.539477544s")), True),
            ("Cloud Code rate limit with long delay", api_error(
                429, f"{capacity} Your quota will reset after 10m.",
                error_info("RATE_LIMIT_EXCEEDED"), retry_after("600s")), False),
            ("Cloud Code rate limit without delay",
             api_error(429, "Rate limit exceeded", error_info("RATE_LIMIT_EXCEEDED")), False),
            ("Cloud Code quota exhaustion despite short delay",
             api_error(429, reset_fast, error_info("QUOTA_EXHAUSTED"), retry_after("0.539477544s")), False),
            ("insufficient credits without domain", api_error(
                429, "Resource has been exhausted (e.g. check quota).",
                rpc("ErrorInfo", reason="INSUFFICIENT_G1_CREDITS_BALANCE")), False),
            ("daily quota beats RetryInfo", api_error(429, "Quota exceeded", daily, retry_after("10s")), False),
            ("generic 429 with DebugInfo", api_error(429, "Too many requests", rpc("DebugInfo", detail="some debug info")), True),
            ("empty-details wrapper with short text delay",
             {"error": api_error(429, "Resource exhausted. Please retry in 5s")}, True),
            ("empty-details wrapper with long text delay",
             {"error": api_error(429, "Resource exhausted. Please retry in 400s")}, False),
            ("RetryInfo at exactly 300 seconds", api_error(429, "Too many requests", retry_after("300s")), True),
            ("generic numeric status", {"status": 429, "message": "Resource exhausted. No specific retry info."}, True),
            ("generic 429 with empty details",
             {"error": api_error(429, "A generic 429 error with no retry message.")}, True),
            ("generic 429 with ErrorInfo", {"error": api_error(
                429, "A generic 429 error with no retry message.", error_info("QUOTA_EXCEEDED", "googleapis.com", quota_limit=""))}, True),
            ("Cloud Code quota exhaustion with SSE-corrupted domain", api_error(
                429, f"{capacity} Your quota will reset after 19h14m47s.",
                error_info("QUOTA_EXHAUSTED", f"{cloud},"), retry_after("68940s")), False),
            ("wrapped zero limit before text delay", nested_error("59.906331105s", 0), False),
            ("zero limit before RetryInfo",
             api_error(429, "Quota exceeded for limit: 0", retry_after("59s")), False),
            ("zero limit on another line",
             api_error(429, "Quota exceeded for metric: ...\nlimit: 0, model: gemini-3-pro"), False),
            ("zero limit followed by a period",
             api_error(429, "Quota exceeded for metric: ...\nlimit: 0. Please retry in 59s."), False),
            ("multiline stderr representation of zero limit",
             "429: Quota exceeded for metric: ...\nlimit: 0.\nPlease retry in 59s.", False),
            ("fractional limit", api_error(429, "Quota exceeded for metric: ...\nlimit: 0.5. Please retry in 59s."), True),
            ("plain zero limit with numeric status", {"status": 429, "message": "Quota exceeded, limit: 0"}, False),
            ("spending cap predicate", api_error(429, spending_cap), False),
            ("spend cap predicate", api_error(429, "Manage your project spend cap."), False),
            ("spend capacity is not a cap", api_error(429, "Unable to spend capacity on model."), True),
            ("spending capital is not a cap", api_error(429, "Spending capital limit reached."), True),
            ("500 stays with the runner's general retry policy", api_error(500, "Server error"), True),
        )
        for case, error, retryable in cases:
            kind = "transient" if retryable else "provider_permanent"
            for mode in ("stderr_error", "provider_error"):
                with self.subTest(case=case, mode=mode):
                    result = self.invoke(*argv, "--retries", "0", env={
                        **env, "FAKE_AGY_ERROR": json.dumps(error), "FAKE_AGY_MODE": mode,
                    })
                    self.assertEqual((result["status"], result["error_kind"], result["retryable"], result["attempts"]),
                                     ("failed", kind, retryable, 1))
                    if isinstance(error, dict) and error.get("code") == 500:
                        lines = (Path(result["log_dir"]) / "events.jsonl").read_text("utf-8").splitlines()
                        failed = [event["error"] for event in map(json.loads, lines) if event["type"] == "turn.failed"]
                        self.assertEqual(len(failed), 1)
                        self.assertTrue(all("quota_kind" not in event for event in failed))

    def test_gemini_fallback_check_allows_host_mode_with_only_non_tool_events(self):
        import codex_runner

        checked = ("--gemini-fallback-check", "--sandbox", "danger-full-access", "--no-diff", "--retries", "0")
        for mode, extra, expected in (("retry_before_turn", (), True),
                                      ("retry_before_turn", ("--use-user-config",), False),
                                      ("bad_request", (), True),
                                      ("refused_turn", (), False),
                                      ("fallback_event", (), False)):
            with self.subTest(mode=mode, extra=extra):
                self.state = Path(self.tmp.name) / (mode + str(len(extra)))
                result = self.invoke(*checked, *extra, mode=mode, env={"FAKE_STATE": str(self.state)})
                if os.name == "nt" and extra:
                    # Windows native rejects the user configuration before any job state is written.
                    self.assertEqual(result["error_kind"], "invalid_config")
                    continue
                self.assertIs(result["fallback_safe"], expected)
        parser = codex_runner.Parser()
        codex_runner.add_task_arguments(parser)
        args = parser.parse_args(["--cwd", str(self.cwd), *checked])
        with mock.patch.object(codex_runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])), \
                mock.patch.object(codex_runner, "router_reachable", return_value=False), \
                mock.patch.object(codex_runner, "run_attempt") as attempt:
            result = codex_runner.execute(args, "source", Path(self.tmp.name) / "router")
        attempt.assert_not_called()
        self.assertEqual((result["error_kind"], result["fallback_safe"]), ("router_down", True))

    def test_gemini_fallback_check_trusts_the_event_stream_when_the_tree_is_too_big_to_walk(self):
        import codex_runner

        checked = ("--gemini-fallback-check", "--sandbox", "danger-full-access", "--no-diff", "--retries", "0")
        home = Path(self.env["CODEX_RUNNER_HOME"])
        home.mkdir(parents=True, exist_ok=True)
        (home / codex_runner.TOO_BIG_FILE).write_text(json.dumps({codex_runner.tree_key(str(self.cwd)): time.time()}))
        for mode, expected in (("bad_request", True), ("refused_turn", False), ("fallback_event", False)):
            with self.subTest(mode=mode):
                self.state = Path(self.tmp.name) / ("big-" + mode)
                result = self.invoke(*checked, mode=mode, env={"FAKE_STATE": str(self.state)})
                self.assertIs(result["fallback_safe"], expected)
        # A walk that runs out of budget is treated the same way, without recording the tree.
        (home / codex_runner.TOO_BIG_FILE).unlink()
        parser = codex_runner.Parser()
        codex_runner.add_task_arguments(parser)
        args = parser.parse_args(["--cwd", str(self.cwd), *checked])
        with mock.patch.object(codex_runner, "HOME", home), mock.patch.object(codex_runner, "snapshot", return_value=None),                 mock.patch.object(codex_runner, "router_reachable", return_value=False),                 mock.patch.object(codex_runner, "run_attempt") as attempt:
            result = codex_runner.execute(args, "source", Path(self.tmp.name) / "big-router")
        attempt.assert_not_called()
        self.assertEqual((result["error_kind"], result["fallback_safe"]), ("router_down", True))

    def test_gemini_fallback_check_rejects_known_uncovered_mcp_configuration(self):
        checked = ("--gemini-fallback-check", "--sandbox", "danger-full-access", "--no-diff", "--retries", "0")
        user_config = Path(self.env["CODEX_HOME"]) / "config.toml"
        for settings, expected in (('[mcp_servers.ordinary]\ncommand = "unused"', True),
                                   ('[mcp_servers."dotted.name"]\ncommand = "unused"', False),
                                   # Plugins are turned off on the command line, so one that is on does not block.
                                   ('[plugins."test@local"]\nenabled = true', True)):
            with self.subTest(settings=settings):
                user_config.write_text(settings, encoding="utf-8")
                self.assertIs(self.invoke(*checked, mode="bad_request")["fallback_safe"], expected)
        user_config.unlink()
        project_config = self.cwd / ".codex" / "config.toml"
        project_config.parent.mkdir()
        project_config.write_text('[mcp_servers.project]\ncommand = "unused"', encoding="utf-8")
        self.assertIs(self.invoke(*checked, mode="bad_request")["fallback_safe"], False)

    def stored_job(self, job_id, result, **task):
        root = Path(self.tmp.name) / "home" / "jobs" / job_id
        root.mkdir(parents=True)
        args = {"cwd": str(self.cwd), "sandbox": "danger-full-access", **task}
        (root / "args.json").write_text(json.dumps(args, ensure_ascii=False), "utf-8")
        if result is not None:
            (root / "result.json").write_text(json.dumps(result, ensure_ascii=False), "utf-8")
        else:
            (root / "worker.pid").write_text(str(os.getpid()))
        return root

    def submit_review(self, job_id, review, reviewer="reviewer-a"):
        p = subprocess.run([sys.executable, "-B", str(RUNNER), "review", job_id, "--reviewer", reviewer],
                           input=json.dumps(review, ensure_ascii=False).encode("utf-8"), capture_output=True,
                           timeout=30, env=self.env)
        return json.loads(p.stdout)

    def sample_review(self, **fields):
        return {"status": "verified", "criteria": [{"index": 1, "status": "met", "evidence": "independently checked"}],
                "notes": "checked", "accepted_deviations": [], **fields}

    def signed_request(self, action, payload):
        import hmac
        import uuid

        directory = Path(self.env["CODEX_RUNNER_HOME"]) / "host-grants"
        directory.mkdir(exist_ok=True, mode=0o700)
        grant_id = str(uuid.uuid4())
        key = os.urandom(32)
        (directory / grant_id).write_bytes(key)
        expires = int(time.time() * 1000) + 120000
        body = {k: v for k, v in payload.items() if k != "host_grant"}
        text = json.dumps([action, expires, body], ensure_ascii=False, separators=(",", ":"))
        mac = hmac.digest(key, text.encode(), "sha256").hex()
        return {**body, "host_grant": dict(id=grant_id, expires=expires, mac=mac)}

    def test_refusal_requires_host_confirmation_even_for_empty_deviations(self):
        import codex_runner

        self.stored_job("refused", {"status": "failed", "error_kind": "model_refused"}, context=self.sample_context())
        review = self.sample_review(status="accepted_deviations")
        for fields in ({}, {"confirmed": True}, {"owner_confirmation": True}):
            with self.subTest(fields=fields):
                result = self.submit_review("refused", {**review, **fields}, "owner-a")
                self.assertEqual(result.get("error_kind"), "bad_arguments", result)
        pending = self.sample_review(status="needs_changes", blockers=[self.blocker()])
        job = self.submit_review("refused", pending)
        self.assertEqual(job["verification_status"], "needs_changes")
        proof = dict(owner="owner-a", job_id="refused", event_at=time.time(), event_id="f" * 64,
                     snapshot=codex_runner.refusal_snapshot(job))
        for wrong in ({"owner": "other"}, {"job_id": "other"}, {"event_at": job["finished_at"]}, {"snapshot": "0" * 64}):
            invalid = self.signed_request("review", {**review, "owner_confirmation": {**proof, **wrong}})
            self.assertEqual(self.submit_review("refused", invalid, "owner-a")["error_kind"], "bad_arguments")
        accepted = {**review, "owner_confirmation": proof}
        self.assertEqual(self.submit_review("refused", accepted, "owner-a")["error_kind"], "bad_arguments")
        self.assertEqual(self.control("status", "refused")["verification_status"], "needs_changes")
        accepted = self.signed_request("review", accepted)
        forged = {**accepted, "owner_confirmation": {**proof, "event_id": "1" * 64}}
        self.assertEqual(self.submit_review("refused", forged, "owner-a")["error_kind"], "bad_arguments")
        self.assertEqual(self.submit_review("refused", {**accepted, "notes": "changed"}, "owner-a")["error_kind"], "bad_arguments")
        self.assertEqual(self.submit_review("refused", accepted, "owner-a")["verification_status"], "accepted_deviations")
        self.assertEqual(self.submit_review("refused", accepted, "owner-a")["error_kind"], "bad_arguments")

    def blocker(self, kind="user_input", **fields):
        return {"id": "b1", "kind": kind, "message": "A decision is needed", "question": "Which option?",
                "resolution": "", **fields}

    def test_products_include_only_owned_terminal_files_and_job_artifacts(self):
        context = self.sample_context()
        expected = set()
        for status in ("completed", "failed", "cancelled"):
            job = self.stored_job(status, {"status": status,
                "files_changed": [{"path": f"{status}.txt", "change": "modified"}],
                "write_paths": [f"{status}-written.txt"],
                "structured": self.sample_report(files_changed=[f"{status}-report.txt"])},
                context=context, scope=["raw"], write_paths=[f"{status}-declared.txt"])
            for name in ("prompt.txt", "last_message.txt", "reviews.json", "stderr.log", "events.jsonl"):
                (job / name).write_text("artifact")
            (job / "unrelated.txt").write_text("not an artifact")
            (job / "nested").mkdir()
            expected.update(str(p.resolve()) for p in job.iterdir() if p.name not in ("nested", "unrelated.txt"))
            expected.update(str((self.cwd / f"{status}{suffix}.txt").resolve())
                            for suffix in ("", "-written", "-declared"))
        for name, status, owner in (("other", "completed", "owner-b"), ("running", "running", "owner-a"),
                                    ("unknown", "unknown", "owner-a")):
            self.stored_job(name, {"status": status, "files_changed": [{"path": "raw.txt"}]},
                            context=self.sample_context(owner))
        self.stored_job("legacy", {"status": "completed", "files_changed": [{"path": "raw.txt"}]})
        self.stored_job("pending", None, context=context)
        result = self.control("products", "--owner", "owner-a")
        self.assertEqual(result, {"status": "completed", "owner": "owner-a", "paths": result["paths"], "truncated": False})
        self.assertEqual(set(result["paths"]), expected)
        self.assertEqual(self.control("products", "--owner", "missing")["paths"], [])

    def test_products_do_not_read_other_results_or_unfinished_job_records_or_spawn(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        owned = self.stored_job("owned", {"status": "completed"}, context=self.sample_context())
        other = self.stored_job("other", {"status": "completed"}, context=self.sample_context("owner-b"))
        pending = self.stored_job("pending", None, context=self.sample_context())
        original = Path.read_text
        reads = []

        def read(path, *args, **kwargs):
            self.assertNotEqual(path, other / "result.json")
            self.assertNotEqual(path.parent, pending)
            reads.append(path)
            return original(path, *args, **kwargs)

        before = {p: p.read_bytes() for p in Path(self.tmp.name).rglob("*") if p.is_file()}
        with mock.patch.object(codex_runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])), \
                mock.patch.object(Path, "read_text", read), \
                mock.patch.object(codex_runner.subprocess, "run", side_effect=AssertionError("subprocess")), \
                mock.patch.object(codex_runner.subprocess, "Popen", side_effect=AssertionError("subprocess")):
            result = codex_runner.products(SimpleNamespace(owner="owner-a", limit=10000))
        self.assertIn(owned / "result.json", reads)
        self.assertEqual(result["status"], "completed")
        self.assertEqual(before, {p: p.read_bytes() for p in Path(self.tmp.name).rglob("*") if p.is_file()})

    def test_products_skip_other_owners_by_the_filter_cache_but_never_trust_it_to_grant(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        home = Path(self.env["CODEX_RUNNER_HOME"])
        owned = self.stored_job("owned", {"status": "completed", "files_changed": [{"path": "owned.txt"}]},
                                context=self.sample_context())
        other = self.stored_job("other", {"status": "completed", "files_changed": [{"path": "other.txt"}]},
                                context=self.sample_context("owner-b"))
        self.control("list", "--owner", "owner-a")  # fills the filter cache
        original = Path.read_text

        def read(path, *args, **kwargs):
            self.assertNotEqual(path.parent, other)
            return original(path, *args, **kwargs)

        with mock.patch.object(codex_runner, "HOME", home), mock.patch.object(Path, "read_text", read):
            paths = codex_runner.products(SimpleNamespace(owner="owner-a", limit=10000))["paths"]
        self.assertIn(str((self.cwd / "owned.txt").resolve()), paths)
        # An entry naming the wrong owner only makes args.json be read; that job's own owner decides.
        cache_file = home / codex_runner.JOB_FILTER_CACHE
        cache = json.loads(cache_file.read_text("utf-8"))
        cache_file.write_text(json.dumps({**cache, "other": ["owner-a", None, None]}), "utf-8")
        paths = self.control("products", "--owner", "owner-a")["paths"]
        self.assertNotIn(str((self.cwd / "other.txt").resolve()), paths)
        self.assertIn(str((self.cwd / "owned.txt").resolve()), paths)
        self.assertTrue(owned.exists())

    def test_products_deduplicate_normalized_files_without_granting_directories(self):
        root = Path(self.env["CODEX_RUNNER_HOME"])
        self.stored_job("normalized", {"status": "completed", "files_changed": [
            {"path": "sub/../product.txt"}, {"path": str(self.cwd / "product.txt")},
            {"path": str(self.cwd)}, {"path": str(root)}],
            "structured": {"files_changed": ["invalid-report.txt"]}}, context=self.sample_context())
        result = self.control("products", "--owner", "owner-a")
        self.assertEqual(result["paths"].count(str((self.cwd / "product.txt").resolve())), 1)
        self.assertNotIn(str(self.cwd.resolve()), result["paths"])
        self.assertNotIn(str(root.resolve()), result["paths"])
        self.assertNotIn(str((self.cwd / "invalid-report.txt").resolve()), result["paths"])
        removed_cwd = self.cwd / "removed"
        self.stored_job("removed", {"status": "completed", "write_paths": ["."]},
                        cwd=str(removed_cwd), context=self.sample_context())
        self.assertNotIn(str(removed_cwd.resolve()), self.control("products", "--owner", "owner-a")["paths"])

    def test_products_bad_owned_records_fail_without_partial_paths(self):
        self.stored_job("good", {"status": "completed"}, context=self.sample_context())
        bad = self.stored_job("bad", {"status": "completed"}, context=self.sample_context())
        cases = ["not json", "[]", "{}", json.dumps({"status": "completed", "files_changed": ["wrong shape"]}),
                 json.dumps({"status": "completed", "files_changed": [{"path": ""}]}),
                 json.dumps({"status": "completed", "write_paths": "not a list"}),
                 json.dumps({"status": "completed", "context": self.sample_context("owner-b")})]
        for contents in cases:
            with self.subTest(contents=contents):
                (bad / "result.json").write_text(contents)
                result = self.control("products", "--owner", "owner-a")
                self.assertEqual(result["status"], "failed")
                self.assertEqual(result["error_kind"], "invalid_record")
                self.assertNotIn("paths", result)
        (bad / "args.json").write_text(json.dumps({"context": {"owner": "owner-a"}}))
        self.assertEqual(self.control("products", "--owner", "owner-a")["status"], "failed")

    def test_products_validate_limits_and_bound_path_count(self):
        self.stored_job("many", {"status": "completed", "write_paths": [f"file-{i}" for i in range(10001)]},
                        context=self.sample_context())
        for extra in ((), ("--limit", "10000"), ("--limit", "2")):
            result = self.control("products", "--owner", "owner-a", *extra)
            self.assertEqual(len(result["paths"]), int(extra[-1]) if extra else 10000)
            self.assertTrue(result["truncated"])
        for extra in ((), ("--owner", ""), ("--owner", "owner-a", "--limit", "0"),
                      ("--owner", "owner-a", "--limit", "10001"), ("--owner", "owner-a", "--limit", "1.5")):
            self.assertEqual(self.control("products", *extra)["error_kind"], "bad_arguments")
        self.stored_job("exact", {"status": "completed"}, context=self.sample_context("exact-owner"))
        self.assertFalse(self.control("products", "--owner", "exact-owner", "--limit", "2")["truncated"])

    def test_products_keep_the_newest_jobs_when_the_limit_is_reached(self):
        context = self.sample_context("long-owner")
        for job_id, name in (("20261101-000000-aaaaaa", "old.md"), ("20261122-000000-cccccc", "new.md"),
                             ("20261110-000000-bbbbbb", "mid.md")):
            self.stored_job(job_id, {"status": "completed", "write_paths": [name]}, context=context)
        result = self.control("products", "--owner", "long-owner", "--limit", "1")
        self.assertTrue(result["truncated"])
        self.assertEqual([Path(p).name for p in result["paths"]], ["new.md"])

    def test_products_exclude_symlinked_job_artifacts_and_resolve_product_paths(self):
        job = self.stored_job("linked", {"status": "completed", "write_paths": ["link.txt"]},
                              context=self.sample_context())
        target = self.cwd / "actual.txt"
        target.write_text("product")
        try:
            (self.cwd / "link.txt").symlink_to(target)
            (job / "last_message.txt").symlink_to(target)
            (job.parent / "alias").symlink_to(job, target_is_directory=True)
        except OSError as e:
            if os.name == "nt":
                self.skipTest(f"symlinks are unavailable: {e}")
            raise
        result = self.control("products", "--owner", "owner-a")
        self.assertEqual(set(result["paths"]), {str(target.resolve()), str((job / "args.json").resolve()),
                                               str((job / "result.json").resolve())})
        (job / "result.json").unlink()
        (job / "result.json").symlink_to(target)
        self.assertEqual(self.control("products", "--owner", "owner-a")["status"], "failed")

    def test_products_resolve_through_symlinked_directories_once_per_query(self):
        real = self.cwd / "real"
        (real / "deep").mkdir(parents=True)
        try:
            (self.cwd / "alias").symlink_to(real, target_is_directory=True)
            (real / "deep" / "back").symlink_to(self.cwd, target_is_directory=True)
        except OSError as e:
            if os.name == "nt":
                self.skipTest(f"symlinks are unavailable: {e}")
            raise
        self.stored_job("aliased", {"status": "completed", "write_paths": [
            "alias/deep/a.txt", "real/deep/a.txt", "alias/deep", "alias", "alias/deep/back", "alias/deep/back/b.txt",
            "alias/deep/../c.txt"]}, context=self.sample_context())
        result = self.control("products", "--owner", "owner-a")
        products = [p for p in result["paths"] if not p.startswith(str(Path(self.env["CODEX_RUNNER_HOME"]).resolve()))]
        expected = [str((real / "deep" / "a.txt").resolve()), str((self.cwd / "b.txt").resolve()),
                    str((real / "c.txt").resolve())]
        self.assertEqual(sorted(products), sorted(expected))

    def test_must_verify_is_preserved_and_validated_in_task_context(self):
        sys.path.insert(0, str(RUNNER.parent))
        from codex_runner import task_context

        context = {"owner": "owner", "task": "Test required criterion", "acceptance": ["Observed result"], "write": False}
        self.assertEqual(task_context({**context, "must_verify": [1]})["must_verify"], [1])
        self.assertNotIn("must_verify", task_context(context))
        for value in ([0], [2], [True], "1"):
            with self.subTest(value=value), self.assertRaisesRegex(ValueError, "must_verify"):
                task_context({**context, "must_verify": value})

    def test_model_ab_is_deterministic_and_reaches_the_fake_codex(self):
        sys.path.insert(0, str(RUNNER.parent))
        from codex_runner import select_ab_model

        models, share = ["model-A", "model-B"], 0.3
        ids = [f"20261118-120000-{i:06x}" for i in range(2000)]
        assigned = [select_ab_model(job_id, models, share) for job_id in ids]
        self.assertEqual(assigned, [select_ab_model(job_id, models, share) for job_id in ids])
        self.assertAlmostEqual(assigned.count(models[0]) / len(ids), share, delta=0.03)
        self.assertEqual(select_ab_model(ids[0], models, 0), models[1])
        self.assertEqual(select_ab_model(ids[0], models, 1), models[0])

        prompt = json.dumps({"prompt": "dispatch with A/B", "context": self.sample_context()})
        started = self.invoke("--context-json", "--model-ab", json.dumps([models, share]), prompt=prompt, command="start")
        result = self.control("status", started["job_id"], "--wait", "30")
        model = select_ab_model(started["job_id"], models, share)
        self.assertEqual(result["context"]["routing"], {"ab": True, "model": model})
        self.assertEqual(result["task_options"]["model"], model)
        argv = self.calls()[0]["argv"]
        self.assertEqual(argv[argv.index("-m") + 1], model)

    def test_model_ab_stats_summarize_marked_jobs_and_latest_thread_outcomes(self):
        script = RUNNER.parent.parent / "tools" / "model_ab_stats.py"
        root = Path(self.tmp.name) / "stats-jobs"

        def job(number, model="A", ab=True, thread=None, parent=None, result=None, review=None, day="20261118"):
            job_dir = root / f"{day}-120000-{number:06x}"
            job_dir.mkdir(parents=True)
            args = job_dir / "args.json"
            context = {**self.sample_context(), "routing": {"ab": ab, "model": model}}
            if parent:
                context["continuation"] = {"parent_job_id": parent}
            args.write_text(json.dumps({"context": context}), encoding="utf-8")
            os.utime(args, (100 + number, 100 + number))
            if result is not None:
                result = {**result, "thread_id": thread, "structured": {"summary": "private report body"}}
                (job_dir / "result.json").write_text(json.dumps(result), encoding="utf-8")
            if review:
                (job_dir / "reviews.json").write_text(json.dumps({"latest": {"status": review}}), encoding="utf-8")
            return job_dir.name

        done = {"status": "completed", "duration_s": 10, "criteria_counts": {"met": 1}}
        first = job(1, thread="T1", result={**done, "criteria_counts": {"not_met": 1, "blocked": 1}}, review="needs_changes")
        job(2, thread="T2", parent=first, result={"status": "failed", "error_kind": "model_refused", "duration_s": 20})
        job(3, thread="T3", result={**done, "duration_s": 30}, review="verified")
        job(4, thread="T3", result={**done, "duration_s": 40}, review="accepted_deviations")
        job(5)
        job(6, model="B", result=done, review="verified")
        job(7, model="excluded", ab=False, result=done)
        job(8, model="older", day="20261117", result=done)
        command = [sys.executable, "-B", str(script), "--jobs-dir", str(root), "--since", "20261118"]
        output = subprocess.check_output([*command, "--json"], encoding="utf-8")
        stats = json.loads(output)
        self.assertEqual(set(stats), {"A", "B"})
        self.assertEqual(stats["A"], {
            "tasks": 5, "execution_completion_rate": 0.6, "failure_reasons": {"model_refused": 1},
            "self_report_shares": {"met": 0.5, "blocked": 0.25, "not_met": 0.25},
            "review_shares": {"verified": 0.2, "accepted_deviations": 0.2, "needs_changes": 0.2},
            "threads": 3, "final_outcome_shares": {
                "verified": 0.0, "accepted_deviations": 1 / 3, "needs_changes": 1 / 3, "unreviewed": 1 / 3},
            "mean_rework_rounds": 2 / 3, "median_duration_s": 25.0, "model_refusals": 1,
        })
        self.assertEqual(stats["B"]["final_outcome_shares"]["verified"], 1)
        self.assertNotIn("private", output)
        text = subprocess.check_output(command, encoding="utf-8")
        self.assertIn("execution_completion_rate: 60.0%", text)
        self.assertNotIn("private", text)

    def test_verification_context_round_trips_without_becoming_a_continuation(self):
        context = {**self.sample_context(), "write": False, "verification_of": "original-1"}
        result = self.invoke("--context-json", "--model", "test-model", "--service-tier", "fast",
                             prompt=json.dumps({"prompt": "verify independently", "context": context}), command="start")
        result = self.control("status", result["job_id"], "--wait", "30")
        self.assertEqual(result["context"], context)
        self.assertEqual(result["task_options"], {"writable_roots": None, "use_user_config": False,
                                                 "effort": None, "model": "test-model", "service_tier": "fast"})
        listing = self.control("list", "--owner", "owner-a")["jobs"][0]
        self.assertEqual(listing["context"]["verification_of"], "original-1")
        self.assertIsNone(listing["parent_job_id"])
        self.assertEqual(listing["task_options"], result["task_options"])
        self.assertEqual(self.control("list", "--parent-job", "original-1")["total"], 0)
        self.assertNotIn("resume", self.calls()[0]["argv"])
        self.assertEqual(result["sandbox"], "read-only")
        self.assertIn('sandbox_mode="workspace-write"', self.calls()[0]["argv"])
        self.assertIn("--ephemeral", self.calls()[0]["argv"])

    def test_verification_schema_requires_severity_only_for_not_met(self):
        schema = RUNNER.parents[1] / "report.v2.schema.json"
        context = {**self.sample_context(), "write": False, "verification_of": "original-1"}
        report = self.sample_report(items_obtained=None, blockers=[])
        report["criteria"][0].update(status="not_met", severity="minor")
        fixture = self.cwd / "report.json"
        fixture.write_text(json.dumps(report), "utf-8")
        result = self.invoke("--context-json", "--schema", str(schema), mode="fixture_report",
                             env={"FAKE_REPORT": str(fixture)}, prompt=json.dumps({"prompt": "verify", "context": context}))
        self.assertEqual(result["structured"], report)
        argv = self.calls()[0]["argv"]
        effective = json.loads(Path(argv[argv.index("--output-schema") + 1]).read_text("utf-8"))
        items = effective["properties"]["criteria"]["items"]
        self.assertIn("anyOf", items)
        by_status = {status: row for row in items["anyOf"] for status in row["properties"]["status"]["enum"]}
        self.assertEqual(set(by_status), {"met", "not_met", "blocked"})
        for row in items["anyOf"]:
            self.assertEqual(set(row["required"]), set(row["properties"]))
            self.assertIs(row["additionalProperties"], False)
            self.assertEqual("severity" in row["required"], row["properties"]["status"]["enum"] == ["not_met"])
        self.assertEqual(by_status["not_met"]["properties"]["severity"]["enum"], ["substantive", "minor"])
        self.assertNotIn("severity", json.loads(schema.read_text("utf-8"))["properties"]["criteria"]["items"]["properties"])

    def test_verification_severity_preserves_legacy_reports_and_raw_counts(self):
        import codex_runner

        report = self.sample_report()
        row = report["criteria"][0]
        row["status"] = "not_met"
        context = {**self.sample_context(), "write": False, "verification_of": "original-1"}
        value = {"status": "completed", "structured": report, "context": context}
        for severity, state, review in ((None, "needs_fix", "needs_attention"),
                                        ("substantive", "needs_fix", "needs_attention"),
                                        ("minor", "clear", "needs_verification")):
            if severity:
                row["severity"] = severity
            with self.subTest(severity=severity):
                summary = codex_runner.review_summary(value)
                self.assertEqual(summary["report_status"], "valid")
                self.assertEqual(summary["criteria_counts"], {"met": 0, "not_met": 1, "blocked": 0})
                self.assertEqual(summary["review_status"], review)
                self.assertEqual(codex_runner.blocking_summary(value)["state"], state)
        self.assertEqual(codex_runner.blocking_summary({**value, "context": self.sample_context()})["state"], "needs_fix")
        row["severity"] = "other"
        self.assertFalse(codex_runner.valid_report(report))

    def test_list_counts_minor_only_on_verification_jobs(self):
        context = self.sample_context()
        verification = {**context, "write": False, "verification_of": "original"}
        report = self.sample_report()
        value = {"status": "completed", "structured": report}
        report["criteria"][0]["status"] = "not_met"
        self.stored_job("legacy", value, context=verification)
        report["criteria"][0]["severity"] = "minor"
        self.stored_job("original", value, context=context)
        self.stored_job("check", value, context=verification)
        jobs = {job["job_id"]: job for job in self.control("list", "--owner", "owner-a")["jobs"]}
        self.assertEqual(jobs["check"].get("minor_count"), 1)
        self.assertEqual(jobs["check"]["criteria_counts"]["not_met"], 1)
        self.assertNotIn("minor_count", jobs["original"])
        self.assertNotIn("minor_count", jobs["legacy"])
        history = self.control("list", "--owner", "owner-a", "--rework-for", "original")
        rows = {job["job_id"]: job for job in history["jobs"]}
        self.assertEqual(rows["check"]["structured"], report)
        self.assertEqual(rows["check"]["minor_count"], 1)
        self.assertNotIn("structured", rows["original"])

    def test_rework_and_closeout_lists_flag_corrupt_verification_for_this_owner(self):
        context = self.sample_context()
        verification = {**context, "write": False, "verification_of": "SOURCE-1"}
        self.stored_job("SOURCE-1", {"status": "completed", "structured": self.sample_report()}, context=context)
        report = self.sample_report()
        report["criteria"][0].update(status="not_met", severity="minor")
        value = {"status": "completed", "structured": report}
        self.stored_job("oldMinor", value, context=verification)
        foreign = self.stored_job("foreign", value, context={**verification, "owner": "owner-b"})
        (foreign / "result.json").write_text("{", "utf-8")
        args = ("list", "--owner", "owner-a")
        self.assertTrue(self.control(*args, "--rework-for", "SOURCE-1")["eof"])
        broken = self.stored_job("newCorrupt", value, context=verification)
        (broken / "result.json").write_text("{", "utf-8")
        self.assertEqual(self.control("status", "newCorrupt")["error_kind"], "invalid_record")
        for filters in [("--rework-for", "SOURCE-1"), ("--started-between", "0", str(time.time() + 10))]:
            with self.subTest(filters=filters):
                page = self.control(*args, *filters)
                self.assertFalse(page["eof"])
                self.assertIsNone(page.get("next_offset"))
                self.assertEqual({job["job_id"] for job in page["jobs"]}, {"SOURCE-1", "oldMinor"})

    def test_rework_and_closeout_lists_keep_zero_attempts(self):
        self.stored_job("unstarted", {"status": "failed", "error_kind": "lock_timeout", "attempts": 0},
                        context=self.sample_context())
        for filters in [("--rework-for", "unstarted"), ("--started-between", "0", str(time.time() + 10))]:
            with self.subTest(filters=filters):
                page = self.control("list", "--owner", "owner-a", *filters)
                self.assertEqual(page["jobs"][0]["attempts"], 0)

    def test_planner_check_does_not_discount_minor_findings(self):
        import codex_runner

        report = self.sample_report()
        report["criteria"][0].update(status="not_met", severity="minor")
        context = {**self.sample_context(), "write": False, "verification_of": "child",
                   "routing": {"planner_verify_parent": "parent"}}
        value = {"status": "completed", "structured": report, "context": context}
        self.assertEqual(codex_runner.review_summary(value)["review_status"], "needs_attention")
        self.assertEqual(codex_runner.blocking_summary(value)["state"], "needs_fix")

    def test_output_groups_verification_indices_without_changing_raw_pages(self):
        report = self.sample_report(criteria=[
            {"criterion": "format", "status": "not_met", "severity": "minor", "evidence": "layout"},
            {"criterion": "count", "status": "not_met", "evidence": "224"},
        ])
        context = {**self.sample_context(), "write": False, "verification_of": "source"}
        jd = self.stored_job("graded", {"status": "completed", "structured": report}, context=context)
        raw = json.dumps(report)
        (jd / "last_message.txt").write_text(raw, "utf-8")
        page = self.control("output", jd.name, "--artifact", "report", "--limit", "40")
        self.assertEqual(page["text"], raw[:40])
        self.assertEqual(page["verification_issues"], {"substantive": [2], "minor": [1]})

    def test_rework_list_preserves_needs_changes_before_later_closeout(self):
        jd = self.stored_job("rework", {"status": "completed", "structured": self.sample_report()},
                             context=self.sample_context())
        opened = self.sample_review(status="needs_changes", criteria=[
            {"index": 1, "status": "not_met", "evidence": "incorrect count"}])
        first = self.submit_review(jd.name, opened)["verification"]
        last = self.submit_review(jd.name, self.sample_review())["verification"]
        job = self.control("list", "--owner", "owner-a")["jobs"][0]
        self.assertEqual(job["review_timeline"], [{"time": row["time"], "status": row["status"]}
                                                 for row in [first, last]])

    def test_verification_context_rejects_invalid_identifiers_without_spawning(self):
        for value in (None, True, 1, [], {}, "", "../job", "has space", "job/name"):
            with self.subTest(value=value):
                context = {**self.sample_context(), "verification_of": value}
                result = self.invoke("--context-json", prompt=json.dumps({"prompt": "verify", "context": context}))
                self.assertEqual(result["error_kind"], "bad_arguments")
        self.assertEqual(self.calls(), [])

    def test_historical_results_recover_model_options_from_task_metadata(self):
        old_options = {"writable_roots": None, "use_user_config": False, "effort": "high"}
        self.stored_job("historical", {"status": "completed", "task_options": old_options},
                        context=self.sample_context(), model="original-model", service_tier="fast", effort="high")
        expected = {**old_options, "model": "original-model", "service_tier": "fast"}
        self.assertEqual(self.control("status", "historical")["task_options"], expected)
        self.assertEqual(self.control("list", "--owner", "owner-a")["jobs"][0]["task_options"], expected)

    def test_reports_accept_legacy_and_strict_optional_blockers(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        self.assertTrue(codex_runner.valid_report(self.sample_report()))
        for kind in ("user_input", "task_conflict", "environment", "implementation"):
            blocker = self.blocker(kind)
            self.assertTrue(codex_runner.valid_report(self.sample_report(blockers=[blocker])))
        invalid = [None, {}, [None], [self.blocker(id=" ")], [self.blocker(message="")],
                   [self.blocker(kind="other")], [self.blocker(question="")], [self.blocker(resolution=None)],
                   [self.blocker(extra=True)], [{k: v for k, v in self.blocker().items() if k != "resolution"}]]
        for blockers in invalid:
            with self.subTest(blockers=blockers):
                self.assertFalse(codex_runner.valid_report(self.sample_report(blockers=blockers)))
        self.assertFalse(codex_runner.valid_report(self.sample_report(unrelated=[])))
        # items_obtained (report.v2) is optional so older reports stay valid; when present it is a count or null.
        for count in (0, 40, None):
            self.assertTrue(codex_runner.valid_report(self.sample_report(items_obtained=count)))
        for count in (-1, "0", 1.5, True):
            with self.subTest(items_obtained=count):
                self.assertFalse(codex_runner.valid_report(self.sample_report(items_obtained=count)))

    def test_duplicate_blocker_ids_cannot_be_reported_or_saved(self):
        blockers = [self.blocker(), self.blocker("environment", question="")]
        self.stored_job("duplicate-report", {"status": "completed", "structured": self.sample_report(blockers=blockers)},
                        context=self.sample_context())
        value = self.control("status", "duplicate-report")
        self.assertEqual(value["report_status"], "invalid")
        self.assertEqual(value["blocking"]["state"], "unclassified")

        jd = self.stored_job("duplicate-review", {"status": "completed", "structured": self.sample_report()},
                             context=self.sample_context())
        review = self.sample_review(status="needs_changes", blockers=[blockers[0]])
        self.assertEqual(self.submit_review(jd.name, review)["verification_status"], "needs_changes")
        original = (jd / "reviews.json").read_bytes()
        self.assertEqual(self.submit_review(jd.name, {**review, "blockers": blockers})["error_kind"], "bad_arguments")
        self.assertEqual((jd / "reviews.json").read_bytes(), original)

        blockers[1]["id"] = " b1 "
        value = self.submit_review(jd.name, {**review, "blockers": blockers})
        self.assertEqual([b["id"] for b in value["verification"]["blockers"]], ["b1", " b1 "])

    def test_status_and_list_classify_only_explicit_blockers(self):
        pairs = [("user_input", "needs_input", "ask_user"), ("task_conflict", "needs_input", "ask_user"),
                 ("environment", "waiting_environment", "wait_condition"), ("implementation", "needs_fix", "resume_fix")]
        for kind, state, action in pairs:
            self.stored_job(kind, {"status": "completed", "structured": self.sample_report(blockers=[self.blocker(kind)])})
            value = self.control("status", kind)
            self.assertEqual(value["blocking"]["state"], state)
            self.assertEqual(value["blocking"]["next_action"], action)
            self.assertEqual(value["blocking"]["questions"],
                             [{"id": "b1", "question": "Which option?"}] if kind in ("user_input", "task_conflict") else [])
            self.assertEqual(value["review_status"], "needs_attention")
        self.stored_job("legacy-blocked", {"status": "completed", "structured": self.sample_report(
            criteria=[{"criterion": "one", "status": "blocked", "evidence": "environment user input implementation"}])})
        legacy = self.control("status", "legacy-blocked")
        self.assertEqual(legacy["blocking"]["state"], "unclassified")
        self.stored_job("resolution-hint", {"status": "completed", "structured": self.sample_report(
            blockers=[self.blocker(resolution="Choose option A or B")])})
        self.assertEqual(self.control("status", "resolution-hint")["blocking"]["state"], "needs_input")
        self.stored_job("active", None)
        self.assertEqual(self.control("status", "active")["blocking"]["state"], "running")
        listing = self.control("list")
        for item in listing["jobs"]:
            self.assertEqual(item["blocking"], self.control("status", item["job_id"])["blocking"])

    def test_blocking_summary_closed_and_needs_changes_replace_old_blockers(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        old = self.blocker()
        base = {"status": "completed", "structured": self.sample_report(blockers=[old])}
        for status in ("verified", "accepted_deviations"):
            with self.subTest(status=status):
                value = {**base, "verification_status": status,
                         "verification": {"status": status, "blockers": [old]}}
                self.assertEqual(codex_runner.blocking_summary(value),
                                 {"state": "clear", "next_action": "done", "blockers": [], "questions": []})
        for review in ({"status": "needs_changes"}, {"status": "needs_changes", "blockers": []}):
            self.assertEqual(codex_runner.blocking_summary({**base, "verification": review}),
                             {"state": "needs_fix", "next_action": "resume_fix", "blockers": [], "questions": []})
        self.assertEqual(codex_runner.blocking_summary({**base, "verification_status": "needs_changes"}),
                         {"state": "needs_fix", "next_action": "resume_fix", "blockers": [], "questions": []})
        blocker = self.blocker("environment", resolution="wait for service")
        changed = codex_runner.blocking_summary({**base, "verification_status": "needs_changes",
                                               "verification": {"blockers": [blocker]}})
        self.assertEqual(changed, {"state": "waiting_environment", "next_action": "wait_condition",
                                   "blockers": [blocker], "questions": []})

    def test_blocking_summary_inspection_has_priority_over_typed_questions(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        base = {"status": "completed", "structured": self.sample_report(blockers=[self.blocker()])}
        cases = [{"status": "unknown"}, {"status": "monitor_failed"}, {"execution_status": "unknown"},
                 {"error_kind": "unknown_job"}, {"error_kind": "bridge_error"}, {"error_kind": "invalid_record"},
                 {"verification_status": "invalid"}, {"verification_status": "unknown"},
                 {"report_status": "invalid"}, {"verification": {"blockers": None}},
                 {"verification_status": "verified", "execution_status": "unknown"},
                 {"verification_status": "verified", "verification": {"blockers": None}}]
        for changes in cases:
            with self.subTest(changes=changes):
                result = codex_runner.blocking_summary({**base, **changes})
                self.assertEqual((result["state"], result["next_action"]), ("unclassified", "inspect_report"))
        running = codex_runner.blocking_summary({**base, "status": "running"})
        self.assertEqual((running["state"], running["next_action"]), ("running", "wait"))

    def test_blocking_summary_distinguishes_unmet_and_unclassified_criteria(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        for status, state, action in (("met", "clear", "verify"), ("not_met", "needs_fix", "resume_fix"),
                                      ("blocked", "unclassified", "inspect_report")):
            with self.subTest(status=status):
                report = self.sample_report(criteria=[{"criterion": "one", "status": status, "evidence": "checked"}])
                self.assertEqual(codex_runner.blocking_summary({"status": "completed", "structured": report}),
                                 {"state": state, "next_action": action, "blockers": [], "questions": []})
        base = {"status": "completed", "structured": self.sample_report()}
        for changes in ({"status": "failed"}, {"status": "cancelled"}, {"structured": None},
                        {"structured": self.sample_report(unresolved=["remaining"])},
                        {"context": {**self.sample_context(), "acceptance": ["one", "two"]}}):
            with self.subTest(changes=changes):
                result = codex_runner.blocking_summary({**base, **changes})
                self.assertEqual((result["state"], result["next_action"]), ("unclassified", "inspect_report"))

    def test_blocking_summary_only_user_and_conflict_blockers_supply_questions(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        blockers = [self.blocker(kind, id=kind) for kind in ("implementation", "environment", "user_input", "task_conflict")]
        base = {"status": "completed", "structured": self.sample_report(blockers=blockers)}
        result = codex_runner.blocking_summary(base)
        self.assertEqual((result["state"], result["next_action"]), ("needs_input", "ask_user"))
        self.assertEqual(result["questions"], [{"id": b["id"], "question": b["question"]} for b in blockers[2:]])
        for selected, state, action in ((blockers[:1], "needs_fix", "resume_fix"),
                                        (blockers[:2], "waiting_environment", "wait_condition")):
            result = codex_runner.blocking_summary({**base, "structured": self.sample_report(blockers=selected)})
            self.assertEqual((result["state"], result["next_action"]), (state, action))
            self.assertEqual(result["questions"], [])
        self.assertEqual(codex_runner.blocking_summary({"status": "completed", "report": base["structured"]}),
                         codex_runner.blocking_summary(base))

    def test_review_summary_flags_blockers_even_when_every_criterion_is_met(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        for kind in ("user_input", "task_conflict", "environment", "implementation"):
            with self.subTest(kind=kind):
                report = self.sample_report(blockers=[self.blocker(kind, resolution="proposed remedy")])
                result = codex_runner.review_summary({"status": "completed", "structured": report})
                self.assertEqual(result["criteria_counts"], {"met": 1, "not_met": 0, "blocked": 0})
                self.assertEqual(result["review_status"], "needs_attention")

    def test_continuation_retains_permissions_and_filters_without_listing_answers(self):
        context = {**self.sample_context(), "continuation": {"parent_job_id": "parent-1",
                   "answers": [{"id": "b1", "answer": "private answer"}], "resolution": "use option A"}}
        envelope = json.dumps({"prompt": "continue", "context": context})
        user_config = ["--use-user-config"] if os.name != "nt" else []
        started = self.invoke("--context-json", "--sandbox", "danger-full-access", "--writable-root", str(self.cwd),
                              *user_config, "--effort", "high", "--resume", "thread-parent", prompt=envelope,
                              command="start")
        value = self.control("status", started["job_id"], "--wait", "30")
        self.assertEqual(value["context"], context)
        self.assertEqual(value["sandbox"], "danger-full-access")
        options = {"writable_roots": [str(self.cwd)], "use_user_config": bool(user_config), "effort": "high"}
        self.assertEqual(value["task_options"], options)
        self.stored_job("unrelated", {"status": "completed", "thread_id": "different"}, context=self.sample_context())
        listing = self.control("list", "--parent-job", "parent-1", "--thread-id", "thread-1")
        self.assertEqual([j["job_id"] for j in listing["jobs"]], [started["job_id"]])
        self.assertEqual(listing["jobs"][0]["parent_job_id"], "parent-1")
        self.assertNotIn("private answer", json.dumps(listing))
        self.assertNotIn("answers", json.dumps(listing))
        self.assertEqual(self.control("list", "--thread-id", "missing")["total"], 0)
        for continuation in (None, {}, {**context["continuation"], "parent_job_id": "../escape"},
                             {**context["continuation"], "answers": [{"id": "b", "answer": ""}]},
                             {**context["continuation"], "extra": True},
                             {**context["continuation"], "answers": [{"id": "b", "answer": "a"}] * 2}):
            bad = {**context, "continuation": continuation}
            self.assertEqual(self.invoke("--context-json", prompt=json.dumps({"prompt": "x", "context": bad}))["error_kind"],
                             "bad_arguments")

    def test_report_accepted_is_closed_but_not_verified(self):
        job = self.stored_job("report-only", {"status": "completed", "structured": self.sample_report()},
                              context=self.sample_context())
        review = self.sample_review(status="report_accepted", notes="未核验（核验已暂停）")
        value = self.submit_review(job.name, review)
        self.assertEqual(value.get("verification_status"), "report_accepted")
        self.assertEqual(value["blocking"]["state"], "clear")
        self.assertEqual(self.control("status", job.name)["verification"]["notes"], review["notes"])
        self.assertEqual(self.control("list")["jobs"][0]["verification_status"], "report_accepted")
        review["criteria"][0]["status"] = "not_met"
        self.assertEqual(self.submit_review(job.name, review)["error_kind"], "bad_arguments")

    def test_independent_reviews_preserve_reports_and_close_attention(self):
        report = self.sample_report(deviations=["Used another implementation"])
        jd = self.stored_job("reviewed", {"status": "completed", "structured": report}, context=self.sample_context(),
                             scope=["allowed"])
        raw = json.loads((jd / "result.json").read_text("utf-8"))
        raw["files_changed"] = [{"path": "outside.txt", "change": "modified"}]
        (jd / "result.json").write_text(json.dumps(raw), "utf-8")
        (jd / "last_message.txt").write_text(json.dumps(report), "utf-8")
        originals = [(jd / name).read_bytes() for name in ("result.json", "last_message.txt")]
        self.assertEqual(self.control("status", jd.name)["verification_status"], "unreviewed")
        changes = self.sample_review(status="needs_changes", criteria=[{"index": 1, "status": "not_met", "evidence": "fails"}])
        value = self.submit_review(jd.name, changes)
        self.assertEqual(value["verification_status"], "needs_changes")
        missing_scope = self.sample_review(status="accepted_deviations", accepted_deviations=[
            {"kind": "reported", "index": 1, "evidence": "within acceptance"}])
        self.assertEqual(self.submit_review(jd.name, missing_scope)["error_kind"], "bad_arguments")
        passing = {**missing_scope, "accepted_deviations": [*missing_scope["accepted_deviations"],
                   {"kind": "scope", "index": 1, "evidence": "outside file is intended"}]}
        value = self.submit_review(jd.name, passing, reviewer="reviewer-b")
        self.assertEqual(value["verification_status"], "accepted_deviations")
        self.assertEqual(value["blocking"]["state"], "clear")
        self.assertEqual(value["review_status"], "needs_attention")
        self.assertEqual(value["structured"], report)
        self.assertEqual(value["verification"]["reviewer"], "reviewer-b")
        self.assertIsInstance(value["verification"]["time"], float)
        history = json.loads((jd / "reviews.json").read_text("utf-8"))
        self.assertEqual(len(history["history"]), 2)
        self.assertEqual(history["latest"], value["verification"])
        self.assertEqual([(jd / name).read_bytes() for name in ("result.json", "last_message.txt")], originals)
        self.assertEqual(self.control("list", "--needs-attention")["total"], 0)
        self.assertEqual(self.control("list")["jobs"][0]["verification"], value["verification"])

    def test_review_rejects_all_met_needs_changes_without_gaps(self):
        for i, review_fields in enumerate(({}, {"blockers": []})):
            with self.subTest(case=i):
                jd = self.stored_job(f"inconsistent-review-{i}",
                                     {"status": "completed", "structured": self.sample_report()},
                                     context=self.sample_context())
                original = (jd / "result.json").read_bytes()
                review = self.sample_review(status="needs_changes", notes="The audited product has defects",
                                            **review_fields)
                result = self.submit_review(jd.name, review)
                self.assertEqual(result["error_kind"], "bad_arguments")
                self.assertRegex(result["error"], r"所有验收项都 met.*不能记 needs_changes.*notes.*verified.*not_met.*blocker.*证据")
                self.assertFalse((jd / "reviews.json").exists())
                for status in ("verified", "accepted_deviations"):
                    value = self.submit_review(jd.name, {**review, "status": status})
                    self.assertEqual(value["verification_status"], status)
                    self.assertEqual(value["verification"]["notes"], review["notes"])
                self.assertEqual((jd / "result.json").read_bytes(), original)

    def test_accepted_deviations_can_accept_an_open_criterion_only_with_a_reason(self):
        report = self.sample_report(criteria=[{"criterion": "Criterion one", "status": "blocked", "evidence": "no access"}])
        jd = self.stored_job("accept-open", {"status": "completed", "structured": report}, context=self.sample_context())
        base = self.sample_review(status="accepted_deviations")
        open_entry = {"index": 1, "status": "blocked", "evidence": "still blocked"}
        # Without a reason a passing review still needs every criterion met.
        self.assertRegex(self.submit_review(jd.name, {**base, "criteria": [open_entry]})["error"], "Passing review requires all criteria met")
        # accepted is only for accepted_deviations and only on a criterion that is not met.
        for status, entry in (("verified", {**open_entry, "accepted": "owner accepts"}),
                              ("accepted_deviations", {"index": 1, "status": "met", "evidence": "ok", "accepted": "x"}),
                              ("accepted_deviations", {**open_entry, "accepted": "  "})):
            self.assertRegex(self.submit_review(jd.name, {**base, "status": status, "criteria": [entry]})["error"], "accepted is only")
        value = self.submit_review(jd.name, {**base, "criteria": [{**open_entry, "accepted": "owner accepts the gap"}]})
        self.assertEqual(value["verification_status"], "accepted_deviations")
        self.assertEqual(value["verification"]["criteria"][0]["accepted"], "owner accepts the gap")
        groups = self.control("summary", "--job-id", "accept-open")["groups"]
        self.assertEqual(groups[0]["accepted_open"], [{"index": 1, "status": "blocked"}])
        # An older record without the field stays readable.
        self.assertEqual(self.control("status", "accept-open")["verification_status"], "accepted_deviations")

    def test_review_report_rows_follow_the_criteria_rules(self):
        # A report with more rows than acceptance criteria: row 3 is flagged and matches no criterion.
        report = self.sample_report(criteria=[{"criterion": "Criterion one", "status": "met", "evidence": "ok"},
                                              {"criterion": "sample a", "status": "met", "evidence": "ok"},
                                              {"criterion": "sample b", "status": "not_met", "evidence": "wrong"}])
        jd = self.stored_job("extra-rows", {"status": "completed", "structured": report}, context=self.sample_context())
        base = self.sample_review(status="accepted_deviations")
        row = {"row": 3, "status": "not_met", "evidence": "still wrong"}
        for rows in ([{**row, "row": 4}], [row, row], [{**row, "evidence": " "}], [{**row, "extra": 1}]):
            self.assertRegex(self.submit_review(jd.name, {**base, "report_rows": rows})["error"], "report_rows entries")
        self.assertRegex(self.submit_review(jd.name, {**base, "report_rows": [row]})["error"], "Passing review requires all criteria met")
        # needs_changes with every criterion met is legitimate when a report row stays open.
        self.assertEqual(self.submit_review(jd.name, {**base, "status": "needs_changes", "report_rows": [row]})["verification_status"], "needs_changes")
        value = self.submit_review(jd.name, {**base, "report_rows": [{**row, "accepted": "owner accepts"}]})
        self.assertEqual(value["verification_status"], "accepted_deviations")
        self.assertEqual(self.control("summary", "--job-id", "extra-rows")["groups"][0]["accepted_open"], [{"row": 3, "status": "not_met"}])

    def test_status_reports_when_the_job_started_and_finished(self):
        jd = self.stored_job("timed", {"status": "completed", "structured": self.sample_report()}, context=self.sample_context())
        os.utime(jd / "args.json", (1000, 1000))
        os.utime(jd / "result.json", (2000, 2000))
        value = self.control("status", "timed")
        self.assertEqual((value["started_at"], value["finished_at"]), (1000, 2000))

    def test_context_routing_is_optional_and_typed(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner
        ok = {**self.sample_context(), "routing": {"continuation_mode": "fresh", "parent_thread_id": "T", "superseded_threads": ["A"], "fresh": True}}
        self.assertEqual(codex_runner.task_context(ok)["routing"]["continuation_mode"], "fresh")
        with self.assertRaises(ValueError):
            codex_runner.task_context({**self.sample_context(), "routing": {"bad": {"nested": 1}}})

    def test_owner_decision_context_requires_complete_typed_metadata(self):
        import codex_runner

        base = {"parent_job_id": "parent", "answers": [], "resolution": "use option A"}
        decision = {"decided_by": "planner", "decision_basis": "standing_authorization",
                    "decided_at": 1795050000.5, "resolves": ["choice-1"]}
        validate = lambda continuation: codex_runner.task_context({**self.sample_context(), "continuation": continuation})
        self.assertEqual(validate({**base, **decision})["continuation"], {**base, **decision})
        for invalid in ({"decided_by": "planner"}, {**decision, "decided_by": "owner"},
                        {**decision, "decided_at": True}, {**decision, "decided_at": float("nan")},
                        {**decision, "resolves": [""]}, {**decision, "resolves": ["choice-1", "choice-1"]},
                        {**decision, "extra": "invalid"}):
            with self.assertRaises(ValueError):
                validate({**base, **invalid})
        with self.assertRaises(ValueError):
            validate({**base, **decision, "resolution": ""})

    def test_owner_only_review_requires_an_accepted_open_entry(self):
        import codex_runner

        source = {"context": self.sample_context(), "structured": self.sample_report()}
        review = self.sample_review(status="accepted_deviations")
        blocked = {"index": 1, "status": "blocked", "evidence": "pending", "accepted": "accepted",
                   "owner_only": "spending"}
        codex_runner.validate_review({**review, "criteria": [blocked]}, source, submitting=True)
        for invalid in ({**blocked, "accepted": ""}, {**blocked, "owner_only": []},
                        {**blocked, "owner_only": "unknown"}, {**blocked, "status": "met"},
                        {key: value for key, value in blocked.items() if key != "accepted"}):
            with self.assertRaises(ValueError):
                codex_runner.validate_review({**review, "criteria": [invalid]}, source, submitting=True)
        row = {**blocked, "row": 2}
        del row["index"]
        source["structured"]["criteria"].append({"criterion": "Extra check", "status": "blocked", "evidence": "pending"})
        codex_runner.validate_review({**review, "report_rows": [row]}, source, submitting=True)
        with self.assertRaises(ValueError):
            codex_runner.validate_review({**review, "report_rows": [{**row, "owner_only": "unknown"}]}, source, submitting=True)

    @unittest.skipUnless(shutil.which("node"), "requires Node to capture the plugin envelope")
    def test_context_envelope_from_plugin_with_explicit_effort(self):
        import codex_runner

        plugin = """
            import { apply } from './index.mjs';
            let runTool;
            apply({
              tools: { register(tool) { if (tool.name === 'codex_run') runTool = tool; }, guard() {} },
              on() {},
            }, { closeoutGuard: false, autoVerify: 'off' }, async (_config, argv, { stdin }) => {
              if (argv[0] !== 'start') throw new Error(argv[0]);
              process.stdout.write(stdin);
              return { status: 'completed', job_id: 'J1' };
            });
            await runTool.execute({
              task: 'Check the result', acceptance: ['Result is valid'], write: false,
              effort: 'high', effort_reason: 'prior_rework',
            }, { agent: { id: 'S1', session: { header: { cwd: process.cwd() }, log: [] } } });
        """
        captured = subprocess.run(["node", "--input-type=module", "-e", plugin], cwd=RUNNER.parent.parent,
                                  env={**self.env, "LOCALAPPDATA": self.tmp.name}, capture_output=True, check=True, timeout=15)
        args = argparse.Namespace(context_json=True)
        with mock.patch.object(sys, "stdin", io.TextIOWrapper(io.BytesIO(captured.stdout), encoding="utf-8")):
            self.assertTrue(codex_runner.read_task_input(args, argparse.ArgumentParser()))
        self.assertEqual(args.context["routing"], {
            "effort_requested": "high", "effort_reason": "prior_rework", "effort_applied": "high",
        })

    def test_stored_all_met_needs_changes_stays_readable_and_appendable(self):
        jd = self.stored_job("legacy-inconsistent-review",
                             {"status": "completed", "structured": self.sample_report()},
                             context=self.sample_context())
        old = {**self.sample_review(status="needs_changes", notes="written before the check"),
               "reviewer": "planner", "time": 1.0}
        (jd / "reviews.json").write_text(json.dumps({"history": [old], "latest": old}), "utf-8")
        value = self.submit_review(jd.name, self.sample_review(status="verified"))
        self.assertEqual(value["verification_status"], "verified")
        history = json.loads((jd / "reviews.json").read_text("utf-8"))["history"]
        self.assertEqual([entry["status"] for entry in history], ["needs_changes", "verified"])

    def test_needs_changes_still_records_unmet_blocked_or_unaccepted_gaps(self):
        acceptance = ["First criterion", "Second criterion"]
        criteria = [{"index": i, "status": "met", "evidence": "checked"} for i in (1, 2)]
        report = self.sample_report(criteria=[{"criterion": item, "status": "met", "evidence": "checked"}
                                             for item in acceptance])
        cases = [(status, {}, {"criteria": [criteria[0], {**criteria[1], "status": status}]})
                 for status in ("not_met", "blocked")]
        cases += [("blocker", {}, {"blockers": [self.blocker("implementation", resolution="Fix the gap")]}),
                  ("reported", {"structured": {**report, "deviations": ["unconfirmed deviation"]}}, {}),
                  ("scope", {"out_of_scope": ["outside.txt"]}, {}),
                  ("scope-files", {"files_changed": [{"path": "outside.txt", "change": "modified"}]}, {}),
                  ("partial", {"structured": {**report, "deviations": ["accepted deviation"]},
                               "out_of_scope": ["outside.txt"]},
                   {"accepted_deviations": [{"kind": "reported", "index": 1, "evidence": "explicitly accepted"}]}),
                  ("accepted", {"structured": {**report, "deviations": ["accepted deviation"]},
                                "out_of_scope": ["outside.txt"]},
                   {"accepted_deviations": [{"kind": kind, "index": 1, "evidence": "explicitly accepted"}
                                            for kind in ("reported", "scope")]})]
        for name, result_fields, review_fields in cases:
            with self.subTest(case=name):
                jd = self.stored_job(f"review-gap-{name}",
                                     {"status": "completed", "structured": report, **result_fields},
                                     context={**self.sample_context(), "acceptance": acceptance}, scope=["allowed"])
                review = self.sample_review(status="needs_changes", criteria=criteria)
                review.update(review_fields)
                value = self.submit_review(jd.name, review)
                self.assertEqual(value["verification_status"], "needs_changes")
                saved = {k: value["verification"][k] for k in review}
                self.assertEqual(saved, review)
                self.assertEqual(json.loads((jd / "reviews.json").read_text("utf-8"))["latest"], value["verification"])

    def test_review_deviation_errors_list_allowed_missing_and_extra_indexes(self):
        report = self.sample_report(deviations=["First deviation", "Second deviation"])
        self.stored_job("review-hints", {"status": "completed", "structured": report,
                        "files_changed": [{"path": "outside.txt", "change": "modified"}]},
                        context=self.sample_context(), scope=["allowed"])
        allowed = "[('reported', 1), ('reported', 2), ('scope', 1)]"
        cases = [([{"kind": "scope", "index": 2, "evidence": "checked"},
                   {"kind": "reported", "index": 1, "evidence": "checked"}],
                  "[('reported', 2), ('scope', 1)]", "[('scope', 2)]"),
                 ([], allowed, "[]"),
                 ([{"kind": "scope", "index": [], "evidence": "checked"}], allowed, "[]")]
        for deviations, missing, extra in cases:
            with self.subTest(deviations=deviations):
                result = self.submit_review("review-hints", self.sample_review(accepted_deviations=deviations))
                self.assertEqual(result["error_kind"], "bad_arguments")
                self.assertIn(f"allowed={allowed}, missing={missing}, extra={extra}", result["error"])

    def test_review_criteria_errors_list_count_out_of_range_duplicate_and_missing_indexes(self):
        acceptance = [f"验收 {i}：" + "原文😀" * 25 for i in range(1, 19)]
        report = self.sample_report(criteria=[{"criterion": item, "status": "met", "evidence": "checked"}
                                             for item in acceptance])
        cases = [(list(range(1, 20)), [19], [], []),
                 ([*range(1, 18), 17], [], [17], [18]),
                 ([19, 0, 19, *range(3, 19)], [0, 19], [19], [1, 2]),
                 ([], [], [], list(range(1, 19)))]
        for source in ("context", "legacy"):
            task = {"context": {**self.sample_context(), "acceptance": acceptance}} if source == "context" else {}
            jd = self.stored_job(f"criteria-hints-{source}", {"status": "completed", "structured": report}, **task)
            for indexes, outside, duplicates, missing in cases:
                with self.subTest(source=source, indexes=indexes):
                    criteria = [{"index": i, "status": "met", "evidence": "checked"} for i in indexes]
                    result = self.submit_review(jd.name, self.sample_review(criteria=criteria))
                    self.assertEqual(result["error_kind"], "bad_arguments")
                    self.assertIn(f"acceptance_count=18, out_of_range={outside}, duplicates={duplicates}, "
                                  f"missing={missing}", result["error"])
                    snippets = {i: acceptance[i - 1][:60] for i in missing}
                    self.assertIn(f"missing_criteria={snippets}", result["error"])
                    self.assertFalse((jd / "reviews.json").exists())
            criteria = [{"index": i, "status": "met", "evidence": "checked"} for i in range(18, 0, -1)]
            result = self.submit_review(jd.name, self.sample_review(criteria=criteria))
            self.assertEqual(result["verification_status"], "verified")
            self.assertEqual(result["verification"]["criteria"], criteria)
            self.assertEqual(result["structured"], report)

    def test_review_blockers_drive_continuation_questions_without_rewriting_report(self):
        report = self.sample_report()
        self.stored_job("review-blocked", {"status": "completed", "structured": report}, context=self.sample_context())
        review = self.sample_review(status="needs_changes", blockers=[self.blocker("task_conflict")])
        value = self.submit_review("review-blocked", review)
        self.assertEqual(value["blocking"]["state"], "needs_input")
        self.assertEqual(value["blocking"]["questions"], [{"id": "b1", "question": "Which option?"}])
        self.assertEqual(value["structured"], report)
        self.assertEqual(value["review_status"], "needs_verification")
        self.assertEqual(self.control("list", "--needs-attention")["total"], 1)
        value = self.submit_review("review-blocked", self.sample_review())
        self.assertEqual(value["blocking"]["state"], "clear")
        self.assertEqual(value["blocking"]["questions"], [])

    def test_invalid_report_cannot_hide_real_deviation_acknowledgements(self):
        report = self.sample_report(deviations=["real deviation"], unrelated="invalidates report")
        self.stored_job("invalid-deviations", {"status": "completed", "structured": report}, context=self.sample_context())
        self.assertEqual(self.submit_review("invalid-deviations", self.sample_review())["error_kind"], "bad_arguments")
        review = self.sample_review(accepted_deviations=[{"kind": "reported", "index": 1, "evidence": "assessed"}])
        value = self.submit_review("invalid-deviations", review)
        self.assertEqual(value["verification_status"], "verified")
        self.assertEqual(value["report_status"], "invalid")

    def test_reviews_require_real_acceptance_coverage_and_strict_decisions(self):
        context = {**self.sample_context(), "acceptance": ["one", "two"]}
        self.stored_job("coverage", {"status": "completed", "structured": self.sample_report()}, context=context)
        self.assertEqual(self.submit_review("coverage", self.sample_review())["error_kind"], "bad_arguments")
        complete = self.sample_review(criteria=[{"index": i, "status": "met", "evidence": "checked"} for i in (1, 2)])
        invalid = [self.sample_review(criteria=[]), {**complete, "extra": True}, {**complete, "status": "pass"},
                   {**complete, "notes": []}, {**complete, "blockers": [self.blocker()]},
                   {**complete, "blockers": [self.blocker(resolution="need a decision")]},
                   {**complete, "status": "accepted_deviations", "blockers": [self.blocker()]},
                   {**complete, "status": "accepted_deviations", "blockers": [self.blocker(resolution="need a decision")]},
                   {**complete, "accepted_deviations": [{"kind": "reported", "index": 1, "evidence": "invented"}]}]
        for field, bad in (("index", True), ("index", 0), ("index", 3), ("status", "not_met"), ("evidence", " ")):
            invalid.append({**complete, "criteria": [{**complete["criteria"][0], field: bad}, complete["criteria"][1]]})
        invalid.append({**complete, "criteria": [complete["criteria"][0]] * 2})
        for review in invalid:
            with self.subTest(review=review):
                self.assertEqual(self.submit_review("coverage", review)["error_kind"], "bad_arguments")
        self.assertEqual(self.submit_review("coverage", complete)["verification_status"], "verified")
        self.stored_job("legacy-review", {"status": "completed", "structured": self.sample_report()})
        self.assertEqual(self.submit_review("legacy-review", self.sample_review())["verification_status"], "verified")
        self.stored_job("running-review", None, context=self.sample_context())
        for identifier in ("running-review", "missing", "../coverage"):
            self.assertEqual(self.submit_review(identifier, self.sample_review())["error_kind"], "bad_arguments")

    def test_22_criteria_survive_history_output_and_require_complete_review(self):
        acceptance = [f'验收 {i}：保留 "CSV" 原文与数据 😀' for i in range(1, 23)]
        context = {**self.sample_context(), "acceptance": acceptance}
        report = self.sample_report(criteria=[{"criterion": item, "status": "met", "evidence": f"checked {i}"}
                                             for i, item in enumerate(acceptance, 1)])
        jd = self.stored_job("criteria-22", {"status": "completed", "structured": report}, context=context)
        (jd / "last_message.txt").write_text(json.dumps(report, ensure_ascii=False), "utf-8")
        value = self.control("status", jd.name)
        self.assertEqual(value["context"], context)
        self.assertEqual(value["structured"], report)
        self.assertEqual(value["criteria_counts"], {"met": 22, "not_met": 0, "blocked": 0})
        listed = self.control("list", "--owner", context["owner"])["jobs"]
        self.assertEqual([item["job_id"] for item in listed], [jd.name])
        self.assertEqual(listed[0]["criteria_counts"], value["criteria_counts"])
        for artifact, expected in (("context", context), ("report", report)):
            page = self.control("output", jd.name, "--artifact", artifact, "--limit", "8000")
            self.assertTrue(page["eof"])
            self.assertEqual(json.loads(page["text"]), expected)
        criteria = [{"index": i, "status": "met", "evidence": f"independently checked {i}"} for i in range(1, 23)]
        missing_last = self.sample_review(criteria=criteria[:-1])
        self.assertEqual(self.submit_review(jd.name, missing_last)["error_kind"], "bad_arguments")
        self.assertFalse((jd / "reviews.json").exists())
        reviewed = self.submit_review(jd.name, self.sample_review(criteria=criteria))
        self.assertEqual(reviewed["verification_status"], "verified")
        self.assertEqual(reviewed["verification"]["criteria"], criteria)
        self.assertEqual(reviewed["structured"], report)
        page = self.control("output", jd.name, "--artifact", "review", "--limit", "8000")
        self.assertTrue(page["eof"])
        self.assertEqual(json.loads(page["text"])["latest"]["criteria"], criteria)

    def test_corrupt_review_history_never_passes_or_gets_overwritten(self):
        jd = self.stored_job("corrupt-review", {"status": "completed", "structured": self.sample_report()},
                             context=self.sample_context())
        entry = {**self.sample_review(), "reviewer": "reviewer-a", "time": time.time()}
        bad_entry = {**entry, "criteria": []}
        corruptions = ["not JSON", "[]", "{}", json.dumps({"history": [], "latest": entry}),
                       json.dumps({"history": [entry], "latest": None}),
                       json.dumps({"history": [bad_entry, entry], "latest": entry}),
                       json.dumps({"history": [{**entry, "time": "now"}], "latest": {**entry, "time": "now"}})]
        for content in corruptions:
            (jd / "reviews.json").write_text(content, "utf-8")
            with self.subTest(content=content[:70]):
                status = self.control("status", jd.name)
                self.assertEqual(status["status"], "completed")
                self.assertEqual(status["verification_status"], "invalid")
                self.assertIn("verification_error", status)
                listing = self.control("list", "--needs-attention")
                self.assertEqual(listing["jobs"][0]["verification_status"], "invalid")
                self.assertEqual(self.submit_review(jd.name, self.sample_review())["error_kind"], "bad_arguments")
                self.assertEqual((jd / "reviews.json").read_text("utf-8"), content)

    def test_review_artifact_pages_unicode_and_enforces_artifact_boundary(self):
        jd = self.stored_job("review-output", {"status": "completed", "structured": self.sample_report()})
        self.submit_review(jd.name, self.sample_review(notes="汉😀" * 5000))
        pages = []
        offset = 0
        while True:
            page = self.control("output", jd.name, "--artifact", "review", "--offset", str(offset))
            self.assertEqual(page["status"], "completed")
            pages.append(page["text"])
            if page["eof"]:
                break
            offset = page["next_offset"]
        self.assertEqual(json.loads("".join(pages))["latest"]["notes"], "汉😀" * 5000)
        outside = Path(self.tmp.name) / "external-review.json"
        outside.write_text((jd / "reviews.json").read_text("utf-8"), "utf-8")
        (jd / "reviews.json").unlink()
        try:
            (jd / "reviews.json").symlink_to(outside)
        except OSError as e:
            if os.name == "nt":
                self.skipTest(f"file symlink is unavailable: {e}")
            raise
        self.assertEqual(self.control("output", jd.name, "--artifact", "review")["error_kind"], "invalid_artifact")
        self.assertEqual(self.control("status", jd.name)["verification_status"], "invalid")
        original = outside.read_bytes()
        self.assertEqual(self.submit_review(jd.name, self.sample_review())["error_kind"], "bad_arguments")
        self.assertEqual(outside.read_bytes(), original)

    def test_summary_groups_all_rounds_and_uses_latest_cumulative_usage(self):
        for i, tokens in enumerate((10, 25, 40), 1):
            result = {"status": "completed", "thread_id": "shared-thread", "duration_s": i,
                      "usage": {"input_tokens": tokens, "output_tokens": i}, "structured": self.sample_report(summary=f"round {i}"),
                      "files_changed": [{"path": f"file-{i}.txt", "change": "modified"}]}
            if i > 1:
                result["usage_scope"] = "thread_total"
            jd = self.stored_job(f"round-{i}", result, context=self.sample_context())
            os.utime(jd / "args.json", (1000 + i, 1000 + i))
        for name in ("threadless-a", "threadless-b"):
            self.stored_job(name, {"status": "completed", "structured": self.sample_report()}, context=self.sample_context())
        result = self.control("summary", "--thread-id", "shared-thread", "--round-limit", "1")
        self.assertEqual(result["total_jobs"], 3)
        group = result["groups"][0]
        self.assertEqual(group["group_id"], "thread:shared-thread")
        self.assertEqual(group["job_ids"], ["round-1", "round-2", "round-3"])
        self.assertEqual(group["total_rounds"], 3)
        self.assertEqual(len(group["rounds"]), 1)
        self.assertTrue(group["rounds_truncated"])
        self.assertEqual(group["latest_job_id"], "round-3")
        self.assertEqual(group["summary"], "round 3")
        self.assertEqual(group["finished_duration_s"], 6)
        self.assertEqual(group["usage"], {"input_tokens": 40, "output_tokens": 3})
        self.assertEqual(group["files_changed"], ["file-1.txt", "file-2.txt", "file-3.txt"])
        all_groups = self.control("summary")["groups"]
        self.assertEqual(len(all_groups), 3)
        self.assertTrue(all(g["usage"] is None for g in all_groups if not g["thread_id"]))
        self.assertEqual(self.control("summary", "--job-id", "round-2")["total_jobs"], 1)
        self.assertEqual(self.control("summary", "--owner", "missing")["total_jobs"], 0)
        self.assertEqual(self.control("summary", "--cwd", str(self.cwd / "elsewhere"))["total_jobs"], 0)
        self.assertEqual(self.control("summary", "--round-limit", "0")["error_kind"], "bad_arguments")
        latest = self.stored_job("round-4", {"status": "completed", "thread_id": "shared-thread",
                                            "usage": {"input_tokens": 50}, "structured": self.sample_report()})
        os.utime(latest / "args.json", (1004, 1004))
        self.assertIsNone(self.control("summary", "--thread-id", "shared-thread")["groups"][0]["usage"])
        self.assertEqual(self.control("summary", "--job-id", "round-4")["groups"][0]["usage"], {"input_tokens": 50})

    def test_summary_exposes_only_the_latest_rounds_repeat_guard(self):
        standing = [{"step": "ac08ef12", "failures": 2, "seconds": 1584, "last_exit": 1, "last_at": 1795050000}]
        repeated = {"blocks": [{"step": "ac08ef12", "prior_failures": 2, "prior_seconds": 1584}], "standing": standing}
        cleared = {"blocks": [], "standing": []}
        for i, guard in enumerate((repeated, cleared), 1):
            job = self.stored_job(f"guard-summary-{i}", {"status": "completed", "thread_id": "shared-thread", "repeat_guard": guard})
            os.utime(job / "args.json", (1000 + i, 1000 + i))
        self.assertEqual(self.control("summary")["groups"][0]["repeat_guard"], cleared)
        summary = self.control("summary", "--job-id", "guard-summary-1")
        self.assertEqual(summary["groups"][0]["repeat_guard"], repeated)

    def test_summary_keeps_a_fresh_thread_continuation_in_its_parent_unit_and_sums_usage_per_thread(self):
        parent = self.stored_job("parent", {"status": "completed", "thread_id": "old-thread", "usage": {"input_tokens": 100},
                                            "structured": self.sample_report()}, context=self.sample_context())
        os.utime(parent / "args.json", (1001, 1001))
        child_context = {**self.sample_context(), "continuation": {"parent_job_id": "parent", "answers": [], "resolution": ""}}
        child = self.stored_job("child", {"status": "completed", "thread_id": "fresh-thread", "usage": {"input_tokens": 30},
                                          "structured": self.sample_report()}, context=child_context)
        os.utime(child / "args.json", (1002, 1002))
        self.stored_job("other", {"status": "completed", "thread_id": "other-thread", "usage": {"input_tokens": 5},
                                  "structured": self.sample_report()}, context=self.sample_context())
        groups = self.control("summary")["groups"]
        unit = next(g for g in groups if "parent" in g["job_ids"])
        self.assertEqual((unit["group_id"], unit["job_ids"], unit["latest_job_id"]), ("thread:old-thread", ["parent", "child"], "child"))
        self.assertEqual(unit["usage"], {"input_tokens": 130})
        self.assertEqual(len(groups), 2)

    def test_thread_size_reads_the_last_token_count_of_the_rollout(self):
        home = Path(self.tmp.name) / "codex-home"
        day = home / "sessions" / "2026" / "11" / "18"
        day.mkdir(parents=True)
        lines = [json.dumps({"type": "event_msg", "payload": {"type": "token_count", "info": {"last_token_usage": {"input_tokens": n}}}})
                 for n in (1000, 207000)]
        (day / "rollout-2026-11-18T01-33-04-01a1ea91-c621-7612-8d92-e5414f0ad6ea.jsonl").write_text("".join(line + chr(10) for line in lines))
        env = {**self.env, "CODEX_HOME": str(home)}
        run = lambda thread: json.loads(subprocess.run([sys.executable, "-B", str(RUNNER), "thread-size", thread], env=env,
                                                       capture_output=True, text=True, check=True).stdout.splitlines()[-1])
        self.assertEqual(run("01a1ea91-c621-7612-8d92-e5414f0ad6ea")["last_input_tokens"], 207000)
        self.assertIsNone(run("01a1ea91-c621-7612-8d92-e5414f0a0000")["last_input_tokens"])
        self.assertEqual(run("../x")["error_kind"], "bad_arguments")

    def test_summary_pages_threads_without_losing_totals_or_rounds(self):
        for i in range(12):
            job = self.stored_job(f"page-{i}", {"status": "completed", "thread_id": f"thread-{min(i, 10)}",
                                               "structured": self.sample_report()}, context=self.sample_context())
            os.utime(job / "args.json", (1000 + i, 1000 + i))

        first = self.control("summary")
        self.assertEqual((first["total"], first["total_jobs"], first["next_offset"]), (11, 12, 10))
        self.assertEqual([g["thread_id"] for g in first["groups"]], [f"thread-{i}" for i in range(10, 0, -1)])
        self.assertEqual(first["groups"][0]["job_ids"], ["page-10", "page-11"])

        second = self.control("summary", "--limit", "1", "--offset", str(first["next_offset"]))
        self.assertEqual((second["total"], second["total_jobs"], second["next_offset"]), (11, 12, None))
        self.assertEqual([g["thread_id"] for g in second["groups"]], ["thread-0"])
        self.assertEqual(self.control("summary", "--offset", "-1")["error_kind"], "bad_arguments")

    def test_codex_resume_writes_turn_deltas_and_summarizes_latest_thread_snapshot(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        first = {"input_tokens": 100, "output_tokens": 10, "cached_input_tokens": 70, "reasoning_output_tokens": 3}
        second = {"input_tokens": 140, "output_tokens": 16, "cached_input_tokens": 95, "reasoning_output_tokens": 7}
        third = {"input_tokens": 162, "output_tokens": 20, "cached_input_tokens": 100, "reasoning_output_tokens": 8}
        self.stored_job("initial", {"status": "completed", "thread_id": "test-thread", "usage": first})
        context = {**self.sample_context(), "continuation": {"parent_job_id": "initial", "answers": [], "resolution": ""}}
        for name, snapshot, expected in (
                ("continued", second, {"input_tokens": 40, "output_tokens": 6, "cached_input_tokens": 25, "reasoning_output_tokens": 4}),
                ("rework", third, {"input_tokens": 22, "output_tokens": 4, "cached_input_tokens": 5, "reasoning_output_tokens": 1})):
            with self.subTest(job=name):
                args = SimpleNamespace(cwd=str(self.cwd), sandbox="read-only", resume="test-thread", timeout=60,
                                       schema=None, context=context if name == "continued" else None)
                job = self.stored_job(name, None, **vars(args))
                state = {**codex_runner.attempt_state(args.resume), "completed": True, "usage": snapshot, "last_text": "ok"}
                with mock.patch.object(codex_runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])), \
                        mock.patch.object(codex_runner, "router_reachable", return_value=True), \
                        mock.patch.object(codex_runner, "run_attempt", return_value=state):
                    result = codex_runner.execute(args, "check", job)
                    codex_runner.write_task_result(args, job, result)
                saved = json.loads((job / "result.json").read_text("utf-8"))
                self.assertEqual(saved.get("usage"), expected)
                self.assertEqual((saved["usage_scope"], saved["thread_usage"]), ("turn", snapshot))
                row = codex_runner.build_job_metrics_record(job, saved)
                self.assertEqual((row["input_tokens"], row["cache_read_tokens"], row["thinking_tokens"], row["thread_usage"]),
                                 (expected["input_tokens"], expected["cached_input_tokens"], expected["reasoning_output_tokens"], snapshot))
        summary = self.control("summary")
        self.assertEqual(summary["usage_total"], third)
        self.assertEqual(summary["groups"][0]["rounds"][0]["thread_usage"], third)
        self.assertEqual(summary["groups"][0]["rounds"][0]["usage"]["input_tokens"], 22)

    def test_read_only_retry_accounts_for_fresh_thread_separately(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        home = Path(self.env["CODEX_RUNNER_HOME"])
        initial = self.stored_job("initial", {"status": "completed", "thread_id": "test-thread",
                                              "usage": {"input_tokens": 100}})
        os.utime(initial / "args.json", (1000, 1000))
        os.utime(initial / "result.json", (1001, 1001))
        options = ("--sandbox", "read-only", "--resume", "test-thread", "--retries", "1")
        _, retry, calls, _ = self.repeat_job("retry",
            [{"type": "turn.failed", "error": {"message": "stream disconnected"}}],
            [{"type": "thread.started", "thread_id": "fresh"},
             {"type": "turn.completed", "usage": {"input_tokens": 10}}], options=options)
        self.assertNotIn("resume", calls[1][0])
        self.assertEqual((retry["thread_id"], retry["usage"]), ("test-thread", {"input_tokens": 10}))
        with self.subTest(stage="receipt and ledger"):
            row = json.loads(next((home / "metrics").glob("jobs-*.jsonl")).read_text("utf-8"))
            self.assertEqual((retry.get("usage_thread_id"), row.get("usage_thread_id"), row["input_tokens"]),
                             ("fresh", "fresh", 10))
        with self.subTest(stage="explicit parent"), mock.patch.object(codex_runner, "HOME", home):
            context = {"continuation": {"parent_job_id": "retry"}}
            self.assertEqual(codex_runner.previous_thread_usage(home / "current", "test-thread", time.time_ns(), context),
                             {"input_tokens": 100})
            self.assertEqual(codex_runner.previous_thread_usage(home / "current", "fresh", time.time_ns(), {}),
                             {"input_tokens": 10})
        _, resumed, _, _ = self.repeat_job("resumed",
            [{"type": "turn.completed", "usage": {"input_tokens": 130}}], options=options)
        with self.subTest(stage="delta"):
            self.assertEqual((resumed["usage"], resumed["thread_usage"]), ({"input_tokens": 30}, {"input_tokens": 130}))
        summary = self.control("summary")
        with self.subTest(stage="summary threads"):
            group = summary["groups"][0]
            self.assertEqual(group["thread_id"], "test-thread")
            self.assertEqual({row["job_id"]: row.get("usage_thread_id") for row in group["rounds"]},
                             {"initial": "test-thread", "retry": "fresh", "resumed": "test-thread"})
        self.assertEqual((summary["usage_total"], summary["usage_unknown_groups"]), ({"input_tokens": 140}, 0))
        self.assertEqual(summary["groups"][0]["usage"], {"input_tokens": 140})

    def test_codex_resume_never_subtracts_a_stale_or_unrelated_snapshot(self):
        self.stored_job("first", {"status": "completed", "thread_id": "test-thread", "usage": {"input_tokens": 10}})
        for number, previous in enumerate((None, {"input_tokens": 100})):
            with self.subTest(previous=previous):
                self.stored_job(f"previous-{number}", {"status": "failed", "thread_id": "test-thread",
                                                       "usage_scope": "thread_total", "usage": previous})
                self.stored_job(f"foreign-{number}", {"status": "completed", "thread_id": "different",
                                                      "usage": {"input_tokens": 15}})
                event = {"type": "turn.failed", "error": {"message": "stream disconnected"}, "usage": {"input_tokens": 50}}
                _, result, _, _ = self.repeat_job(f"retry-{number}", [event], options=("--resume", "test-thread"))
                self.assertIsNone(result.get("usage"))
                self.assertEqual(result["thread_usage"], {"input_tokens": 50})

    def test_resume_usage_keeps_receipt_at_exact_start_tick(self):
        prior = self.stored_job("prior", {"status": "completed", "thread_id": "test-thread",
                                          "usage": {"input_tokens": 20}})
        stamp = 1_800_000_000_000_000_100
        os.utime(prior / "result.json", ns=(stamp, stamp))
        event = {"type": "turn.completed", "usage": {"input_tokens": 35}}
        with mock.patch.object(time, "time", return_value=stamp / 1_000_000_000), \
                mock.patch.object(time, "time_ns", return_value=stamp):
            _, result, _, _ = self.repeat_job("next", [event], options=("--resume", "test-thread"))
        self.assertEqual(result["usage"], {"input_tokens": 15})

    def test_usage_lookup_skips_older_and_indexed_foreign_jobs_but_finds_later_resume(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        home = Path(self.env["CODEX_RUNNER_HOME"])
        older, parent, foreign, later = [f"20261201-10000{number}-abcdef" for number in range(4)]
        start = time.time() - 10
        for index, (name, thread, tokens) in enumerate(((older, "same", 10), (parent, "same", 20), (foreign, "other", 80))):
            job = self.stored_job(name, {"status": "completed", "thread_id": thread, "usage": {"input_tokens": tokens}})
            for path in (job / "result.json", job):
                os.utime(path, (start + index, start + index))
        metrics = home / "metrics"
        metrics.mkdir()
        (metrics / "jobs-202612.jsonl").write_text(json.dumps({
            "job_id": foreign, "source": "live", "thread_id": "other"}) + "\n", "utf-8")
        context = {"continuation": {"parent_job_id": parent}}
        original = Path.stat

        def checked_stat(path, *args, **kwargs):
            if path.name == "result.json":
                self.assertNotIn(path.parent.name, (older, foreign))
            return original(path, *args, **kwargs)

        with mock.patch.object(codex_runner, "HOME", home), mock.patch.object(Path, "stat", checked_stat):
            self.assertEqual(codex_runner.previous_thread_usage(home / "current", "same", time.time_ns(), context),
                             {"input_tokens": 20})
            self.stored_job(later, {"status": "completed", "thread_id": "same", "usage_scope": "thread_total",
                                    "usage": {"input_tokens": 35}})
            self.assertEqual(codex_runner.previous_thread_usage(home / "current", "same", time.time_ns(), context),
                             {"input_tokens": 35})
            with (metrics / "jobs-202612.jsonl").open("a", encoding="utf-8") as ledger:
                ledger.write(json.dumps({"job_id": "missing", "source": "live", "thread_id": "same",
                                         "finished_at": time.time()}) + "\n")
            self.assertIsNone(codex_runner.previous_thread_usage(home / "current", "same", time.time_ns(), context))

    def test_codex_resume_uses_legacy_total_but_not_an_unfinished_predecessor(self):
        self.stored_job("legacy", {"status": "completed", "thread_id": "test-thread",
                                   "usage_scope": "thread_total", "usage": {"input_tokens": 30, "output_tokens": 4}})
        event = {"type": "turn.failed", "error": {"message": "stream disconnected"},
                 "usage": {"input_tokens": 50, "output_tokens": 6, "total_tokens": 56, "cached_input_tokens": 22}}
        _, result, _, _ = self.repeat_job("one", [event], options=("--resume", "test-thread"))
        self.assertEqual(result["usage"], {"input_tokens": 20, "output_tokens": 2, "total_tokens": 22})
        self.stored_job("gap", None, resume="test-thread", sandbox="read-only")
        later = {**event, "usage": {"input_tokens": 60, "output_tokens": 7, "total_tokens": 67}}
        _, result, _, _ = self.repeat_job("two", [later], options=("--resume", "test-thread"))
        self.assertIsNone(result["usage"])
        self.assertEqual(result["thread_usage"], later["usage"])

    def test_codex_fresh_continuation_does_not_subtract_the_parent_thread(self):
        self.stored_job("old", {"status": "completed", "thread_id": "different", "usage": {"input_tokens": 40}})
        context = {**self.sample_context(), "continuation": {"parent_job_id": "old", "answers": [], "resolution": ""}}
        result = self.invoke("--context-json", "--sandbox", "workspace-write",
                             prompt=json.dumps({"prompt": "check", "context": context}))
        self.assertEqual(result["usage"], {"input_tokens": 1})
        self.assertNotIn("usage_scope", result)

    def test_summary_counts_resumed_thread_once_across_continuation_groups(self):
        for order, (job_id, thread, tokens) in enumerate((
                ("parent", "old", 100), ("child", "fresh", 30), ("resume", "fresh", 70), ("other", "other", 40))):
            context = self.sample_context()
            if job_id == "child":
                context["continuation"] = {"parent_job_id": "parent", "answers": [], "resolution": ""}
            result = {"status": "completed", "thread_id": thread, "usage": {"input_tokens": tokens},
                      "usage_scope": "thread_total"}
            job = self.stored_job(job_id, result, context=context)
            os.utime(job / "args.json", (1000 + order, 1000 + order))

        summary = self.control("summary")
        self.assertEqual([(group["job_ids"], group["usage"]["input_tokens"]) for group in summary["groups"]],
                         [(["other"], 40), (["resume"], 70), (["parent", "child"], 130)])
        self.assertEqual(summary["usage_total"], {"input_tokens": 210})
        page = self.control("summary", "--limit", "1", "--offset", "2")
        self.assertEqual((page["total"], page["total_jobs"], page["usage_unknown_groups"]), (3, 4, 0))
        self.assertEqual(page["usage_total"], {"input_tokens": 210})

    def test_summary_keeps_known_usage_after_counter_rollback(self):
        initial = self.stored_job("initial", {"status": "completed", "thread_id": "test-thread",
                                              "usage": {"input_tokens": 120}})
        os.utime(initial / "args.json", (1000, 1000))
        os.utime(initial / "result.json", (1001, 1001))
        _, result, _, _ = self.repeat_job("rollback",
            [{"type": "turn.completed", "usage": {"input_tokens": 5}}], options=("--resume", "test-thread"))
        self.assertEqual((result["usage"], result["thread_usage"]), (None, {"input_tokens": 5}))
        summary = self.control("summary")
        self.assertEqual((summary["usage_total"], summary["usage_unknown_groups"]), ({"input_tokens": 120}, 1))
        self.assertIsNone(summary["groups"][0]["usage"])

    def test_summary_detects_rollback_across_token_formats(self):
        first = self.stored_job("first", {"status": "completed", "thread_id": "same", "usage": {"total_tokens": 120}})
        os.utime(first / "args.json", (1000, 1000))
        self.stored_job("last", {"status": "failed", "thread_id": "same", "usage_scope": "thread_total",
                                 "usage": {"input_tokens": 4, "output_tokens": 1}})
        summary = self.control("summary")
        self.assertEqual((summary["usage_total"], summary["usage_unknown_groups"]), ({"total_tokens": 120}, 1))

    def test_summary_keeps_known_parent_when_fresh_child_usage_is_unknown(self):
        parent = self.stored_job("parent", {"status": "completed", "thread_id": "old", "usage": {"input_tokens": 600}},
                                 context=self.sample_context())
        os.utime(parent / "args.json", (1000, 1000))
        context = {**self.sample_context(), "continuation": {"parent_job_id": "parent", "answers": [], "resolution": ""}}
        self.stored_job("child", {"status": "failed", "thread_id": "fresh"}, context=context)
        summary = self.control("summary", "--owner", "owner-a", "--limit", "1")
        self.assertEqual((summary["usage_total"], summary["usage_unknown_groups"]), ({"input_tokens": 600}, 1))
        self.assertEqual(summary["groups"][0]["job_ids"], ["parent", "child"])
        self.assertIsNone(summary["groups"][0]["usage"])

    def test_summary_deduplicates_rollback_across_continuation_groups(self):
        for order, (name, thread, tokens) in enumerate((
                ("parent", "old", 600), ("child", "fresh", 120), ("resume", "fresh", 5))):
            context = self.sample_context()
            if name == "child":
                context["continuation"] = {"parent_job_id": "parent", "answers": [], "resolution": ""}
            job = self.stored_job(name, {"status": "completed", "thread_id": thread, "usage_scope": "thread_total",
                                         "usage": {"input_tokens": tokens}}, context=context)
            os.utime(job / "args.json", (1000 + order, 1000 + order))
        summary = self.control("summary", "--limit", "1")
        self.assertEqual((summary["total"], summary["usage_total"], summary["usage_unknown_groups"]),
                         (2, {"input_tokens": 720}, 1))

    def test_summary_usage_counts_mixed_threads_once_in_either_order(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        earlier = {"thread_id": "codex", "usage": {"input_tokens": 10}}
        latest = {"thread_id": "codex", "usage_scope": "thread_total",
                  "usage": {"input_tokens": 25, "output_tokens": 5, "cached_input_tokens": 12}}
        gemini = {"thread_id": "gemini", "usage": {"input_tokens": 8, "output_tokens": 2, "total_tokens": 10}}
        for rounds in ([earlier, latest, gemini], [gemini, earlier, latest]):
            with self.subTest(first=rounds[0]["thread_id"]):
                self.assertEqual(codex_runner.summary_usage(rounds),
                                 {"input_tokens": 33, "output_tokens": 7, "cached_input_tokens": 12, "total_tokens": 40})

    def test_summary_usage_requires_latest_cumulative_scope_for_multiple_rounds(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        earlier = {"thread_id": "thread", "usage_scope": "thread_total", "usage": {"input_tokens": 10}}
        latest = {"thread_id": "thread", "usage": {"input_tokens": 25}}
        for scope in (None, "unknown", "turn"):
            with self.subTest(scope=scope):
                self.assertIsNone(codex_runner.summary_usage([earlier, {**latest, "usage_scope": scope}]))
        self.assertEqual(codex_runner.summary_usage([earlier, {**latest, "usage_scope": "thread_total"}]), latest["usage"])
        for usage in (None, {}, [], {"input_tokens": "unknown"}):
            with self.subTest(usage=usage):
                self.assertIsNone(codex_runner.summary_usage([
                    earlier, {**latest, "usage_scope": "thread_total", "usage": usage}]))
        for job in (latest, {"usage": {"input_tokens": 3}}):
            self.assertEqual(codex_runner.summary_usage([job]), job["usage"])
        self.assertIsNone(codex_runner.summary_usage([]))

    def test_summary_unknown_usage_stays_unknown_and_review_controls_open_items(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        self.assertIsNone(codex_runner.summary_usage([{"usage": {"input_tokens": 2}},
                                                    {"usage": {"input_tokens": 3}}]))
        self.assertIsNone(codex_runner.summary_usage([{"usage": {"input_tokens": 2}}, {}]))
        self.assertIsNone(codex_runner.summary_usage([{"usage": {"input_tokens": 2, "output_tokens": 1}},
                                                    {"usage": {"input_tokens": 3}}]))
        self.assertIsNone(codex_runner.summary_usage([{"usage_scope": "thread_total", "usage": {"input_tokens": 8}},
                                                    {"usage_scope": "thread_total", "usage": None}]))
        jd = self.stored_job("summary-review", {"status": "completed", "structured": self.sample_report(unresolved=["check manually"])},
                             context=self.sample_context())
        self.assertEqual(self.control("summary")["groups"][0]["open_items"]["unresolved"], ["check manually"])
        blocker = self.blocker("environment", resolution="wait for service recovery")
        self.submit_review(jd.name, self.sample_review(status="needs_changes", blockers=[blocker]))
        group = self.control("summary")["groups"][0]
        self.assertEqual(group["latest_job"]["blocking"]["state"], "waiting_environment")
        self.assertEqual(group["open_items"]["blockers"], [blocker])
        self.submit_review(jd.name, self.sample_review())
        group = self.control("summary")["groups"][0]
        self.assertEqual(group["verification_status"], "verified")
        self.assertTrue(all(not items for items in group["open_items"].values()))

    def test_context_envelope_round_trips_large_unicode_without_argv(self):
        context = self.sample_context()
        context["dispatcher"] = {"version": "0.9.43", "revision": None, "pid": 1234}
        context["task"] += "上下文😀" * 20000
        context["acceptance"] = ["验证完整结果" * 2000]
        envelope = json.dumps({"prompt": "only this prompt reaches Codex", "context": context}, ensure_ascii=False)
        for command in ("run", "start"):
            with self.subTest(command=command):
                result = self.invoke("--context-json", "--sandbox", "danger-full-access", prompt=envelope, command=command)
                if command == "start":
                    jd = Path(self.tmp.name) / "home" / "jobs" / result["job_id"]
                    result = self.control("status", result["job_id"], "--wait", "30")
                else:
                    jd = Path(result["log_dir"])
                self.assertEqual(result["context"], context)
                if command == "start":
                    self.assertEqual(json.loads((jd / "args.json").read_text("utf-8"))["context"], context)
                    page = self.control("list", "--owner", context["owner"])
                    self.assertEqual(page["jobs"][0]["context"]["dispatcher"], context["dispatcher"])
                else:
                    self.assertFalse((jd / "args.json").exists())
                self.assertIn("review_status", result)
                self.assertNotIn("review_summary", result)
                call = self.calls()[-1]
                self.assertEqual(task_prompt(call["prompt"]), "only this prompt reaches Codex")
                self.assertNotIn(context["task"], call["argv"])
                self.assertEqual(result["sandbox"], "danger-full-access")

    def test_context_envelope_rejects_bad_shapes_without_spawning(self):
        context = self.sample_context()
        values = ["not json", "[]", json.dumps({"prompt": "do it"}),
                  json.dumps({"prompt": 12, "context": context})]
        for key, bad in (("owner", []), ("task", None), ("acceptance", "one"),
                         ("acceptance", [1]), ("write", "true"),
                         ("dispatcher", {"version": "0.9.43", "revision": None, "pid": True})):
            values.append(json.dumps({"prompt": "do it", "context": {**context, key: bad}}))
        for value in values:
            with self.subTest(value=value[:25]):
                result = self.invoke("--context-json", prompt=value)
                self.assertEqual(result["error_kind"], "bad_arguments")
                self.assertFalse(result["retryable"])
        malformed = subprocess.run([sys.executable, "-B", str(RUNNER), "run", "--cwd", str(self.cwd), "--context-json"],
                                   input=b'{"prompt":"bad \xff"}', capture_output=True, env=self.env, timeout=30)
        self.assertEqual(json.loads(malformed.stdout)["error_kind"], "bad_arguments")
        self.assertEqual(self.calls(), [])
        unknown = {**context, "owner": None}
        result = self.invoke("--context-json", prompt=json.dumps({"prompt": "do it", "context": unknown}))
        self.assertIsNone(result["context"]["owner"])

    def test_old_cancelled_status_recovers_context_without_rewriting(self):
        cases = [("read-only", None, None), ("read-only", "writer-old", "writer-old"),
                 ("workspace-write", None, "T-event"), ("danger-full-access", None, "T-event")]
        for n, (sandbox, resume, expected) in enumerate(cases):
            with self.subTest(sandbox=sandbox, resume=resume):
                context = self.sample_context()
                jd = self.stored_job(f"cancelled-{n}", {"status": "cancelled", "retryable": False},
                                     sandbox=sandbox, resume=resume, scope=["keep"], context=context)
                (jd / "events.jsonl").write_text(json.dumps({"type": "thread.started", "thread_id": "T-event"}) + "\n")
                old = time.time() - 120
                os.utime(jd / "args.json", (old, old))
                original = (jd / "result.json").read_bytes()
                for _ in range(2):
                    value = self.control("status", jd.name)
                    self.assertEqual(value["context"], context)
                    self.assertEqual(value["thread_id"], expected)
                    self.assertEqual(value["cwd"], os.path.realpath(self.cwd))
                    self.assertEqual(value["sandbox"], sandbox)
                    self.assertEqual(value["scope"], ["keep"])
                    self.assertEqual(value["scope_paths"], [os.path.realpath(self.cwd / "keep")])
                    self.assertGreaterEqual(value["duration_s"], 119)
                    self.assertNotIn("files_changed", value)
                    self.assertEqual(value["review_status"], "needs_attention")
                self.assertEqual((jd / "result.json").read_bytes(), original)

    def test_review_summary_matches_schema_and_keeps_execution_separate(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        valid = self.sample_report()
        base = {"status": "completed", "structured": valid}
        self.assertEqual(codex_runner.review_summary(base), {
            "execution_status": "completed", "report_status": "valid", "review_status": "needs_verification",
            "criteria_counts": {"met": 1, "not_met": 0, "blocked": 0}})
        invalids = [[], {}, {**valid, "extra": 1}, {**valid, "summary": None},
                    {**valid, "unresolved": [1]}, {**valid, "criteria": [None]},
                    {**valid, "criteria": [{"criterion": "c", "status": "unknown", "evidence": "e"}]},
                    {**valid, "criteria": [{"criterion": "c", "status": "met", "evidence": 1}]}]
        for report in invalids:
            summary = codex_runner.review_summary({**base, "structured": report})
            self.assertEqual(summary["report_status"], "invalid")
            self.assertEqual(summary["review_status"], "needs_attention")
        for status in ("blocked", "not_met"):
            report = self.sample_report(criteria=[{"criterion": "c", "status": status, "evidence": "e"}])
            self.assertEqual(codex_runner.review_summary({**base, "structured": report})["criteria_counts"][status], 1)
        for report in (self.sample_report(unresolved=["remaining"]), self.sample_report(deviations=["changed plan"])):
            self.assertEqual(codex_runner.review_summary({**base, "structured": report})["review_status"], "needs_attention")
        context = self.sample_context()
        context["acceptance"] *= 2
        summary = codex_runner.review_summary({**base, "context": context})
        self.assertEqual(summary["report_status"], "valid")
        self.assertEqual(summary["review_status"], "needs_attention")
        for value in ({"status": "failed", "error_kind": "schema_invalid"},
                      {"status": "failed", "error_kind": "schema_invalid", "structured": valid}):
            summary = codex_runner.review_summary(value)
            self.assertEqual(summary["execution_status"], "completed")
            self.assertEqual(summary["report_status"], "invalid")
        missing = codex_runner.review_summary({"status": "completed", "final_message": json.dumps(valid)})
        self.assertEqual(missing["report_status"], "missing")
        self.assertEqual(missing["criteria_counts"], {"met": 0, "not_met": 0, "blocked": 0})
        self.assertEqual(codex_runner.review_summary({"status": "running"})["review_status"], "pending")
        outside = {**base, "cwd": str(self.cwd), "scope_paths": [str(self.cwd / "src")],
                   "files_changed": [{"path": "other.txt", "change": "modified"}]}
        self.assertEqual(codex_runner.review_summary(outside)["review_status"], "needs_attention")

    def test_review_query_errors_leave_execution_unknown(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        for raw_status, kind in (("failed", "invalid_record"), ("failed", "unknown_job"),
                                 ("failed", "bridge_error"), ("monitor_failed", None)):
            value = {"status": raw_status, "error_kind": kind}
            summary = codex_runner.review_summary(value)
            self.assertEqual(summary["execution_status"], "unknown")
            self.assertEqual(summary["review_status"], "needs_attention")
            self.assertEqual(summary["report_status"], "missing")
            self.assertEqual(value["status"], raw_status)
        missing = self.control("status", "no-such-job")
        self.assertEqual(missing["status"], "failed")
        self.assertEqual(missing["execution_status"], "unknown")
        self.assertEqual(self.control("output", "no-such-job")["execution_status"], "unknown")
        bad = self.stored_job("bad-record", {"status": "completed"})
        (bad / "args.json").write_text("[]")
        result = self.control("status", bad.name)
        self.assertEqual(result["error_kind"], "invalid_record")
        self.assertEqual(result["execution_status"], "unknown")
        listing = self.control("list", "--status", "unknown")
        self.assertEqual([j["job_id"] for j in listing["jobs"]], [bad.name])
        self.assertEqual(listing["jobs"][0]["status"], "failed")

    def test_review_paths_do_not_follow_symlinks_created_after_the_run(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        allowed = self.cwd / "allowed"
        allowed.mkdir()
        changed = allowed / "file.txt"
        changed.write_text("original")
        outside = Path(self.tmp.name) / "outside.txt"
        outside.write_text("external")
        value = {"status": "completed", "structured": self.sample_report(), "cwd": str(self.cwd),
                 "scope_paths": [str(allowed)], "files_changed": [{"path": "allowed/file.txt", "change": "modified"}]}
        before = codex_runner.review_summary(value)
        self.assertEqual(before["review_status"], "needs_verification")
        changed.unlink()
        try:
            changed.symlink_to(outside)
        except OSError as e:
            if os.name == "nt":
                self.skipTest(f"file symlink is unavailable: {e}")
            raise
        self.assertEqual(codex_runner.review_summary(value), before)

    def test_review_windows_backed_paths_compare_lexically_without_fs_lookups(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        value = {"status": "completed", "structured": self.sample_report(), "cwd": "/mnt/c/Work/Project",
                 "scope_paths": ["/mnt/C/work/PROJECT/src"],
                 "files_changed": [{"path": "SRC/./a.py", "change": "modified"}]}
        with mock.patch.object(codex_runner.os.path, "realpath", side_effect=AssertionError("historical path was resolved")):
            self.assertEqual(codex_runner.review_summary(value)["review_status"], "needs_verification")
            value["files_changed"][0]["path"] = "src/../../outside.py"
            self.assertEqual(codex_runner.review_summary(value)["review_status"], "needs_attention")

    @unittest.skipIf(os.name == "nt", "native Linux path case belongs to the Linux runner")
    def test_review_native_linux_paths_keep_case_sensitive_scope(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        for cwd in ("/srv/Project", "/mnt/data/Project"):
            with self.subTest(cwd=cwd):
                value = {"status": "completed", "structured": self.sample_report(), "cwd": cwd,
                         "scope_paths": [cwd + "/src"], "files_changed": [{"path": "SRC/a.py", "change": "modified"}]}
                self.assertEqual(codex_runner.review_summary(value)["review_status"], "needs_attention")
                value["files_changed"][0]["path"] = "src/a.py"
                self.assertEqual(codex_runner.review_summary(value)["review_status"], "needs_verification")

    def test_verification_scan_keeps_linkage_and_excludes_task_and_products(self):
        context = self.sample_context()
        context["verification_of"] = "source"
        self.stored_job("verify", {"status": "completed", "structured": self.sample_report()}, context=context)
        full = self.control("list", "--owner", "owner-a")
        scan = self.control("list", "--owner", "owner-a", "--verification-scan")
        self.assertEqual(scan["total"], full["total"])
        record = scan["jobs"][0]
        self.assertEqual(record["context"]["verification_of"], "source")
        self.assertNotIn("task", record["context"])
        self.assertNotIn("files_changed", record)
        for key in ("job_id", "started_at", "finished_at", "execution_status", "verification_status", "parent_job_id"):
            self.assertEqual(record.get(key), full["jobs"][0].get(key))
        self.assertLess(len(json.dumps(scan)), len(json.dumps(full)))

    def test_list_filters_owner_cwd_execution_attention_and_paginates(self):
        context = self.sample_context()
        self.stored_job("owned", {"status": "completed", "structured": self.sample_report()}, context=context, scope=["src"])
        self.stored_job("legacy", {"status": "cancelled", "retryable": False})
        self.stored_job("other", {"status": "completed", "structured": self.sample_report()}, context=self.sample_context("owner-b"))
        self.stored_job("bad-report", {"status": "failed", "error_kind": "schema_invalid"}, context=context)
        self.stored_job("elsewhere", {"status": "completed", "structured": self.sample_report()}, cwd=str(self.cwd / "elsewhere"), context=context)
        result = self.control("list", "--owner", "owner-a", "--job-id", "legacy", "--cwd", str(self.cwd))
        self.assertEqual({j["job_id"] for j in result["jobs"]}, {"owned", "legacy", "bad-report"})
        old = next(j for j in result["jobs"] if j["job_id"] == "legacy")
        self.assertIsNone(old["context"])
        exact = self.control("list", "--job-id", "legacy", "--limit", "1")
        self.assertEqual(exact["total"], 1)
        self.assertEqual([j["job_id"] for j in exact["jobs"]], ["legacy"])
        owned = next(j for j in result["jobs"] if j["job_id"] == "owned")
        self.assertEqual(owned["context"], {"owner": "owner-a", "write": True, "task": "Task title"})
        self.assertEqual(owned["scope"], ["src"])
        self.assertEqual(owned["scope_paths"], [os.path.realpath(self.cwd / "src")])
        self.assertEqual(owned["criteria_counts"], {"met": 1, "not_met": 0, "blocked": 0})
        self.assertEqual(owned["report_status"], "valid")
        self.assertEqual(owned["review_status"], "needs_verification")
        self.assertNotIn("review_summary", owned)
        self.assertNotIn("private task body", json.dumps(result))
        result = self.control("list", "--owner", "owner-a", "--cwd", str(self.cwd), "--status", "completed", "--needs-attention")
        self.assertEqual([j["job_id"] for j in result["jobs"]], ["bad-report"])
        self.assertEqual(result["jobs"][0]["status"], "failed")
        self.assertEqual(result["jobs"][0]["execution_status"], "completed")
        first = self.control("list", "--limit", "2")
        second = self.control("list", "--limit", "2", "--offset", str(first["next_offset"]))
        self.assertEqual(first["total"], 5)
        self.assertFalse(first["eof"])
        self.assertFalse({j["job_id"] for j in first["jobs"]} & {j["job_id"] for j in second["jobs"]})
        last = self.control("list", "--offset", "4")
        self.assertTrue(last["eof"])
        self.assertIsNone(last["next_offset"])
        for extra in (("--limit", "5001"), ("--offset", "-1")):
            self.assertEqual(self.control("list", *extra)["error_kind"], "bad_arguments")

    def test_list_flags_only_older_deliveries_needing_independent_review(self):
        for owner, refused in (("owner-a", True), ("owner-b", False)):
            old = self.stored_job(f"old-{owner}", {"status": "failed", "error_kind": "model_refused" if refused else "timeout"},
                                  context=self.sample_context(owner))
            for name in ("args.json", "result.json"):
                os.utime(old / name, (100, 100))
            self.stored_job(f"new-{owner}", {"status": "completed"}, context=self.sample_context(owner))
            page = self.control("list", "--owner", owner, "--limit", "1")
            self.assertEqual(page["jobs"][0]["job_id"], f"new-{owner}")
            self.assertEqual("older_delivery_review" in page, refused)

    def test_list_and_summary_also_owner_adds_handed_over_sessions(self):
        for job_id, owner in (("mine", "owner-b"), ("predecessor", "owner-a"), ("unrelated", "owner-c")):
            self.stored_job(job_id, {"status": "completed", "structured": self.sample_report()}, context=self.sample_context(owner))
        listed = self.control("list", "--owner", "owner-b", "--also-owner", "owner-a")
        self.assertEqual({j["job_id"] for j in listed["jobs"]}, {"mine", "predecessor"})
        self.assertEqual({j["job_id"] for j in self.control("list", "--owner", "owner-b")["jobs"]}, {"mine"})
        # Without --owner it is not a filter at all.
        self.assertEqual(self.control("list", "--also-owner", "owner-a")["total"], 3)
        summary = self.control("summary", "--owner", "owner-b", "--also-owner", "owner-a")
        self.assertEqual(summary["total_jobs"], 2)

    def test_list_filters_metadata_before_reading_job_events(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        for job_id, owner, cwd in (("keep", "owner-a", self.cwd), ("other-owner", "owner-b", self.cwd),
                                   ("other-cwd", "owner-a", self.cwd / "elsewhere"), ("explicit", "owner-b", self.cwd)):
            self.stored_job(job_id, {"status": "completed", "thread_id": "W"},
                            context=self.sample_context(owner), cwd=str(cwd))
        args = SimpleNamespace(command="list", owner="owner-a", cwd=str(self.cwd), job_id=["explicit"],
                               status=None, needs_attention=False, offset=0, limit=20)
        activity = codex_runner.runner_activity
        def read_activity(events):
            self.assertIn(events.parent.name, ("keep", "explicit"))
            return activity(events)
        with mock.patch.object(codex_runner, "HOME", Path(self.tmp.name) / "home"), \
                mock.patch.object(codex_runner, "runner_activity", side_effect=read_activity) as read:
            result = codex_runner.list_jobs(args)
        self.assertEqual({j["job_id"] for j in result["jobs"]}, {"keep", "explicit"})
        self.assertEqual(read.call_count, 2)

    def test_list_filter_cache_keeps_results_and_skips_non_matching_jobs(self):
        import hashlib
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        home = Path(self.tmp.name) / "home"
        done = {"status": "completed", "structured": self.sample_report()}
        self.stored_job("a1", done, context=self.sample_context("owner-a"))
        self.stored_job("a2", done, context={**self.sample_context("owner-a"), "task": "Other task"},
                        cwd=str(self.cwd / "elsewhere"))
        self.stored_job("b1", done, context={**self.sample_context("owner-b"), "verification_of": "a1"})
        self.stored_job("legacy", {"status": "cancelled", "retryable": False})
        (home / "jobs" / "pending").mkdir()  # args.json not written yet
        expected = {("--owner", "owner-a"): ["a1", "a2"],
                    ("--owner", "owner-b", "--also-owner", "owner-a"): ["a1", "a2", "b1"],
                    ("--owner", "owner-b", "--job-id", "legacy"): ["b1", "legacy"],
                    ("--verification-of", "a1"): ["b1"],
                    ("--task-key", hashlib.sha256(b"Othertask").hexdigest()): ["a2"],
                    ("--task-key", "1. Ｏther task!"): ["a2"],
                    ("--owner", "owner-a", "--cwd", str(self.cwd)): ["a1"]}
        cache_file = home / codex_runner.JOB_FILTER_CACHE
        listed = lambda query: sorted(j["job_id"] for j in self.control("list", *query)["jobs"])
        for state in ("cold", "warm", "corrupt", "wrong-shape"):
            if state == "corrupt":
                cache_file.write_text("not json", "utf-8")
            elif state == "wrong-shape":
                cache_file.write_text(json.dumps({"a1": ["owner-b"], "b1": "x"}), "utf-8")
            for query, ids in expected.items():
                with self.subTest(state=state, query=query):
                    self.assertEqual(listed(query), ids)
        cached = json.loads(cache_file.read_text("utf-8"))
        self.assertEqual(set(cached) & {"a1", "a2", "b1", "legacy", "pending"}, {"a1", "a2", "b1", "legacy"})
        # A job cached before its args.json existed would be missed; once written it is read and listed.
        (home / "jobs" / "pending" / "args.json").write_text(
            json.dumps({"cwd": str(self.cwd), "sandbox": "danger-full-access", "context": self.sample_context("owner-a")}),
            "utf-8")
        self.assertEqual(listed(("--owner", "owner-a")), ["a1", "a2", "pending"])
        # With a warm cache only the matching jobs' records are opened, and the finished ones not even those:
        # their listings are reused.
        args = SimpleNamespace(command="list", owner="owner-a", cwd=None, job_id=None, status=None,
                               needs_attention=False, offset=0, limit=20)
        with mock.patch.object(codex_runner, "HOME", home), \
                mock.patch.object(codex_runner, "task_record", wraps=codex_runner.task_record) as read:
            result = codex_runner.list_jobs(args)
        self.assertEqual({j["job_id"] for j in result["jobs"]}, {"a1", "a2", "pending"})
        self.assertEqual({c.args[0].name for c in read.call_args_list}, {"pending"})

    def test_list_reuses_finished_listings_until_the_job_directory_changes(self):
        import shutil
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        home = Path(self.tmp.name) / "home"
        cache = home / codex_runner.LISTING_CACHE
        self.stored_job("a1", {"status": "completed", "structured": self.sample_report()},
                        context=self.sample_context("owner-a"))
        self.stored_job("running", None, context=self.sample_context("owner-a"))
        queries = (("list", "--owner", "owner-a"), ("list", "--owner", "owner-a", "--needs-attention"),
                   ("summary", "--owner", "owner-a"))
        def uncached():
            shutil.rmtree(cache, ignore_errors=True)
            return [self.control(*q) for q in queries]
        cold = uncached()
        self.assertEqual(sorted(p.name for p in cache.iterdir()), ["a1.json"])  # running jobs are never cached
        self.assertEqual([self.control(*q) for q in queries], cold)
        # A warm listing computes no status for the finished job.
        args = SimpleNamespace(command="list", owner="owner-a", cwd=None, job_id=None, status=None,
                               needs_attention=False, offset=0, limit=20)
        with mock.patch.object(codex_runner, "HOME", home), \
                mock.patch.object(codex_runner, "enriched_status", wraps=codex_runner.enriched_status) as computed:
            self.assertEqual({j["job_id"] for j in codex_runner.list_jobs(args)["jobs"]}, {"a1", "running"})
        self.assertEqual({c.args[0] for c in computed.call_args_list}, {"running"})
        # A review changes the directory, so the listing is computed again.
        self.assertEqual(self.submit_review("a1", self.sample_review())["verification_status"], "verified")
        reviewed = [self.control(*q) for q in queries]
        self.assertEqual(next(j for j in reviewed[0]["jobs"] if j["job_id"] == "a1")["verification_status"], "verified")
        self.assertEqual(reviewed, uncached())
        # Entries from another runner version, damaged ones and unreadable ones are computed again.
        for damage in ("version", "corrupt", "shape"):
            with self.subTest(damage=damage):
                entry = cache / "a1.json"
                data = json.loads(entry.read_text("utf-8"))
                entry.write_text({"version": json.dumps({**data, "version": "other"}), "corrupt": "not json",
                                  "shape": json.dumps({**data, "changed": []})}[damage], "utf-8")
                self.assertEqual([self.control(*q) for q in queries], reviewed)
                self.assertEqual(json.loads(entry.read_text("utf-8"))["version"], data["version"])

    def test_recent_attention_filters_start_time_before_pagination(self):
        for job_id, started in (("old", 999), ("first", 1000), ("middle", 1500), ("last", 2000),
                                ("future", 2001), ("unknown", None)):
            directory = self.stored_job(job_id, {"status": "failed", "error_kind": "router_down"})
            args_file = directory / "args.json"
            if started is None:
                args_file.unlink()
            else:
                os.utime(args_file, (started, started))
        closed = self.stored_job("verified", {"status": "completed", "structured": self.sample_report()},
                                 context=self.sample_context())
        os.utime(closed / "args.json", (1500, 1500))
        self.assertEqual(self.submit_review("verified", self.sample_review())["verification_status"], "verified")

        window = ("list", "--needs-attention", "--started-between", "1000", "2000")
        first = self.control(*window, "--limit", "1")
        self.assertEqual(first["total"], 3)
        self.assertEqual([j["job_id"] for j in first["jobs"]], ["last"])
        self.assertEqual([j["job_id"] for j in self.control(*window)["jobs"]], ["last", "middle", "first"])
        self.assertEqual(self.control("list", "--needs-attention")["total"], 6)
        for bounds in (("nan", "2000"), ("2001", "2000")):
            self.assertEqual(self.control("list", "--started-between", *bounds)["error_kind"], "bad_arguments")

    def test_scope_conflict_list_filters_before_pagination(self):
        conflict = self.blocker(kind="task_conflict")
        for job_id, blockers, owner in (
                ("report-conflict", [conflict], "owner-a"),
                ("review-conflict", [], "owner-a"),
                ("user-question", [self.blocker()], "owner-a"),
                ("closed-conflict", [conflict], "owner-a"),
                ("other-owner", [conflict], "owner-b")):
            self.stored_job(job_id, {"status": "completed", "structured": self.sample_report(blockers=blockers)},
                            context=self.sample_context(owner))
        review = self.sample_review(status="needs_changes", blockers=[conflict])
        self.assertEqual(self.submit_review("review-conflict", review)["verification_status"], "needs_changes")
        self.assertEqual(self.submit_review("closed-conflict", self.sample_review())["verification_status"], "verified")

        args = ("list", "--owner", "owner-a", "--scope-conflicts", "--limit", "1")
        first = self.control(*args)
        self.assertEqual(first["total"], 2)
        second = self.control(*args, "--offset", str(first["next_offset"]))
        self.assertEqual(second["total"], 2)
        self.assertIsNone(second["next_offset"])
        self.assertEqual({first["jobs"][0]["job_id"], second["jobs"][0]["job_id"]},
                         {"report-conflict", "review-conflict"})

    def test_running_list_skips_finished_artifacts(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        done = self.stored_job("finished", {"status": "completed"})
        self.stored_job("live", None)
        args = SimpleNamespace(command="list", owner=None, cwd=None, job_id=None,
                               status="running", needs_attention=False, offset=0, limit=20)
        read_text = Path.read_text

        def read(path, *args, **kwargs):
            self.assertNotEqual(path.parent, done)
            return read_text(path, *args, **kwargs)

        with mock.patch.object(codex_runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])), \
                mock.patch.object(Path, "read_text", read):
            result = codex_runner.list_jobs(args)
        self.assertEqual(result["total"], 1)
        self.assertEqual([job["job_id"] for job in result["jobs"]], ["live"])

    def test_history_reads_runner_source_once_for_multiple_listings(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        for i in range(3):
            self.stored_job(f"listing-{i}", {"status": "completed"}, context=self.sample_context())
        args = SimpleNamespace(command="list", owner=None, cwd=None, job_id=None,
                               status=None, needs_attention=False, offset=0, limit=20)
        source_reads = []
        read_bytes = Path.read_bytes

        def read(path):
            if path == Path(codex_runner.__file__):
                source_reads.append(path)
            return read_bytes(path)

        codex_runner.listing_version.cache_clear()
        try:
            with mock.patch.object(codex_runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])), \
                    mock.patch.object(Path, "read_bytes", read):
                history = codex_runner.list_jobs(args)
                self.assertEqual(history["total"], 3)
                self.assertEqual(len(source_reads), 1)
                self.assertEqual(codex_runner.list_jobs(args), history)
                self.assertEqual(len(source_reads), 1)
        finally:
            codex_runner.listing_version.cache_clear()

    def test_list_jobs_projects_supersedes_job_id_from_routing(self):
        ctx = self.sample_context()
        ctx["routing"] = {"intent_id": "I5", "supersedes_job_id": "20261207-232102-0967b3"}
        self.stored_job("supersede-proj-1", {"status": "completed"}, context=ctx)
        listed = self.control("list", "--job-id", "supersede-proj-1")
        self.assertEqual(listed["total"], 1)
        self.assertEqual(listed["jobs"][0]["context"].get("supersedes_job_id"), "20261207-232102-0967b3")

    def test_list_jobs_preserves_missing_baseline_slot_selection(self):
        ctx = self.sample_context()
        ctx["routing"] = {"worktree_job_id": "j-25", "worktree_selection": "auto_switch"}
        self.stored_job("baseline-failed", {"status": "failed", "error_kind": "missing_baseline", "attempts": 0},
                        context=ctx)
        row = self.control("list", "--owner", ctx["owner"])["jobs"][0]
        self.assertEqual(row["context"].get("worktree_selection"), "auto_switch")
        self.assertEqual((row["error_kind"], row["attempts"], row["report_status"]), ("missing_baseline", 0, "missing"))

    def test_history_reuses_paths_only_within_one_query(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        for i in range(3):
            self.stored_job(f"same-cwd-{i}", {"status": "completed"}, context=self.sample_context(), scope=["src"])
        args = SimpleNamespace(command="list", owner=None, cwd=None, job_id=None,
                               status=None, needs_attention=False, offset=0, limit=20)
        # Off Windows the per-query resolver lstats each directory once instead of calling realpath.
        probe = (codex_runner.os.path, "realpath") if codex_runner.IS_WIN else (codex_runner.os, "lstat")
        with mock.patch.object(codex_runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])), \
                mock.patch.object(*probe, wraps=getattr(*probe)) as resolve:
            def cwd_reads():
                return sum(os.fspath(call.args[0]) == str(self.cwd) for call in resolve.call_args_list)

            history = codex_runner.list_jobs(args)
            self.assertEqual(history["total"], 3)
            self.assertEqual(cwd_reads(), 1)
            # Unchanged finished jobs come from their cached listings, so nothing is resolved again.
            self.assertEqual(codex_runner.list_jobs(args), history)
            self.assertEqual(cwd_reads(), 1)
            # Without cached listings the resolver starts afresh: it is not kept across queries.
            for cached in (Path(self.env["CODEX_RUNNER_HOME"]) / codex_runner.LISTING_CACHE).iterdir():
                cached.unlink()
            self.assertEqual(codex_runner.list_jobs(args), history)
            self.assertEqual(cwd_reads(), 2)
            for cached in (Path(self.env["CODEX_RUNNER_HOME"]) / codex_runner.LISTING_CACHE).iterdir():
                cached.unlink()
            args.owner = "owner-a"
            args.cwd = str(self.cwd)
            self.assertEqual(codex_runner.list_jobs(args), history)
            self.assertEqual(cwd_reads(), 3)

    def test_history_pages_reuse_records_and_only_enrich_selected_jobs(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        for i in range(4):
            jd = self.stored_job(f"history-{i}", {"status": "completed", "thread_id": f"thread-{i}",
                                                  "structured": self.sample_report()}, context=self.sample_context())
            os.utime(jd / "args.json", (1000 + i, 1000 + i))
        read_text = Path.read_text
        # A finished job is enriched once, when its listing is first cached; an unfiltered page touches only its own jobs.
        enriched = {("cold", "unfiltered"): 1, ("cold", "list"): 3, ("cold", "summary"): 0}
        for state in ("cold", "warm"):
            for query in ("unfiltered", "list", "summary"):
                command = "list" if query == "unfiltered" else query
                reads = []

                def read(path, *args, **kwargs):
                    if path.name in ("args.json", "result.json"):
                        reads.append(path)
                    return read_text(path, *args, **kwargs)

                unfiltered = query == "unfiltered"
                args = SimpleNamespace(command=command, owner=None if unfiltered else "owner-a",
                                       cwd=None if unfiltered else str(self.cwd), job_id=None,
                                       status=None, needs_attention=False, offset=1, limit=1, round_limit=20)
                with self.subTest(state=state, query=query), \
                        mock.patch.object(codex_runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])), \
                        mock.patch.object(Path, "read_text", read), \
                        mock.patch.object(codex_runner, "enriched_status", wraps=codex_runner.enriched_status) as enrich:
                    value = codex_runner.list_jobs(args) if command == "list" else codex_runner.summarize_jobs(args)
                    self.assertEqual(value["total"], 4)
                    self.assertEqual(len(reads), len(set(reads)))
                    self.assertEqual(enrich.call_count, enriched.get((state, query), 0))
                    if state == "warm":
                        self.assertEqual(reads, [])
                    elif unfiltered:
                        self.assertEqual({path.parent.name for path in reads}, {"history-2"})
                    if unfiltered:
                        self.assertEqual(value["next_offset"], 2)
                    if command == "list":
                        self.assertEqual(value["jobs"][0]["job_id"], "history-2")
                    else:
                        self.assertEqual(value["groups"][0]["job_ids"], ["history-2"])

    def test_output_logs_use_repeatable_unicode_pages_for_running_and_finished_jobs(self):
        for status in (None, {"status": "failed", "error_kind": "incomplete"}):
            jd = self.stored_job("live-logs" if status is None else "failed-logs", status)
            content = "首行 😀\r\nnext 字\n"
            for artifact, filename in (("stderr", "stderr.log"), ("events", "events.jsonl")):
                with self.subTest(status=status, artifact=artifact):
                    self.assertEqual(self.control("output", jd.name, "--artifact", artifact)["error_kind"], "artifact_missing")
                    (jd / filename).write_bytes(content.encode("utf-8"))
                    pages, offset = [], 0
                    while True:
                        args = ("output", jd.name, "--artifact", artifact, "--limit", "3", "--offset", str(offset))
                        page = self.control(*args)
                        self.assertEqual(self.control(*args), page)
                        self.assertEqual(page["status"], "completed")
                        self.assertEqual(page["total_chars"], len(content))
                        pages.append(page["text"])
                        if page["eof"]:
                            self.assertIsNone(page["next_offset"])
                            break
                        offset = page["next_offset"]
                    self.assertEqual("".join(pages), content)
                    (jd / filename).write_text("")
                    self.assertEqual(self.control("output", jd.name, "--artifact", artifact)["error_kind"], "artifact_empty")

    def test_summary_counts_error_kinds_across_the_full_filtered_range(self):
        for i, kind in enumerate(("router_down", "idle_timeout", "router_down", "schema_invalid", None)):
            self.stored_job(f"error-{i}", {"status": "failed" if kind else "completed", "error_kind": kind,
                                           "thread_id": "same" if i < 2 else f"thread-{i}"}, context=self.sample_context())
        self.stored_job("other-owner-error", {"status": "failed", "error_kind": "permanent"},
                        context=self.sample_context("owner-b"))
        expected = {"router_down": 2, "idle_timeout": 1, "schema_invalid": 1}
        for offset in (0, 1, 100):
            page = self.control("summary", "--owner", "owner-a", "--limit", "1", "--offset", str(offset))
            self.assertEqual(page["error_kinds"], expected)
            self.assertEqual(page["total_jobs"], 5)
        completed = self.control("summary", "--owner", "owner-a", "--status", "completed")
        self.assertEqual(completed["error_kinds"], {"schema_invalid": 1})
        self.assertEqual(self.control("summary", "--owner", "missing")["error_kinds"], {})

    def test_summary_counts_dead_workers_outside_the_selected_page(self):
        jd = self.stored_job("dead-worker", None, context=self.sample_context())
        (jd / "worker.start").write_text("no-longer-the-recorded-process")
        self.stored_job("finished", {"status": "failed", "error_kind": "router_down"}, context=self.sample_context())
        for offset in (0, 10):
            page = self.control("summary", "--owner", "owner-a", "--limit", "1", "--offset", str(offset))
            self.assertEqual(page["error_kinds"], {"worker_died": 1, "router_down": 1})

    def test_history_preserves_invalid_metadata_status_and_owner_filtering(self):
        self.stored_job("invalid-scope", {"status": "completed", "thread_id": "T"},
                        context=self.sample_context(), scope=42)
        self.assertEqual(self.control("status", "invalid-scope")["error_kind"], "invalid_record")
        for command in ("list", "summary"):
            with self.subTest(command=command):
                value = self.control(command)
                self.assertEqual(value["total"], 1)
                if command == "list":
                    self.assertEqual(value["jobs"][0]["error_kind"], "invalid_record")
                else:
                    self.assertEqual(value["groups"][0]["latest_job"]["execution_status"], "unknown")
                self.assertEqual(self.control(command, "--owner", "owner-a")["total"], 0)

    def test_output_large_file_small_pages_use_bounded_reads(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        jd = self.stored_job("bounded-output", {"status": "completed"})
        # The runner resolves job paths; on Windows CI the temp dir is an 8.3 short name.
        source = Path(os.path.realpath(jd)) / "last_message.txt"
        large = " " * 65535 + "\r\n漢😀" + "漢😀\r\n" * 262144
        cases = [(large, offset) for offset in (0, 65534, 65535, 65536, 65537,
                                               len(large) - 2, len(large), len(large) + 1)]
        cases += [("", 0), (" \t\r\n" * 20000, 100000)]
        check = self
        class Counted(io.TextIOWrapper):
            def read(self, size=-1):
                check.assertGreater(size, 0)
                check.assertLessEqual(size, 65536)
                sizes.append(size)
                return super().read(size)
        def open_output(path, mode, **kwargs):
            self.assertEqual(Path(path), source)
            self.assertEqual(mode, "r")
            self.assertEqual(kwargs, {"encoding": "utf-8", "newline": ""})
            return Counted(io.FileIO(path, "r"), **kwargs)

        for content, offset in cases:
            with self.subTest(chars=len(content), offset=offset):
                source.write_bytes(content.encode("utf-8"))
                sizes = []
                args = SimpleNamespace(job_id=jd.name, artifact="report", offset=offset, limit=3)
                with mock.patch.object(codex_runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])), \
                        mock.patch.object(codex_runner, "job_status", return_value={"status": "completed"}), \
                        mock.patch.object(codex_runner, "open", side_effect=open_output, create=True) as opened:
                    page = codex_runner.job_output(args)
                opened.assert_called_once()
                self.assertTrue(sizes)
                if len(content) > 65536:
                    self.assertGreater(len(sizes), 1)
                expected = {"job_id": jd.name, "artifact": "report", "execution_status": "completed",
                            "source_path": str(source), "offset": offset, "limit": 3}
                if not content.strip():
                    expected.update(status="failed", error_kind="artifact_empty", retryable=False)
                elif offset >= len(content):
                    expected.update(status="failed", error_kind="offset_out_of_range", retryable=False,
                                    total_chars=len(content), next_offset=None, eof=True)
                else:
                    text = content[offset:offset + 3]
                    end = offset + len(text)
                    expected.update(status="completed", text=text, total_chars=len(content),
                                    next_offset=end if end < len(content) else None, eof=end >= len(content))
                self.assertEqual(page, expected)

    def test_output_unicode_pagination_is_complete_repeatable_and_controlled(self):
        context = self.sample_context()
        jd = self.stored_job("output", {"status": "completed"}, context=context)
        content = "漢" * 3999 + "😀" + "第二页" * 1800 + "\r\nEND"
        with open(jd / "last_message.txt", "w", encoding="utf-8", newline="") as f:
            f.write(content)
        pages = []
        offset = 0
        while True:
            page = self.control("output", "output", "--offset", str(offset))
            self.assertEqual(page["status"], "completed")
            self.assertEqual(page["total_chars"], len(content))
            self.assertEqual(self.control("output", "output", "--offset", str(offset)), page)
            pages.append(page["text"])
            if page["eof"]:
                self.assertIsNone(page["next_offset"])
                break
            offset = page["next_offset"]
        self.assertEqual("".join(pages), content)
        self.assertTrue(pages[0].endswith("😀"))
        context_page = self.control("output", "output", "--artifact", "context", "--limit", "8000")
        self.assertEqual(json.loads(context_page["text"]), context)
        result_page = self.control("output", "output", "--artifact", "result")
        self.assertEqual(json.loads(result_page["text"]), {"status": "completed"})
        self.assertEqual(self.control("output", "output", "--offset", str(len(content)))["error_kind"], "offset_out_of_range")
        self.assertEqual(self.control("output", "../output")["error_kind"], "bad_arguments")
        self.assertEqual(self.control("output", "output", "--limit", "8001")["error_kind"], "bad_arguments")

    def test_output_distinguishes_pending_missing_empty_and_legacy_context(self):
        pending = self.stored_job("running", None)
        (pending / "last_message.txt").write_text("stale previous attempt")
        self.assertEqual(self.control("output", "running")["error_kind"], "artifact_pending")
        empty = self.stored_job("empty", {"status": "completed"})
        self.assertEqual(self.control("output", "empty")["error_kind"], "artifact_missing")
        (empty / "last_message.txt").write_text("")
        self.assertEqual(self.control("output", "empty")["error_kind"], "artifact_empty")
        self.assertEqual(self.control("output", "empty", "--artifact", "context")["error_kind"], "legacy_context_missing")
        (empty / "args.json").write_text("[]")
        self.assertEqual(self.control("status", "empty")["error_kind"], "invalid_record")

    def test_runner_phases_expose_retry_without_changing_retry_policy(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        parser = codex_runner.Parser()
        codex_runner.add_task_arguments(parser)
        args = parser.parse_args(["--cwd", str(self.cwd), "--sandbox", "danger-full-access", "--resume", "W", "--backoff", "0.1"])
        jd = self.stored_job("phases", None, resume="W")
        waits = []
        def observe_retry(delay):
            status = codex_runner.job_status(jd.name)
            waits.append(status)
            self.assertEqual(status["phase"], "retry_wait")
            self.assertEqual(status["attempt"], 1)
            self.assertEqual(status["last_error_kind"], "router_down")
            self.assertIsInstance(status["retry_at"], float)
            self.assertGreater(delay, 0)
        with mock.patch.object(codex_runner, "HOME", Path(self.tmp.name) / "home"), \
                mock.patch.dict(os.environ, {**self.env, "FAKE_MODE": "warnings_then_ok"}), \
                mock.patch.object(codex_runner, "router_reachable", side_effect=[False, True]), \
                mock.patch.object(codex_runner, "time", wraps=codex_runner.time) as runner_clock:
            runner_clock.sleep.side_effect = observe_retry
            result = codex_runner.execute(args, "a new resume task", jd)
        self.assertEqual(result["status"], "completed")
        self.assertEqual(result["attempts"], 2)
        self.assertEqual(len(waits), 1)
        self.assertEqual(task_prompt(self.calls()[-1]["prompt"]), "a new resume task")
        events = [json.loads(s) for s in (jd / "events.jsonl").read_text().splitlines()]
        phases = [e for e in events if e["type"] == "runner.phase"]
        self.assertEqual([e["phase"] for e in phases], ["router_check", "retry_wait", "router_check", "codex_running", "finalizing"])
        activity = codex_runner.runner_activity(jd / "events.jsonl")
        self.assertEqual(activity["attempt"], 2)
        self.assertEqual(activity["last_error_kind"], "router_down")
        self.assertIsNone(activity["retry_at"])
        with (jd / "events.jsonl").open("a", encoding="utf-8") as f:
            f.write(json.dumps({"type": "item.completed", "item": {"type": "reasoning", "text": "x" * 140000}}) + "\n")
        self.assertEqual(codex_runner.runner_activity(jd / "events.jsonl"), activity)
        (jd / "result.json").write_text(json.dumps({"status": "failed", "error_kind": "runner_error"}))
        self.assertEqual(self.control("status", jd.name)["last_error_kind"], "runner_error")

    def test_unknown_job_is_reported(self):
        self.assertEqual(self.control("status", "nope")["error_kind"], "unknown_job")

    def test_running_status_reports_current_reconnect(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        home = Path(self.tmp.name) / "home"
        jd = home / "jobs" / "live-reconnect"
        jd.mkdir(parents=True)
        codex_runner.runner_event(jd, 1, "codex_running")
        with mock.patch.object(codex_runner, "HOME", home), mock.patch.object(codex_runner, "recorded_pid", return_value=os.getpid()):
            events = jd / "events.jsonl"
            with events.open("a", encoding="utf-8") as f:
                f.write(json.dumps({"type": "error", "message": "Reconnecting... 1/5 (timed out)"}) + "\n")
            status = codex_runner.job_status(jd.name)
            self.assertEqual((status["status"], status["phase"]), ("running", "codex_reconnecting"))
            with events.open("a", encoding="utf-8") as f:
                f.write(json.dumps({"type": "item.started", "item": {"type": "command_execution", "command": "true"}}) + "\n")
            self.assertEqual(codex_runner.job_status(jd.name)["phase"], "codex_running")

    def test_runner_activity_reads_only_the_tail_on_repeated_queries(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        phase = {"type": "runner.phase", "phase": "retry_wait", "attempt": 2, "reason": "transient", "retry_at": 123}
        history = (json.dumps({"type": "item.completed", "item": {"text": "x" * 1000}}) + "\n").encode() * 4096
        payload = history + (json.dumps(phase) + "\nnot json\n").encode()
        sizes = []
        class Counted(io.BytesIO):
            def read(self, *args):
                data = super().read(*args)
                sizes.append(len(data))
                return data
            def readline(self, *args):
                data = super().readline(*args)
                sizes.append(len(data))
                return data
            def __next__(self):
                data = self.readline()
                if not data:
                    raise StopIteration
                return data
        with mock.patch.object(codex_runner, "open", side_effect=lambda *a, **kw: Counted(payload), create=True):
            for _ in range(2):
                self.assertEqual(codex_runner.runner_activity(Path("events.jsonl")),
                                 {"phase": "retry_wait", "attempt": 2, "last_error_kind": "transient", "retry_at": 123})
        self.assertLessEqual(sum(sizes), 2 * 65536)

    def test_finished_status_uses_the_saved_phase_without_reading_events(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        jd = self.stored_job("finished-phase", {"status": "completed"}, sandbox="read-only")
        codex_runner.runner_event(jd, 2, "finalizing", "transient")
        codex_runner.write_result(jd, {"status": "completed", "attempts": 2})
        with mock.patch.object(codex_runner, "HOME", Path(self.tmp.name) / "home"), \
                mock.patch.object(codex_runner, "runner_activity", side_effect=AssertionError("reread finished events")):
            status = codex_runner.job_status(jd.name)
        self.assertEqual((status["phase"], status["attempt"], status["last_error_kind"], status["retry_at"]),
                         ("finalizing", 2, "transient", None))

    def test_worker_finishing_during_status_check_is_not_reported_dead(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        job_dir = Path(self.tmp.name) / "home" / "jobs" / "raced"
        job_dir.mkdir(parents=True)
        (job_dir / "worker.pid").write_text("1")

        def worker_exits_after_writing_result(_pid):
            (job_dir / "result.json").write_text(json.dumps({"status": "completed"}))
            return False

        with mock.patch.object(codex_runner, "HOME", Path(self.tmp.name) / "home"), \
                mock.patch.object(codex_runner, "pid_alive", worker_exits_after_writing_result):
            self.assertEqual(codex_runner.job_status("raced")["status"], "completed")

    def old_job(self, args):
        """A job whose worker pid is alive but was recorded in an earlier boot (WSL restarted since)."""
        job_dir = Path(self.tmp.name) / "home" / "jobs" / f"old-{len(list(Path(self.tmp.name).glob('home/jobs/*')))}"
        job_dir.mkdir(parents=True)
        (job_dir / "args.json").write_text(json.dumps(args))
        (job_dir / "events.jsonl").write_text("not json\n" + json.dumps({"type": "thread.started", "thread_id": "T-old"}) + "\n")
        (job_dir / "worker.pid").write_text(str(os.getpid()))
        (job_dir / "boot_id").write_text("an-earlier-boot")
        return job_dir

    def lost_job(self, job_id, *, boot="00000000-0000-0000-0000-000000000001:10", age=600):
        context = {"owner": "S1", "task": "write a file", "acceptance": ["file saved"], "write": True}
        job = self.stored_job(job_id, None, sandbox="workspace-write", context=context, scope=["src"])
        if boot is not None:
            (job / "boot_id").write_text(boot.partition(":")[0] if os.name == "nt" else boot)
        for name, pid, start in (("worker", "123", "11"), ("codex", "456", "12")):
            (job / f"{name}.pid").write_text(pid)
            (job / f"{name}.start").write_text(start)
        phase = {"type": "runner.phase", "phase": "codex_running", "attempt": 2}
        (job / "phase.json").write_text(json.dumps(phase), "utf-8")
        (job / "events.jsonl").write_text('{"type":"thread.started","thread_id":"T-lost"}\n', "utf-8")
        active_at = time.time() - age
        for name in ("events.jsonl", "phase.json"):
            os.utime(job / name, (active_at, active_at))
        return job

    @contextmanager
    def lost_proc(self, worker=None, codex=None):
        import codex_runner

        def process_observation(pid):
            start = {1: "10", 123: worker, 456: codex}[pid]
            if start is None:
                # What the real proc_start raises for a missing process: no /proc entry on Linux, no handle on Windows.
                raise ProcessLookupError(pid) if os.name == "nt" else FileNotFoundError(f"/proc/{pid}/stat")
            if isinstance(start, OSError):
                raise start
            return start

        with mock.patch.object(codex_runner, "kernel_boot_id", return_value="00000000-0000-0000-0000-000000000001"), \
                mock.patch.object(codex_runner, "proc_start", side_effect=process_observation):
            yield

    def test_executor_loss_never_finalizes_a_live_worker_residual_codex_or_proc_error(self):
        import codex_runner

        cases = [("live-worker", "11", None), ("residual", None, "12"),
                 ("worker-error", PermissionError("proc denied"), None),
                 ("codex-error", None, OSError("proc read failed"))]
        with mock.patch.object(codex_runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])):
            for name, worker, codex in cases:
                with self.subTest(name=name), self.lost_proc(worker, codex), \
                        mock.patch.object(codex_runner, "process_start", side_effect=lambda pid: worker if pid == 123 else codex):
                    job = self.lost_job(name)
                    value = codex_runner.job_status(name)
                    self.assertFalse((job / "result.json").exists())
                    if name == "live-worker":
                        self.assertEqual(value["status"], "running")
                    if name == "residual":
                        self.assertEqual(value["residual_codex_pid"], 456)

    def test_executor_loss_persists_previous_boot_once_and_recovers_metadata(self):
        import codex_runner

        job = self.lost_job("old-boot", boot="00000000-0000-0000-0000-000000000002:10", age=0)
        active_at = (job / "phase.json").stat().st_mtime
        with mock.patch.object(codex_runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])), self.lost_proc("11", "12"):
            first = codex_runner.job_status(job.name)
            self.assertEqual((first["error_kind"], first.get("lost_reason")), ("executor_lost", "boot_changed"))
            result = json.loads((job / "result.json").read_text("utf-8"))
            self.assertEqual(codex_runner.job_status(job.name), first)
        self.assertEqual((result["status"], result["retryable"], result["attempts"], result["thread_id"], result["phase"]),
                         ("failed", False, 2, "T-lost", "lost"))
        self.assertEqual(result["started_at"], (job / "args.json").stat().st_mtime)
        self.assertEqual(result["last_activity_at"], active_at)
        self.assertGreaterEqual(result["finished_at"], active_at)
        self.assertEqual(result["context"], json.loads((job / "args.json").read_text("utf-8"))["context"])
        self.assertEqual(result["scope"], ["src"])
        self.assertEqual(result["report_status"], "missing")
        self.assertEqual(json.loads((job / "phase.json").read_text("utf-8"))["phase"], "lost")
        self.assertEqual((job / "events.jsonl").read_text("utf-8").count('"phase": "lost"'), 1)

    def test_executor_loss_waits_for_both_activity_mtimes_then_accepts_legacy(self):
        import codex_runner

        with mock.patch.object(codex_runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])), self.lost_proc(codex="99"):
            for legacy in (False, True):
                for name in ("phase.json", "events.jsonl"):
                    with self.subTest(legacy=legacy, newest=name):
                        job = self.lost_job(f"threshold-{legacy}-{name.split('.')[0]}")
                        if legacy:
                            (job / "boot_id").unlink()
                        else:
                            (job / "boot_id").write_text("00000000-0000-0000-0000-000000000001:9")
                        recent = time.time() - 30
                        os.utime(job / name, (recent, recent))
                        codex_runner.job_status(job.name)
                        self.assertFalse((job / "result.json").exists())
                        with mock.patch.object(sys, "argv", [str(RUNNER), "status", job.name, "--lost-after", "20"]), \
                                mock.patch.object(codex_runner, "emit") as emit:
                            codex_runner.main()
                        self.assertEqual(emit.call_args.args[0].get("lost_reason"), "worker_exited")
                        self.assertEqual(json.loads((job / "result.json").read_text("utf-8"))["error_kind"], "executor_lost")

    def test_executor_loss_reconciles_list_summary_and_writer_admission_without_diff(self):
        import codex_runner

        home = Path(self.env["CODEX_RUNNER_HOME"])
        home.mkdir()
        (home / "locks").mkdir()
        (home / "step-failures.json").write_text("{}", "utf-8")
        with mock.patch.object(codex_runner, "HOME", home), self.lost_proc(), \
                mock.patch.object(codex_runner, "acquire_file_lock", wraps=codex_runner.acquire_file_lock) as lock, \
                mock.patch.object(codex_runner, "diff_end", side_effect=AssertionError("late diff in reconciliation")):
            for command in ("list", "summary", "admission"):
                with self.subTest(command=command):
                    job = self.lost_job(f"via-{command}")
                    (job / "diff-base.json").touch()
                    if command == "admission":
                        waiter = self.stored_job("waiter", None)
                        roots = codex_runner.write_lock_roots(str(self.cwd), "workspace-write", None)
                        self.assertFalse(codex_runner.earlier_writer_waiting(waiter, roots))
                    else:
                        argv = [str(RUNNER), command, "--job-id", job.name]
                        if command == "list":
                            argv += ["--status", "running"]
                        with mock.patch.object(sys, "argv", argv), mock.patch.object(codex_runner, "emit") as emit:
                            codex_runner.main()
                        value = emit.call_args.args[0]
                        if command == "list":
                            self.assertEqual(value["total"], 0)
                        else:
                            self.assertEqual(value["error_kinds"], {"executor_lost": 1})
                    self.assertTrue((job / "result.json").exists())
            self.assertTrue(lock.call_args_list)
            self.assertFalse(any(call.kwargs.get("blocking") for call in lock.call_args_list))

    def test_executor_loss_racing_reconciler_after_reload_publishes_once(self):
        import codex_runner

        job = self.lost_job("raced-loss")
        home = Path(self.env["CODEX_RUNNER_HOME"])
        entered, release = Event(), Event()
        write = codex_runner.write_result

        def pause_write(*args, **kwargs):
            entered.set()
            self.assertTrue(release.wait(5))
            return write(*args, **kwargs)

        with mock.patch.object(codex_runner, "HOME", home), self.lost_proc(), \
                mock.patch.object(codex_runner, "write_result", side_effect=pause_write) as publish, \
                ThreadPoolExecutor(2) as pool:
            first = pool.submit(codex_runner.job_status, job.name)
            try:
                self.assertTrue(entered.wait(5), "first reconciler never reached result publication")
                spec = importlib.util.spec_from_file_location("reloaded_runner", RUNNER)
                reloaded = importlib.util.module_from_spec(spec)
                spec.loader.exec_module(reloaded)
                second = pool.submit(reloaded.job_status, job.name).result(2)
                self.assertEqual(second["error_kind"], "worker_died")
                self.assertFalse((job / "result.json").exists())
            finally:
                release.set()
            self.assertEqual(first.result(5)["error_kind"], "executor_lost")
            self.assertEqual(reloaded.job_status(job.name), first.result())
            publish.assert_called_once()
        self.assertEqual((job / "events.jsonl").read_text("utf-8").count('"phase": "lost"'), 1)

    def test_a_worker_from_before_a_restart_is_dead_keeps_its_thread_and_cancel_kills_nothing(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        with mock.patch.object(codex_runner, "HOME", Path(self.tmp.name) / "home"):
            job_dir = self.old_job({"sandbox": "workspace-write", "resume": None})
            codex_runner.runner_event(job_dir, 1, "retry_wait", "router_down", time.time() + 30)
            status = codex_runner.job_status(job_dir.name)
            self.assertEqual((status["phase"], status["attempt"], status["retry_at"]), ("interrupted", 1, None))
            self.assertEqual((status["status"], status["error_kind"], status["retryable"], status["thread_id"], status["sandbox"]),
                             ("failed", "worker_died", True, "T-old", "workspace-write"))
            with mock.patch.object(sys, "argv", [str(RUNNER), "cancel", job_dir.name]), \
                    mock.patch.object(codex_runner, "kill_tree") as kill, \
                    mock.patch.object(codex_runner, "emit") as emit:
                codex_runner.main()
            kill.assert_not_called()
            self.assertEqual(emit.call_args.args[0]["error_kind"], "worker_died")
            self.assertFalse((job_dir / "result.json").exists())
            # Jobs started before boot ids were recorded keep the plain pid check.
            (job_dir / "boot_id").unlink()
            self.assertEqual(codex_runner.job_status(job_dir.name)["status"], "running")

    def test_a_dead_read_only_worker_offers_only_the_writer_thread_it_resumed(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        cases = (
            ({"sandbox": "read-only"}, None),                       # read-only: --ephemeral, own thread cannot resume
            ({"sandbox": "read-only", "resume": "W"}, "W"),         # resumed a writer thread -> still resumable
            ({"sandbox": "workspace-write"}, "T-old"),              # writer: thread.started from events
            ({"sandbox": "danger-full-access"}, "T-old"),          # host_access writer keeps its thread too
        )
        with mock.patch.object(codex_runner, "HOME", Path(self.tmp.name) / "home"):
            for args, expected in cases:
                with self.subTest(args=args):
                    status = codex_runner.job_status(self.old_job(args).name)
                    self.assertEqual((status["error_kind"], status["thread_id"]), ("worker_died", expected))
            # Writer that died before Codex printed thread.started (during the lock/snapshot/backoff): fall back to --resume.
            jd = self.old_job({"sandbox": "workspace-write", "resume": "W"})
            (jd / "events.jsonl").unlink()
            s = codex_runner.job_status(jd.name)
            self.assertEqual((s["error_kind"], s["thread_id"]), ("worker_died", "W"))

    def test_start_records_the_boot_id(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        job = self.invoke(command="start", mode="slow_ok", env={"FAKE_SLEEP": "1"})
        job_dir = Path(self.tmp.name) / "home" / "jobs" / job["job_id"]
        self.assertEqual((job_dir / "boot_id").read_text(), codex_runner.boot_id())
        self.assertEqual(self.control("status", job["job_id"], "--wait", "30")["status"], "completed")

    def test_start_prunes_only_long_finished_job_and_run_dirs(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        with mock.patch.object(codex_runner, "HOME", Path(self.tmp.name) / "home"):
            old_job = codex_runner.HOME / "jobs" / "old"
            fresh_job = codex_runner.HOME / "jobs" / "fresh"
            old_run = codex_runner.HOME / "runs" / "old"
            for d in (old_job, fresh_job, old_run):
                d.mkdir(parents=True)
                (d / "result.json").write_text("{}")
            stale = time.time() - codex_runner.PRUNE_TTL - 86400
            for d in (old_job, old_run):
                os.utime(d / "result.json", (stale, stale))
                os.utime(d, (stale, stale))
            codex_runner.prune_old("jobs")
            codex_runner.prune_old("runs")
            self.assertFalse(old_job.exists())
            self.assertFalse(old_run.exists())
            self.assertTrue(fresh_job.exists())
            codex_runner.prune_old("missing")  # absent subdir is a no-op, not an error

    def test_storage_limit_prunes_oldest_finished_jobs_and_runs_before_new_task(self):
        for command in ("run", "start"):
            with self.subTest(command=command):
                home = Path(self.tmp.name) / command
                entries = []
                for subdir, name, age in (("jobs", "oldest", 300), ("runs", "older", 200), ("jobs", "newest", 100)):
                    d = home / subdir / name
                    d.mkdir(parents=True)
                    (d / "result.json").write_text(json.dumps({"status": "completed"}))
                    (d / "events.jsonl").write_bytes(b"x" * 8192)
                    saved = time.time() - age
                    os.utime(d / "result.json", (saved, saved))
                    # Directory timestamps do not define retention order.
                    os.utime(d, (saved + 2 * age, saved + 2 * age))
                    entries.append(d)
                size = lambda d: sum(p.stat().st_size for p in d.rglob("*") if p.is_file())
                limit = size(entries[-1]) + 1
                result = self.invoke("--max-storage-mb", str(limit / 1024 ** 2), command=command,
                                     env={"CODEX_RUNNER_HOME": str(home)})
                if command == "start":
                    with mock.patch.dict(self.env, {"CODEX_RUNNER_HOME": str(home)}):
                        result = self.control("status", result["job_id"], "--wait", "10")
                self.assertEqual(result["status"], "completed", result)
                self.assertFalse(entries[0].exists())
                self.assertFalse(entries[1].exists())
                self.assertTrue(entries[2].exists())
                self.assertTrue(Path(result["log_dir"]).is_dir())

    def test_storage_limit_keeps_active_unfinished_invalid_and_identity_checked_records(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        kept = []
        for name, result, pid_file in (("running", {"status": "running"}, None), ("queued", None, "worker.pid"),
                                      ("worker-alive", {"status": "completed"}, "worker.pid"),
                                      ("codex-alive", {"status": "failed"}, "codex.pid"),
                                      ("unfinished", None, None), ("invalid", {}, None)):
            d = self.stored_job(name, result)
            if result is not None:
                updated = time.time() - 300
                os.utime(d / "result.json", (updated, updated))
            (d / "worker.pid").unlink(missing_ok=True)
            (d / "events.jsonl").write_bytes(b"x" * 8192)
            if pid_file:
                codex_runner.record_pid(d / pid_file, os.getpid())
            kept.append(d)
        reused = self.stored_job("reused", {"status": "cancelled"})
        updated = time.time() - 300
        os.utime(reused / "result.json", (updated, updated))
        codex_runner.record_pid(reused / "worker.pid", os.getpid())
        (reused / "worker.start").write_text("a different process start")
        with mock.patch.object(codex_runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])):
            codex_runner.prune_storage(0.001)
        self.assertFalse(reused.exists())
        self.assertTrue(all(d.exists() for d in kept))
        self.assertEqual(self.calls(), [])

    def test_storage_limit_continues_after_a_failed_deletion(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        oldest = self.stored_job("oldest", {"status": "failed"})
        newer = self.stored_job("newer", {"status": "completed"})
        os.utime(oldest / "result.json", (1, 1))
        updated = time.time() - 300
        os.utime(newer / "result.json", (updated, updated))
        remove = codex_runner.shutil.rmtree
        def fail_oldest(d, **kwargs):
            if d == oldest:
                raise PermissionError("busy")
            return remove(d, **kwargs)
        with mock.patch.object(codex_runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])), \
                mock.patch.object(codex_runner.shutil, "rmtree", side_effect=fail_oldest):
            codex_runner.prune_storage(0.000001)
        self.assertTrue(oldest.exists())
        self.assertFalse(newer.exists())

    def test_storage_limit_ignores_symlinks_to_large_external_files(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        old_jobs = []
        updated = time.time() - 300
        for index in range(3):
            d = self.stored_job(f"old-{index}", {"status": "completed"})
            os.utime(d / "result.json", (updated + index, updated + index))
            (d / "events.jsonl").write_bytes(b"x" * 4096)
            old_jobs.append(d)

        running = self.stored_job("running-with-symlink", None)
        (running / "worker.pid").unlink(missing_ok=True)
        codex_runner.record_pid(running / "worker.pid", os.getpid())
        evidence = running / "evidence"
        evidence.mkdir()

        home = Path(self.env["CODEX_RUNNER_HOME"])
        regular_size = codex_runner.storage_size(home / "jobs")

        def make_sparse(path, size):
            path.write_bytes(b"")
            if os.name == "nt":
                try:
                    subprocess.run(["fsutil", "sparse", "setflag", str(path)], check=True, capture_output=True)
                except (OSError, subprocess.CalledProcessError) as e:
                    self.skipTest(f"sparse file is unavailable on Windows: {e}")
                with open(path, "r+b") as f:
                    f.seek(size - 1)
                    f.write(b"\0")
            else:
                with open(path, "r+b") as f:
                    f.truncate(size)

        with tempfile.TemporaryDirectory() as external:
            external_root = Path(external)
            sparse = external_root / "disk.vmdk"
            make_sparse(sparse, 3 * 1024 ** 3)
            external_dir = external_root / "nested"
            external_dir.mkdir()
            make_sparse(external_dir / "other.vmdk", 3 * 1024 ** 3)
            try:
                (evidence / "disk.vmdk").symlink_to(sparse)
                (evidence / "linked-dir").symlink_to(external_dir, target_is_directory=True)
                (evidence / "dangling.vmdk").symlink_to(external_root / "missing.vmdk")
            except OSError as e:
                if os.name == "nt":
                    self.skipTest(f"symlinks are unavailable: {e}")
                raise

            with mock.patch.object(codex_runner, "HOME", home):
                codex_runner.prune_storage(2048)
                measured = codex_runner.storage_size(home / "jobs")

            self.assertTrue(all(d.is_dir() for d in old_jobs), "symlinked external file caused old jobs to be pruned")
            self.assertEqual(measured, regular_size)
            self.assertEqual(codex_runner.storage_size(evidence / "linked-dir"), 0)
            self.assertTrue(running.is_dir())
            self.assertTrue(sparse.is_file())

    def test_storage_limit_keeps_ancestor_chain_of_running_verification_job(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        context = self.sample_context()
        grandparent = self.stored_job("grandparent", {"status": "completed"}, context=context)
        source = self.stored_job(
            "source",
            {"status": "completed"},
            context={**context, "continuation": {"parent_job_id": grandparent.name, "answers": [], "resolution": "continue"}},
        )
        alive_source = self.stored_job("alive-source", {"status": "completed"}, context=context)
        unrelated = self.stored_job("unrelated", {"status": "completed"}, context=context)
        base = time.time() - 600
        for offset, directory in enumerate((grandparent, source, alive_source, unrelated)):
            os.utime(directory / "result.json", (base + offset * 10, base + offset * 10))
            (directory / "events.jsonl").write_bytes(b"x" * 8192)

        verifier = self.stored_job("running-verifier", None, context={**context, "verification_of": source.name})
        (verifier / "worker.pid").unlink(missing_ok=True)
        codex_runner.record_pid(verifier / "worker.pid", os.getpid())

        alive_child = self.stored_job(
            "alive-continuation",
            {"status": "completed"},
            context={**context, "continuation": {"parent_job_id": alive_source.name, "answers": [], "resolution": "continue"}},
        )
        os.utime(alive_child / "result.json", (base + 50, base + 50))
        codex_runner.record_pid(alive_child / "worker.pid", os.getpid())

        with mock.patch.object(codex_runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])):
            codex_runner.prune_storage(0.001)

        self.assertTrue(source.is_dir(), "verification target of a running job was pruned")
        self.assertTrue(grandparent.is_dir(), "ancestor of a running verification target was pruned")
        self.assertTrue(alive_source.is_dir(), "parent of a job with a live process was pruned")
        self.assertTrue(verifier.is_dir())
        self.assertTrue(alive_child.is_dir())
        self.assertFalse(unrelated.exists(), "unrelated old job should be pruned when over the storage limit")

    @unittest.skipUnless(os.name == "nt", "NTFS junctions exist only on Windows")
    def test_storage_limit_ignores_windows_junction_to_large_external_dir(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        old_jobs = []
        updated = time.time() - 300
        for index in range(3):
            d = self.stored_job(f"old-{index}", {"status": "completed"})
            os.utime(d / "result.json", (updated + index, updated + index))
            (d / "events.jsonl").write_bytes(b"x" * 4096)
            old_jobs.append(d)

        running = self.stored_job("running-with-junction", None)
        (running / "worker.pid").unlink(missing_ok=True)
        codex_runner.record_pid(running / "worker.pid", os.getpid())
        evidence = running / "evidence"
        evidence.mkdir()

        home = Path(self.env["CODEX_RUNNER_HOME"])
        regular_size = codex_runner.storage_size(home / "jobs")

        with tempfile.TemporaryDirectory() as external:
            external_root = Path(external)
            sparse = external_root / "disk.vmdk"
            sparse.write_bytes(b"")
            try:
                subprocess.run(["fsutil", "sparse", "setflag", str(sparse)], check=True, capture_output=True)
            except (OSError, subprocess.CalledProcessError) as e:
                self.skipTest(f"sparse file is unavailable on Windows: {e}")
            with open(sparse, "r+b") as f:
                f.seek(3 * 1024 ** 3 - 1)
                f.write(b"\0")

            link = evidence / "linked-dir"
            subprocess.run(["cmd", "/c", "mklink", "/J", str(link), str(external_root)], check=True, capture_output=True)
            try:
                with mock.patch.object(codex_runner, "HOME", home):
                    codex_runner.prune_storage(2048)
                    measured = codex_runner.storage_size(home / "jobs")
                    junction_size = codex_runner.storage_size(link)
            finally:
                try:
                    os.rmdir(link)
                except OSError:
                    pass

            self.assertTrue(all(d.is_dir() for d in old_jobs), "NTFS junction caused old jobs to be pruned")
            self.assertEqual(measured, regular_size)
            self.assertEqual(junction_size, 0)
            self.assertTrue(running.is_dir())
            self.assertTrue(sparse.is_file())

    @unittest.skipUnless(os.name == "nt", "NTFS junctions exist only on Windows")
    def test_storage_limit_skips_top_level_windows_junction_job_dir(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        old_jobs = []
        updated = time.time() - 300
        for index in range(2):
            d = self.stored_job(f"old-{index}", {"status": "completed"})
            os.utime(d / "result.json", (updated + index, updated + index))
            (d / "events.jsonl").write_bytes(b"x" * 4096)
            old_jobs.append(d)

        home = Path(self.env["CODEX_RUNNER_HOME"])
        with tempfile.TemporaryDirectory() as external:
            target = Path(external) / "external-job"
            target.mkdir()
            (target / "result.json").write_text(json.dumps({"status": "completed"}), "utf-8")
            os.utime(target / "result.json", (updated - 300, updated - 300))
            (target / "events.jsonl").write_bytes(b"x" * 65536)

            link = home / "jobs" / "junc-job"
            subprocess.run(["cmd", "/c", "mklink", "/J", str(link), str(target)], check=True, capture_output=True)
            try:
                with mock.patch.object(codex_runner, "HOME", home):
                    codex_runner.prune_storage(32768 / (1024 ** 2))
                self.assertTrue(all(d.is_dir() for d in old_jobs), "top-level junction job caused other old jobs to be pruned")
                self.assertTrue((target / "result.json").is_file(), "junction target directory was modified")
            finally:
                try:
                    os.rmdir(link)
                except OSError:
                    pass

    def test_storage_limit_prunes_through_symlinked_jobs_root(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        home = Path(self.env["CODEX_RUNNER_HOME"])
        home.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory() as external:
            external_root = Path(external)
            real_jobs = external_root / "real_jobs"
            real_jobs.mkdir()
            try:
                (home / "jobs").symlink_to(real_jobs, target_is_directory=True)
            except OSError as e:
                if os.name == "nt":
                    self.skipTest(f"directory symlink is unavailable: {e}")
                raise

            updated = time.time() - 300
            old_job = real_jobs / "old-job"
            old_job.mkdir()
            (old_job / "args.json").write_text(json.dumps({"cwd": str(self.cwd)}), "utf-8")
            (old_job / "result.json").write_text(json.dumps({"status": "completed"}), "utf-8")
            os.utime(old_job / "result.json", (updated, updated))
            (old_job / "events.jsonl").write_bytes(b"x" * 8192)

            running = real_jobs / "running-job"
            running.mkdir()
            (running / "args.json").write_text(json.dumps({"cwd": str(self.cwd)}), "utf-8")
            codex_runner.record_pid(running / "worker.pid", os.getpid())
            evidence = running / "evidence"
            evidence.mkdir()
            sparse = external_root / "big.vmdk"
            sparse.write_bytes(b"")
            if os.name == "nt":
                try:
                    subprocess.run(["fsutil", "sparse", "setflag", str(sparse)], check=True, capture_output=True)
                except (OSError, subprocess.CalledProcessError) as e:
                    self.skipTest(f"sparse file is unavailable on Windows: {e}")
                with open(sparse, "r+b") as f:
                    f.seek(3 * 1024 ** 3 - 1)
                    f.write(b"\0")
            else:
                with open(sparse, "r+b") as f:
                    f.truncate(3 * 1024 ** 3)
            try:
                (evidence / "big.vmdk").symlink_to(sparse)
            except OSError as e:
                if os.name == "nt":
                    self.skipTest(f"file symlink is unavailable: {e}")
                raise

            with mock.patch.object(codex_runner, "HOME", home):
                codex_runner.prune_storage(2048)
                self.assertTrue(old_job.is_dir(), "evidence symlink under symlinked jobs root should not trigger pruning")
                codex_runner.prune_storage(0.001)

            self.assertFalse(old_job.exists(), "symlinked HOME/jobs root prevented pruning old jobs")
            self.assertTrue(running.is_dir())

    def test_storage_limit_symlinked_jobs_root_does_not_undercharge_runs_cleanup(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        home = Path(self.env["CODEX_RUNNER_HOME"])
        home.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory() as external:
            real_jobs = Path(external) / "real_jobs"
            real_jobs.mkdir()
            try:
                (home / "jobs").symlink_to(real_jobs, target_is_directory=True)
            except OSError as e:
                if os.name == "nt":
                    self.skipTest(f"directory symlink is unavailable: {e}")
                raise

            base = time.time() - 600
            old_job = real_jobs / "old-job"
            old_job.mkdir()
            (old_job / "args.json").write_text(json.dumps({"cwd": str(self.cwd)}), "utf-8")
            (old_job / "result.json").write_text(json.dumps({"status": "completed"}), "utf-8")
            os.utime(old_job / "result.json", (base, base))
            (old_job / "events.jsonl").write_bytes(b"x" * 8192)

            old_run = home / "runs" / "old-run"
            old_run.mkdir(parents=True)
            (old_run / "result.json").write_text(json.dumps({"status": "completed"}), "utf-8")
            os.utime(old_run / "result.json", (base + 300, base + 300))
            (old_run / "events.jsonl").write_bytes(b"x" * 16384)

            with mock.patch.object(codex_runner, "HOME", home):
                codex_runner.prune_storage(12000 / (1024 ** 2))

            self.assertFalse(old_job.exists(), "old job under symlinked HOME/jobs should be pruned")
            self.assertFalse(old_run.exists(), "old run over 12000-byte limit should still be pruned after deleting old job")

    def test_capacity_keeps_results_published_within_the_last_minute(self):
        recent = self.stored_job("recent", {"status": "completed"})
        older = self.stored_job("older", {"status": "completed"})
        for directory, age in ((recent, 5), (older, 300)):
            updated = time.time() - age
            os.utime(directory / "result.json", (updated, updated))
            (directory / "events.jsonl").write_bytes(b"x" * 8192)

        result = self.invoke("--max-storage-mb", "0.001")
        self.assertEqual(result["status"], "completed", result)
        self.assertTrue(recent.is_dir(), "capacity reclamation deleted the just-published result")
        self.assertFalse(older.exists())

    def test_capacity_keeps_routing_ancestor_of_the_continuation_parent(self):
        context = self.sample_context()
        ancestor = self.stored_job("ancestor", {"status": "completed"}, context=context)
        parent = self.stored_job("parent", {"status": "completed"},
                                 context={**context, "routing": {"parent_job_id": ancestor.name}})
        unrelated = self.stored_job("unrelated", {"status": "completed"}, context=context)
        for directory in (ancestor, parent, unrelated):
            updated = time.time() - 300
            os.utime(directory / "result.json", (updated, updated))
            (directory / "events.jsonl").write_bytes(b"x" * 8192)

        continuation = {"parent_job_id": parent.name, "answers": [], "resolution": "continue"}
        result = self.invoke("--context-json", "--max-storage-mb", "0.001",
                             prompt=json.dumps({"prompt": "continue", "context": {**context, "continuation": continuation}}))
        self.assertEqual(result["status"], "completed", result)
        self.assertTrue(parent.is_dir(), "the original direct keep entry was lost")
        self.assertTrue(ancestor.is_dir(), "capacity reclamation broke the A -> B -> C routing chain")
        self.assertFalse(unrelated.exists())

    def test_storage_limit_is_optional_and_rejects_nonpositive_or_nonfinite_values(self):
        d = self.stored_job("keep-without-cap", {"status": "completed"})
        self.assertEqual(self.invoke()["status"], "completed")
        self.assertTrue(d.exists())
        for value in ("0", "-1", "nan", "inf", "-inf"):
            self.assertEqual(self.control("start", "--cwd", str(self.cwd), "--max-storage-mb=" + value)["error_kind"], "bad_arguments")

    def test_prune_keeps_old_unfinished_dirs_and_recent_results(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        with mock.patch.object(codex_runner, "HOME", Path(self.tmp.name) / "home"):
            stale = time.time() - codex_runner.PRUNE_TTL - 86400
            for subdir in ("jobs", "runs"):
                for name in ("running", "queued", "recently-finished", "finished-with-live-process"):
                    d = codex_runner.HOME / subdir / name
                    d.mkdir(parents=True)
                    if name in ("recently-finished", "finished-with-live-process"):
                        (d / "result.json").write_text("{}")
                    else:
                        (d / "worker.pid").write_text(str(os.getpid()))
                        (d / "events.jsonl").write_text("active")
                    if name == "finished-with-live-process":
                        codex_runner.record_pid(d / "codex.pid", os.getpid())
                        os.utime(d / "result.json", (stale, stale))
                    os.utime(d, (stale, stale))
                codex_runner.prune_old(subdir)
                self.assertEqual(sorted(d.name for d in (codex_runner.HOME / subdir).iterdir()),
                                 ["finished-with-live-process", "queued", "recently-finished", "running"])

    def test_pid_publication_keeps_identity_complete_during_interleaved_writes(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        jd = self.stored_job("atomic-pid", None)
        pid = os.getpid()
        codex_runner.record_pid(jd / "worker.pid", pid)
        real_write = Path.write_text
        for name in ("worker.pid", "codex.pid"):
            with self.subTest(name=name):
                target = jd / name
                codex_runner.record_pid(target, pid)
                nested, observed, staged = [False], [], set()
                def interleaved_write(path, text, *a, **kw):
                    if path.parent != jd:
                        return real_write(path, text, *a, **kw)
                    staged.add(path.name)
                    with path.open("w") as f:
                        f.write(text[:1])
                        f.flush()
                        observed.append(codex_runner.recorded_pid(target))
                        self.assertEqual(observed[-1], pid, "a partial identity must never be visible")
                        if not nested[0]:
                            nested[0] = True
                            codex_runner.record_pid(target, pid)
                        f.write(text[1:])
                    return len(text)
                with mock.patch.object(codex_runner.os, "getpid", side_effect=[101, 202]), \
                        mock.patch.object(Path, "write_text", interleaved_write):
                    codex_runner.record_pid(target, pid)
                self.assertEqual(observed, [pid] * 4)
                self.assertEqual(len(staged), 4)
                self.assertEqual(codex_runner.recorded_pid(target), pid)
                self.assertEqual(list(jd.glob("*.tmp")), [])

    def test_worker_registers_its_own_process_identity_before_execution(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        jd = self.stored_job("self-register", None)
        (jd / "worker.pid").unlink()
        (jd / "prompt.txt").write_text("do it")

        def execute(*unused):
            self.assertEqual(codex_runner.recorded_pid(jd / "worker.pid"), os.getpid())
            self.assertEqual((jd / "worker.start").read_text(), codex_runner.process_start(os.getpid()))
            return {"status": "completed"}

        with mock.patch.object(codex_runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])), \
                mock.patch.object(sys, "argv", [str(RUNNER), "_worker", jd.name]), \
                mock.patch.object(codex_runner, "execute", side_effect=execute):
            codex_runner.main()
            with mock.patch.object(codex_runner, "record_pid") as record:
                codex_runner.main()
                record.assert_not_called()
        self.assertEqual(json.loads((jd / "result.json").read_text())["status"], "completed")

    def test_worker_waits_for_the_callers_pid_publication(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        jd = self.stored_job("startup-lock", None)
        (jd / "prompt.txt").write_text("do it")
        codex_runner.record_pid(jd / "worker.pid", os.getpid())
        reached = Path(self.tmp.name) / "worker-lock-attempt"
        script = textwrap.dedent("""
            import sys
            from pathlib import Path
            sys.path.insert(0, str(Path(sys.argv[1]).parent))
            import codex_runner
            reached = Path(sys.argv[3])
            acquire = codex_runner.acquire_file_lock
            def observe_lock(path, *args, **kwargs):
                if path.name == "process.lock":
                    reached.touch()
                return acquire(path, *args, **kwargs)
            codex_runner.acquire_file_lock = observe_lock
            codex_runner.execute = lambda *args: {"status": "completed"}
            sys.argv = [sys.argv[1], "_worker", sys.argv[2]]
            codex_runner.main()
        """)
        worker = None
        try:
            with codex_runner.acquire_file_lock(jd / "process.lock", blocking=True):
                worker = subprocess.Popen([sys.executable, "-B", "-c", script, str(RUNNER), jd.name, str(reached)],
                                          env={**self.env, "FAKE_MODE": "warnings_then_ok"},
                                          stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=os.name != "nt")
                self.wait_for(lambda: reached.exists() or worker.poll() is not None)
                self.assertTrue(reached.exists())
                self.assertEqual(codex_runner.recorded_pid(jd / "worker.pid"), os.getpid())
            stdout, stderr = worker.communicate(timeout=30)
            self.assertEqual(worker.returncode, 0, (stdout, stderr))
            self.assertEqual(int((jd / "worker.pid").read_text()), worker.pid)
            self.assertEqual(json.loads((jd / "result.json").read_text())["status"], "completed")
        finally:
            if worker is not None:
                if worker.poll() is None:
                    self.stop_process(worker.pid)
                worker.communicate(timeout=30)

    def test_dead_worker_marks_only_identity_checked_residual_codex_processes(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        jd = self.stored_job("orphaned", None, sandbox="workspace-write")
        (jd / "worker.pid").write_text("123")
        (jd / "worker.start").write_text("worker-original")
        (jd / "codex.pid").write_text("456")
        (jd / "codex.start").write_text("codex-original")
        (jd / "boot_id").write_text("same-boot")
        for boot, codex_start, residual in (("same-boot", "codex-original", True),
                                            ("same-boot", "reused", False), ("new-boot", "codex-original", False)):
            with self.subTest(boot=boot, codex_start=codex_start), \
                    mock.patch.object(codex_runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])), \
                    mock.patch.object(codex_runner, "boot_id", return_value=boot), \
                    mock.patch.object(codex_runner, "process_start", side_effect=lambda pid: codex_start if pid == 456 else None), \
                    mock.patch.object(codex_runner, "kill_tree") as kill:
                value = codex_runner.job_status(jd.name)
                self.assertEqual(value["error_kind"], "worker_died")
                self.assertEqual(value["retryable"], not residual)
                self.assertEqual(value.get("residual_codex_pid"), 456 if residual else None)
                if residual:
                    self.assertIn("Do not retry", value["error"])
                kill.assert_not_called()

    def test_prune_removes_only_stale_unfinished_dirs_with_no_live_process(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        with mock.patch.object(codex_runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])):
            stale = time.time() - codex_runner.PRUNE_TTL - 86400
            for subdir in ("jobs", "runs"):
                for name in ("abandoned", "running", "queued", "orphan", "recent-log"):
                    d = codex_runner.HOME / subdir / name
                    d.mkdir(parents=True)
                    (d / "events.jsonl").write_text("activity")
                    if name in ("running", "queued", "orphan"):
                        codex_runner.record_pid(d / ("codex.pid" if name == "orphan" else "worker.pid"), os.getpid())
                    for path in [d, *d.iterdir()]:
                        os.utime(path, (stale, stale))
                    if name == "recent-log":
                        (d / "stderr.log").write_text("recent")
                codex_runner.prune_old(subdir)
                self.assertEqual(sorted(d.name for d in (codex_runner.HOME / subdir).iterdir()),
                                 ["orphan", "queued", "recent-log", "running"])

    def test_unpaired_surrogates_neither_break_start_nor_lose_the_result(self):
        schema = RUNNER.parents[1] / "report.v2.schema.json"
        report = self.sample_report(blockers=[], criteria=[{"criterion": "Criterion one", "status": "met",
                                                            "evidence": "half \ud83d emoji"}])
        report_file = Path(self.tmp.name) / "report.txt"
        report_file.write_text(json.dumps(report), encoding="utf-8")  # ASCII: the surrogate stays a \ud83d escape
        envelope = json.dumps({"prompt": "do \ud83d it", "context": self.sample_context()})
        job = self.invoke("--context-json", "--schema", str(schema), command="start", mode="fixture_report",
                          prompt=envelope, env={"FAKE_REPORT": str(report_file)})
        done = self.control("status", job["job_id"], "--wait", "30")
        self.assertEqual(done["status"], "completed", done)
        self.assertEqual(done["structured"], report)
        self.assertEqual(task_prompt(self.calls()[-1]["prompt"]), "do \ufffd it")

    def test_worker_saves_a_result_when_finalization_fails(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        jd = self.stored_job("finalize", None, sandbox="workspace-write")
        (jd / "prompt.txt").write_text("do it")
        with mock.patch.object(codex_runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])), \
                mock.patch.object(sys, "argv", [str(RUNNER), "_worker", "finalize"]), \
                mock.patch.object(codex_runner, "execute", return_value={"status": "completed", "thread_id": "thread-9"}), \
                mock.patch.object(codex_runner, "review_summary", side_effect=RuntimeError("boom")):
            codex_runner.main()
        saved = json.loads((jd / "result.json").read_text("utf-8"))
        self.assertEqual((saved["status"], saved["error_kind"], saved["retryable"]), ("failed", "runner_error", False))
        self.assertEqual(saved["thread_id"], "thread-9")
        self.assertIn("'completed'", saved["error"])
        self.assertIn("boom", saved["error"])

    def test_unreadable_overlapping_record_keeps_the_writer_waiting(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        child = self.cwd / "child"
        child.mkdir()
        self.stored_job("owner", None, sandbox="workspace-write")
        waiter = self.stored_job("waiter", None, cwd=str(child), sandbox="workspace-write")
        roots = codex_runner.write_lock_roots(str(child), "workspace-write", None)
        # A record vanishing mid-read may belong to a live writer; a corrupt one never becomes readable.
        for error, waits in ((FileNotFoundError("codex.pid"), True), (ValueError("corrupt pid"), False)):
            with self.subTest(error=error), \
                    mock.patch.object(codex_runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])), \
                    mock.patch.object(codex_runner, "recorded_pid", side_effect=error):
                self.assertEqual(codex_runner.earlier_writer_waiting(waiter, roots), waits)

    def test_storage_limit_keeps_the_jobs_the_new_task_refers_to(self):
        for name in ("target", "parent", "other"):
            d = self.stored_job(name, {"status": "completed"})
            updated = time.time() - 300
            os.utime(d / "result.json", (updated, updated))
            (d / "events.jsonl").write_bytes(b"x" * 8192)
        context = {**self.sample_context(), "verification_of": "target",
                   "continuation": {"parent_job_id": "parent", "answers": [], "resolution": "go on"}}
        result = self.invoke("--context-json", "--max-storage-mb", "0.001",
                             prompt=json.dumps({"prompt": "do it", "context": context}))
        self.assertEqual(result["status"], "completed", result)
        jobs = Path(self.env["CODEX_RUNNER_HOME"]) / "jobs"
        self.assertEqual(sorted(d.name for d in jobs.iterdir()), ["parent", "target"])

    def test_status_and_list_report_a_repaired_final_message(self):
        self.stored_job("repaired", {"status": "completed", "structured": self.sample_report(),
                                     "final_message_repaired": ["invalid_escape"]})
        self.stored_job("plain", {"status": "completed", "structured": self.sample_report()})
        self.assertEqual(self.control("status", "repaired")["final_message_repaired"], ["invalid_escape"])
        jobs = {j["job_id"]: j for j in self.control("list")["jobs"]}
        self.assertEqual(jobs["repaired"]["final_message_repaired"], ["invalid_escape"])
        self.assertNotIn("final_message_repaired", jobs["plain"])

    def test_previous_dispatch_cannot_prune_a_source_after_the_next_dispatch_reads_it(self):
        for kind in ("verification", "continuation"):
            with self.subTest(kind=kind), tempfile.TemporaryDirectory(dir=self.tmp.name) as scratch, \
                    mock.patch.object(self.tmp, "name", scratch):
                self.check_previous_dispatch_keeps_source(kind)

    def check_previous_dispatch_keeps_source(self, kind):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        target = self.stored_job("verification-source", {"status": "completed"})
        old = time.time() - 600
        os.utime(target / "result.json", (old, old))
        argv = [str(RUNNER), "start", "--cwd", str(self.cwd), "--max-storage-mb", "0.03"]
        ready, resume = Event(), Event()
        storage_size = codex_runner.storage_size

        def pause_inventory(directory):
            if current_thread() is not dispatch_thread and directory == target.parent:
                ready.set()
                self.assertTrue(resume.wait(10), "previous worker's inventory was never released")
            return storage_size(directory)

        def run_worker():
            try:
                codex_runner.main()
            finally:
                ready.set()  # Synchronous pruning leaves no worker inventory to pause.

        def read_source_then_release(*, strict):
            self.assertEqual(json.loads((target / "result.json").read_text("utf-8"))["status"], "completed")
            resume.set()
            worker.result(timeout=10)
            relation = {"verification_of": target.name} if kind == "verification" else {
                "continuation": {"parent_job_id": target.name, "answers": [], "resolution": "continue"},
            }
            return json.dumps({"prompt": kind, "context": {**self.sample_context(), "write": False, **relation}})

        dispatch_thread = current_thread()
        with mock.patch.object(codex_runner, "HOME", target.parent.parent), \
                mock.patch.object(codex_runner, "execute", return_value={"status": "completed"}), \
                mock.patch.object(codex_runner.subprocess, "Popen", return_value=SimpleNamespace(pid=os.getpid())), \
                mock.patch.object(codex_runner, "emit") as emit:
            with mock.patch.object(sys, "argv", argv), mock.patch.object(codex_runner, "read_prompt", return_value="first"):
                codex_runner.main()
            previous = emit.call_args.args[0]
            self.assertEqual(previous["status"], "running")
            emit.reset_mock()
            unrelated = self.stored_job("unrelated", {"status": "completed"})
            newer = old + 300
            os.utime(unrelated / "result.json", (newer, newer))
            (unrelated / "events.jsonl").write_bytes(b"x" * 65536)

            with mock.patch.object(codex_runner, "storage_size", side_effect=pause_inventory), \
                    ThreadPoolExecutor(max_workers=1) as pool:
                try:
                    with mock.patch.object(sys, "argv", [str(RUNNER), "_worker", previous["job_id"]]):
                        worker = pool.submit(run_worker)
                        self.assertTrue(ready.wait(10), "previous worker did not reach inventory or finish")
                    with mock.patch.object(sys, "argv", [*argv, "--context-json"]), \
                            mock.patch.object(codex_runner, "read_prompt", side_effect=read_source_then_release):
                        codex_runner.main()
                finally:
                    resume.set()

        emit.assert_called_once()
        self.assertEqual(emit.call_args.args[0]["status"], "running")
        self.assertFalse(unrelated.exists(), "the capacity sweep should reclaim unrelated history")
        self.assertTrue((target / "result.json").is_file(), "the previous dispatch deleted the next task's source")

    def test_unrelated_verification_and_continuation_start_during_cleanup_lock_timeout(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        source = self.stored_job("unrelated-source", {"status": "completed"})
        argv = [str(RUNNER), "start", "--cwd", str(self.cwd), "--context-json"]
        acquire_file_lock = codex_runner.acquire_file_lock
        busy = OSError(errno.EACCES, "OS timed out waiting for cleanup's history-registration lock")

        def lock_during_cleanup(path, blocking=False):
            if path.name == "history-registration.lock":
                raise busy
            return acquire_file_lock(path, blocking=blocking)

        for relation in (
            {"verification_of": source.name},
            {"continuation": {"parent_job_id": source.name, "answers": [], "resolution": "continue"}},
        ):
            context = {**self.sample_context(), "write": False, **relation}
            envelope = json.dumps({"prompt": "start independently", "context": context})
            with self.subTest(relation=relation), \
                    mock.patch.object(codex_runner, "HOME", source.parent.parent), \
                    mock.patch.object(sys, "argv", argv), \
                    mock.patch.object(codex_runner, "read_prompt", return_value=envelope), \
                    mock.patch.object(codex_runner, "acquire_file_lock", side_effect=lock_during_cleanup), \
                    mock.patch.object(codex_runner.subprocess, "Popen", return_value=SimpleNamespace(pid=os.getpid())), \
                    mock.patch.object(codex_runner, "emit") as emit:
                try:
                    codex_runner.main()
                except OSError as error:
                    if error is not busy:
                        raise
                receipt = emit.call_args.args[0] if emit.called else {}
                self.assertEqual(receipt.get("status"), "running", f"no start receipt while cleanup was busy: {receipt}")
                self.assertTrue((source.parent / receipt["job_id"] / "args.json").is_file())

    def test_last_dispatch_reclaims_history_that_grew_after_the_previous_dispatch(self):
        import codex_runner

        home = Path(self.env["CODEX_RUNNER_HOME"])
        argv = [str(RUNNER), "start", "--cwd", str(self.cwd), "--max-storage-mb", "0.03"]

        def dispatch_and_finish():
            with mock.patch.object(sys, "argv", argv):
                codex_runner.main()
            receipt = emit.call_args.args[0]
            self.assertEqual(receipt["status"], "running")
            with mock.patch.object(sys, "argv", [str(RUNNER), "_worker", receipt["job_id"]]):
                codex_runner.main()

        with mock.patch.object(codex_runner, "HOME", home), \
                mock.patch.object(codex_runner, "read_prompt", return_value="dispatch"), \
                mock.patch.object(codex_runner, "execute", return_value={"status": "completed"}), \
                mock.patch.object(codex_runner.subprocess, "Popen", return_value=SimpleNamespace(pid=os.getpid())), \
                mock.patch.object(codex_runner, "emit") as emit:
            dispatch_and_finish()
            old = self.stored_job("old", {"status": "completed"})
            saved = time.time() - 300
            os.utime(old / "result.json", (saved, saved))
            (old / "events.jsonl").write_bytes(b"x" * 65536)
            dispatch_and_finish()

        self.assertFalse(old.exists(), "the last dispatch left eligible history over the cap")

    @unittest.skipUnless(os.name == "nt" or sys.platform.startswith("linux"), "needs a Windows Job or Linux /proc")
    def test_timeout_kills_descendants_that_left_the_process_group(self):
        bystander = subprocess.Popen([sys.executable, "-B", "-c", "import time; time.sleep(300)"], start_new_session=True)
        try:
            r = self.invoke("--idle-timeout", "3", "--retries", "0", mode="hang_with_detached_child")
            self.assertEqual(r["error_kind"], "idle_timeout")
            child = int((self.state / "child.pid").read_text())
            self.wait_for(lambda: not alive(child))
            self.assertIsNone(bystander.poll(), "killed a process that is not a Codex descendant")
        finally:
            bystander.kill()
            bystander.wait()

    def test_doctor_reports_every_check_without_writing_or_exposing_credentials(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        home = Path(self.env["CODEX_RUNNER_HOME"])
        auth = Path(self.env["CODEX_HOME"]) / "auth.json"
        auth.write_text("SECRET-TOKEN")
        names = ["python", "codex", "codex_version", "codex_home", "codex_auth", "runner_home", "router"]
        if os.name != "nt":
            names.append("bash")
        tool = SimpleNamespace(returncode=0, stdout="tool 1.2.3\nsecond line\n", stderr="")
        version_probe = codex_runner if os.name == "nt" else codex_runner.subprocess
        version_method = "run_windows_diagnostic" if os.name == "nt" else "run"
        with mock.patch.object(codex_runner, "HOME", home), \
                mock.patch.object(version_probe, version_method, return_value=tool):
            report = codex_runner.doctor()
        self.assertEqual([c["name"] for c in report["checks"]], names)
        self.assertEqual((report["status"], report["ok"]), ("completed", True), report)
        if os.name != "nt":
            self.assertEqual(report["checks"][-1], {"name": "bash", "ok": True, "detail": "tool 1.2.3"})
        self.assertNotIn("SECRET-TOKEN", json.dumps(report))
        auth.unlink()
        with mock.patch.object(codex_runner, "HOME", home), \
                mock.patch.dict(os.environ, {"CODEX_RUNNER_ROUTER_URL": "http://user:hunter2@127.0.0.1:1"}), \
                mock.patch.object(version_probe, version_method, side_effect=OSError("no such tool")):
            report = codex_runner.doctor()
        failed = {"codex_version", "codex_auth", "router"}
        if os.name != "nt":
            failed.add("bash")
        self.assertEqual({c["name"] for c in report["checks"] if not c["ok"]}, failed)
        self.assertEqual((report["status"], report["ok"]), ("completed", False))
        self.assertNotIn("hunter2", json.dumps(report))
        # The real command prints one JSON object and leaves the runner home absent.
        self.assertEqual([c["name"] for c in self.control("doctor")["checks"]], names)
        self.assertFalse(home.exists())
        with mock.patch.object(codex_runner, "HOME", home), \
                mock.patch.object(codex_runner, "tomllib", None), mock.patch.object(codex_runner, "emit") as emit, \
                mock.patch.object(sys, "argv", [str(RUNNER), "list"]), self.assertRaises(SystemExit):
            codex_runner.main()
        self.assertIn("3.11", emit.call_args.args[0]["error"])

    @unittest.skipUnless(os.name == "nt", "native Windows sandbox preflight")
    def test_native_doctor_runs_one_sandbox_probe_and_preserves_the_child_error(self):
        import codex_runner

        home = Path(self.env["CODEX_RUNNER_HOME"])
        private = Path(self.env["CODEX_HOME"])
        home.mkdir()
        portable = Path(self.tmp.name) / "PowerShell"
        inherited = os.environ["PATH"]
        info = SimpleNamespace(returncode=0, stdout="codex-cli 0.170.0\n", stderr="")
        for code, output, error in [(0, "7.7.0\n", ""), (1, "", "windows sandbox failed: 拒绝访问。")]:
            with self.subTest(code=code), mock.patch.object(codex_runner, "HOME", home), \
                    mock.patch.dict(os.environ, CODEX_HOME=str(private), CODEX_RUNNER_PWSH_DIR=str(portable)), \
                    mock.patch.object(codex_runner, "run_windows_diagnostic", side_effect=[
                        info, SimpleNamespace(returncode=code, stdout=output, stderr=error)
                    ]) as child:
                report = codex_runner.doctor(sandbox=True)
                self.assertEqual(os.environ["PATH"], inherited)
            version, sandbox = child.call_args_list
            self.assertEqual(version.args[0][-1], "--version")
            self.assertEqual(version.kwargs["timeout"], 10)
            self.assertEqual(sandbox.kwargs["timeout"], codex_runner.SANDBOX_PROBE_TIMEOUT)
            argv, cwd, env = sandbox.args
            self.assertEqual(argv[-11:], ["sandbox", "--permission-profile", ":workspace", "--include-managed-config",
                                         "-C", cwd, "--", str(portable / "pwsh.exe"), "-NoProfile",
                                         "-Command", "$PSVersionTable.PSVersion.ToString()"])
            self.assertEqual(env["PATH"].split(os.pathsep, 1), [str(portable), inherited])
            self.assertEqual(report["ok"], code == 0)
            probe = report["checks"][-1]
            self.assertEqual(probe["name"], "sandbox")
            if code:
                self.assertEqual(probe["error_kind"], "sandbox_setup_failed")
                self.assertEqual(probe["detail"], f"sandbox_setup_failed: {error}")
            else:
                self.assertEqual(probe["detail"], "7.7.0")
            self.assertFalse(Path(cwd).exists())

    @unittest.skipUnless(os.name == "nt", "requires Windows runner")
    def test_native_runner_rejects_use_user_config_before_state_writes(self):
        for command in ("run", "start"):
            with self.subTest(command=command):
                result = self.invoke("--use-user-config", command=command)
                self.assertEqual(result.get("error_kind"), "invalid_config")
                self.assertIn("--use-user-config", result["error"])
                self.assertFalse(Path(self.env["CODEX_RUNNER_HOME"]).exists())
                self.assertEqual(self.calls(), [])

    @unittest.skipUnless(os.name == "nt", "requires Windows worker")
    def test_native_worker_rejects_persisted_user_config_before_touching_state(self):
        jd = self.stored_job("unsafe-worker", None, use_user_config=True)
        (jd / "prompt.txt").write_text("must not run")
        before = {item.name: (item.read_bytes(), item.stat().st_mtime_ns) for item in jd.iterdir()}
        result = self.control("_worker", jd.name)
        self.assertEqual((result["status"], result["error_kind"]), ("failed", "invalid_config"))
        self.assertIn("--use-user-config", result["error"])
        self.assertEqual({item.name: (item.read_bytes(), item.stat().st_mtime_ns) for item in jd.iterdir()}, before)
        self.assertEqual(self.calls(), [])

    def test_simultaneous_total_and_reconnect_deadlines_preserve_platform_priority(self):
        import codex_runner

        args = SimpleNamespace(timeout=10, reconnect_timeout=5, idle_timeout=20)
        for is_win, expected, retryable in ((False, "reconnect_timeout", True), (True, "timeout", False)):
            with self.subTest(is_win=is_win), mock.patch.object(codex_runner, "IS_WIN", is_win):
                timeout = codex_runner.attempt_timeout(args, 12, 1, 6, 1, False)
                self.assertEqual(timeout, expected)
                self.assertEqual(codex_runner.classify({"end_reason": timeout}, self.cwd), (expected, retryable))
                self.assertEqual(codex_runner.attempt_timeout(args, 11, 1, 6, 1, False),
                                 "timeout" if is_win else None)
                self.assertEqual(codex_runner.attempt_timeout(args, 7, 1, 2, 1, False),
                                 "reconnect_timeout" if is_win else None)
                self.assertEqual(codex_runner.attempt_timeout(args, 21, 20, None, 1, False),
                                 "idle_timeout" if is_win else None)

    def test_monitor_enforces_platform_deadline_order_at_the_boundary(self):
        import codex_runner

        args = SimpleNamespace(cwd=str(self.cwd), sandbox="read-only", timeout=10, reconnect_timeout=5,
                               idle_timeout=20, exit_grace=1)
        events = codex_runner.queue.Queue()
        events.put((b'{"type":"error","message":"reconnecting"}\n', None, time.time_ns()))
        clock = mock.Mock(side_effect=[100, 100, 100, 105, 110, 111])
        proc = mock.Mock(pid=123)
        with mock.patch.object(codex_runner, "build_command", return_value=(["fake"], self.env)), \
                mock.patch.object(codex_runner, "time", SimpleNamespace(monotonic=clock)), \
                mock.patch.object(codex_runner, "record_pid"), \
                mock.patch.object(codex_runner.subprocess, "Popen", return_value=proc), \
                mock.patch.object(codex_runner.threading, "Thread"), \
                mock.patch.object(codex_runner.queue, "Queue", return_value=events), \
                mock.patch.object(codex_runner, "stop_attempt") as stop, \
                mock.patch.object(codex_runner, "stop_windows_job"):
            result = codex_runner.run_attempt(args, "test", Path(self.tmp.name), None)
        expected = ("timeout", False) if os.name == "nt" else ("reconnect_timeout", True)
        self.assertEqual(codex_runner.classify(result, self.cwd), expected)
        self.assertEqual(clock.call_count, 5 if os.name == "nt" else 6)
        stop.assert_called_once()

    @unittest.skipUnless(os.name == "nt", "requires Windows diagnostic Job")
    def test_native_doctor_cleans_inherited_output_on_exit_timeout_and_abort(self):
        root = Path(self.tmp.name)
        fake = root / "doctor-child.py"
        fake.write_text(
            "import subprocess, sys, time\nfrom pathlib import Path\n"
            "if '--version' in sys.argv: print('codex-cli test'); sys.exit()\n"
            "child = subprocess.Popen([sys.executable, '-B', '-c', 'import time; time.sleep(120)'])\n"
            "Path(sys.argv[1]).write_text(str(child.pid))\n"
            "print('7.7.0', flush=True)\n"
            "if sys.argv[2] != 'exit': time.sleep(120)\n"
        )
        home = Path(self.env["CODEX_RUNNER_HOME"])
        home.mkdir()
        for action in ("exit", "timeout", "abort"):
            with self.subTest(action=action):
                marker = root / (action + ".pid")
                env = {**self.env, "CODEX_RUNNER_CMD": json.dumps([sys.executable, "-B", str(fake), str(marker), action])}
                argv = [sys.executable, "-B", str(RUNNER), "doctor", "--sandbox"]
                if action == "timeout":
                    argv = [sys.executable, "-B", "-c",
                            "import sys; sys.path.insert(0, sys.argv.pop(1)); import codex_runner as r; "
                            "r.SANDBOX_PROBE_TIMEOUT = 2; r.main()", str(RUNNER.parent), "doctor", "--sandbox"]
                with subprocess.Popen(argv, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as doctor:
                    child = None
                    try:
                        self.wait_for(lambda: marker.exists() and marker.read_text().isdigit(), timeout=5)
                        child = int(marker.read_text())
                        if action == "abort":
                            self.assertTrue(alive(child))
                            doctor.kill()
                        output, _ = doctor.communicate(timeout=6)
                        self.wait_for(lambda: not alive(child), timeout=5)
                        if action != "abort":
                            check = json.loads(output)["checks"][-1]
                            self.assertEqual(check["ok"], action == "exit", check)
                            if action == "timeout":
                                self.assertEqual(check["error_kind"], "sandbox_setup_failed")
                                self.assertIn("timed out", check["detail"])
                    finally:
                        if doctor.poll() is None:
                            doctor.kill()
                        if child is not None:
                            self.stop_process(child)

    @unittest.skipUnless(os.name == "nt", "requires Windows diagnostic Job")
    def test_native_doctor_version_reaps_child_with_inherited_output(self):
        root = Path(self.tmp.name)
        fake = root / "doctor-version.py"
        marker = root / "version-child.pid"
        fake.write_text(
            "import subprocess, sys, time\nfrom pathlib import Path\n"
            "assert sys.argv[-1] == '--version'\n"
            "child = subprocess.Popen([sys.executable, '-B', '-c', 'import time; time.sleep(120)'])\n"
            "Path(sys.argv[1]).write_text(str(child.pid))\n"
            "print('codex-cli test', flush=True)\n"
        )
        env = {**self.env, "CODEX_RUNNER_CMD": json.dumps([sys.executable, "-B", str(fake), str(marker)])}
        with subprocess.Popen([sys.executable, "-B", str(RUNNER), "doctor"], env=env,
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE) as doctor:
            child = None
            try:
                self.wait_for(lambda: marker.exists() and marker.read_text().isdigit(), timeout=5)
                child = int(marker.read_text())
                output, _ = doctor.communicate(timeout=5)
                version = next(check for check in json.loads(output)["checks"] if check["name"] == "codex_version")
                self.assertEqual(version, {"name": "codex_version", "ok": True, "detail": "codex-cli test"})
                self.wait_for(lambda: not alive(child), timeout=5)
            finally:
                if doctor.poll() is None:
                    doctor.kill()
                if child is not None:
                    self.stop_process(child)

    @unittest.skipUnless(os.name == "nt", "native Windows runner boundaries")
    def test_native_exec_uses_separate_private_home_without_login_shell(self):
        source = self.cwd / "instructions.md"
        source.write_text("isolated instructions", "utf-8")
        result = self.invoke(env={"CODEX_RUNNER_AGENTS_MD": str(source)})
        self.assertEqual(result["status"], "completed")
        private = Path(self.env["CODEX_HOME"])
        self.assertEqual((private / "AGENTS.md").read_text("utf-8"), "isolated instructions")
        self.assertIn("allow_login_shell=false", self.calls()[0]["argv"])
        profile = self.cwd / "user-profile"
        online = profile / ".codex"
        online.mkdir(parents=True)
        refused = self.invoke(env={"USERPROFILE": str(profile), "CODEX_HOME": str(online).upper()})
        self.assertEqual(refused["error_kind"], "invalid_config")
        self.assertEqual(len(self.calls()), 1)
        self.assertEqual(list(online.iterdir()), [])

    def test_evidence_stays_outside_git_top_when_cwd_is_a_subdirectory(self):
        root, project, git = self.git_repo("evidence-top")
        result = self.invoke("--cwd", str(project), "--sandbox", "workspace-write", "--no-diff",
                             mode="execution_evidence_write", env={"CODEX_RUNNER_HOME": str(root / ".runner")})
        evidence = Path(result["evidence_dir"])
        try:
            self.assertEqual(result["status"], "completed", result)
            self.assertFalse(evidence.is_relative_to(root))
            git("add", "-A")
            self.assertNotIn("observation.txt", git("ls-files"))
        finally:
            if not evidence.is_relative_to(root):
                shutil.rmtree(evidence)

    @unittest.skipIf(os.name == "nt", "native Windows rejects --use-user-config")
    def test_evidence_appends_without_overriding_implicit_user_writable_roots(self):
        home = Path(self.tmp.name) / "user-config"
        home.mkdir()
        config = home / "config.toml"
        config.write_text('sandbox_workspace_write.writable_roots = ["/tmp/existing-root"]\n', "utf-8")
        for resume in ([], ["--resume", "writer-9"]):
            result = self.invoke("--sandbox", "workspace-write", "--use-user-config", *resume,
                                 env={"CODEX_HOME": str(home)})
            self.assertEqual(result["status"], "completed", result)
            argv = self.calls()[-1]["argv"]
            self.assertFalse(any(x.startswith("sandbox_workspace_write.writable_roots=") for x in argv))
            self.assertIn("--add-dir", argv)
            self.assertEqual(argv[argv.index("--add-dir") + 1], result["evidence_dir"])
            if resume:
                self.assertLess(argv.index("--add-dir"), argv.index("resume"))
            self.assertEqual(config.read_text("utf-8"), 'sandbox_workspace_write.writable_roots = ["/tmp/existing-root"]\n')

    def test_read_only_evidence_cwd_keeps_relative_schema_resolvable(self):
        schema = self.cwd / "result.schema.json"
        shutil.copyfile(RUNNER.parents[1] / "report.v2.schema.json", schema)
        report = self.cwd / "report.json"
        report.write_text(json.dumps(self.sample_report()), "utf-8")
        result = self.invoke("--schema", schema.name, mode="relative_schema", env={"FAKE_REPORT": str(report)})
        self.assertEqual(result["status"], "completed", result)
        argv = self.calls()[-1]["argv"]
        self.assertEqual(Path(argv[argv.index("--output-schema") + 1]).resolve(), schema.resolve())

    @unittest.skipUnless(sys.platform.startswith("linux"), "uses the Linux fake agy")
    def test_non_host_gemini_reports_evidence_unavailable(self):
        argv, env, call = self.fake_gemini()
        result = self.invoke(*argv, env=env, prompt="Evidence: {{CONDUCTOR_EVIDENCE_DIR}}")
        self.assertEqual(result["status"], "completed", result)
        self.assertIs(result["evidence_available"], False)
        self.assertNotIn("evidence_dir", result)
        prompt = json.loads(call.read_text("utf-8"))["prompt"]
        self.assertIn("没有证据目录", prompt)
        self.assertNotIn("{{CONDUCTOR_EVIDENCE_DIR}}", prompt)

    def test_non_git_evidence_does_not_require_a_git_executable(self):
        result = self.invoke("--no-diff", mode="execution_evidence_write", env={"PATH": ""})
        self.assertEqual(result["status"], "completed", result)
        evidence = Path(result["evidence_dir"])
        self.assertFalse(evidence.is_relative_to(self.cwd))
        self.assertEqual((evidence / "observation.txt").read_text("utf-8"), "observation\n")

    def test_evidence_requires_a_proven_repository_boundary(self):
        import codex_runner
        parser = codex_runner.Parser()
        codex_runner.add_task_arguments(parser)
        root, project, _ = self.git_repo("evidence-boundary-failure")
        errors = [ValueError("fatal: not a git repository: broken gitdir"),
                  ValueError("permission denied"), subprocess.TimeoutExpired("git", 10)]
        for error in errors:
            with self.subTest(error=str(error)), mock.patch.object(codex_runner, "git", side_effect=error), \
                    mock.patch.object(codex_runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])), \
                    mock.patch.object(codex_runner, "build_command", side_effect=AssertionError("must fail before execution")):
                args = parser.parse_args(["--cwd", str(project)])
                result = codex_runner.execute(args, "observe", root / ".runner" / "job")
                self.assertEqual(result["error_kind"], "evidence_directory_unknown")
        self.assertFalse((root / ".runner" / "job" / "evidence").exists())
        self.assertEqual(self.calls(), [])

    def git_repo(self, name, commit=True):
        """A repository whose sub/ is the task directory; the fake's repo_edit changes three files there."""
        root = Path(self.tmp.name).resolve() / name
        sub = root / "sub"
        sub.mkdir(parents=True)
        (sub / "a.txt").write_bytes(b"original\n")
        (sub / "gone.txt").write_bytes(b"to delete\n")
        (root / ".gitignore").write_bytes(b"*.log\n")
        git = lambda *argv: subprocess.run(
            ["git", "-C", str(root), "-c", "user.name=test", "-c", "user.email=test@example.invalid",
             "-c", "commit.gpgsign=false", *argv], check=True, capture_output=True, encoding="utf-8").stdout
        git("init", "-q")
        git("config", "core.autocrlf", "false")
        if commit:
            git("add", "-A")
            git("commit", "-q", "-m", "base")
        return root, sub, git

    def planner_fixture(self, name="parent", refused=False, *, sign=True):
        repo, _, git = self.git_repo(name)
        slot = Path(self.tmp.name) / f"{name}-slot"
        old = Path(self.tmp.name) / f"{name}-old"
        base = git("rev-parse", "HEAD").strip()
        git("branch", "intent/test", base)
        git("worktree", "add", "-q", "-b", "job/test/12345678", str(slot), base)
        names = ["sub/a.txt", "sub/b.txt"]
        shared = dict(worktree_repo=str(repo), worktree_base=base, worktree_conv_branch="conv/test",
                      worktree_intent_branch="intent/test", intent_id="test", worktree_lock_base=str(repo))
        context = {**self.sample_context(), "routing": {**shared, "worktree_path": str(old),
                   "worktree_branch": "job/test/00000000", "worktree_job_id": "j-00000000",
                   "planner_authorized": True, "required_writes": [str(old / n) for n in names]}}
        report = self.sample_report(criteria=[{"criterion": "Criterion one", "status": "blocked", "evidence": "gap"}],
                                    blockers=[self.blocker("model_refused" if refused else "implementation")])
        result = dict(files_changed=[], files_changed_total=0, diff_status="empty", structured=report, status="completed")
        if refused:
            result.update(status="failed", error_kind="model_refused", refusal_scope="full",
                          refusal={"reason": "blocker", "excerpt": "无法完成文案"})
        parent = self.stored_job(name, result, engine="gemini", cwd=str(old), context=context, scope=[str(old / "sub")])
        routing = {**shared, "worktree_path": str(slot), "worktree_job_id": "j-12345678",
                   "worktree_branch": "job/test/12345678", "required_writes": [str(slot / n) for n in names],
                   "planner_parent_job_id": name, "planner_policy_version": "fixture-1",
                   "planner_actor": "deepseek-test", "planner_base": base,
                   "planner_reason": "model_refused" if refused else "no_product"}
        request = dict(owner="owner-a", parent_job_id=name, actor="deepseek-test", base=base, cwd=str(slot),
                       reason=routing["planner_reason"], routing=routing,
                       changes=[{"path": n, "text": f"{n}\n"} for n in names], criteria=self.sample_review()["criteria"])
        if sign:
            request = self.signed_request("start-planner-patch", request)
        return request, slot, parent, git

    def test_planner_282_rechecks_flagged_parent_and_reserves_continuations(self):
        import codex_runner as runner

        request, _, parent, _ = self.planner_fixture(sign=False)
        record = parent / "args.json"
        args = json.loads(record.read_text("utf-8"))
        context = args["context"]
        context["dispatcher"] = {"version": "0.9.282", "revision": None, "pid": 1}
        del context["routing"]["planner_authorized"]
        with mock.patch.object(runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])):
            record.write_text(json.dumps(args), "utf-8")
            with self.assertRaisesRegex(ValueError, "eligible"):
                runner.planner_parent(parent.name, request["owner"], request["reason"])
            context["routing"]["planner_authorized"] = False
            record.write_text(json.dumps(args), "utf-8")
            runner.planner_parent(parent.name, request["owner"], request["reason"])
            self.assertTrue(runner.claim_continuation({**self.sample_context(), "continuation": {"parent_job_id": parent.name}}))
            self.assertTrue((parent / "planner-alternative").exists())

    def start_planner(self, request):
        process = subprocess.run([sys.executable, "-B", str(RUNNER), "start-planner-patch"],
                                 input=json.dumps(request).encode(), capture_output=True, timeout=30, env=self.env)
        receipt = self.command_json(process)
        if receipt.get("job_id") and not receipt.get("deduplicated"):
            self.started_jobs.add(Path(self.env["CODEX_RUNNER_HOME"]) / "jobs" / receipt["job_id"])
        return receipt

    def direct_refusal_fixture(self, *, write=False, outcome="direct_delivered"):
        import codex_runner as runner

        issued = int(time.time() * 1000) - 20000
        source = {**self.sample_context(), "write": write}
        result = dict(status="failed", error_kind="model_refused", refusal_scope="partial" if write else "full",
                      refusal={"reason": "reply", "excerpt": "无法完成文案"}, finished_at=issued / 1000 - 1)
        job_dir = self.stored_job("refused", result, engine="gemini", context=source)
        job = self.control("status", "refused")
        self.assertTrue(job["direct_refusal_eligible"])
        snapshot = runner.refusal_snapshot(job)
        (job_dir / "refusal-permit.json").write_text(json.dumps({
            "job_id": "refused", "owner": source["owner"], "session": source["owner"],
            "issued_ms": issued, "snapshot": snapshot,
        }), "utf-8")
        resolution = dict(job_id="refused", snapshot=snapshot, outcome=outcome, issued_ms=issued)
        review = self.sample_review(status="accepted_deviations", planner_resolution=resolution, notes="核对文案")

        def add_check(name, at=1, mark="met", **overrides):
            context = {**source, "write": False, "verification_of": "refused", "routing": {"refusal_permit_at": issued}}
            context.update(overrides)
            report = self.sample_report(criteria=[dict(criterion="Criterion one", status=mark, evidence="checked")])
            self.stored_job(name, dict(status="completed", structured=report, started_at=issued / 1000 + at,
                                       finished_at=issued / 1000 + at + 0.5), context=context,
                            engine="codex", model="codex/gpt-6.3-astra")
            resolution["verification_ids"] = [name]

        def submit():
            return self.submit_review("refused", self.signed_request("review", review), source["owner"])

        return review, add_check, submit

    def test_direct_refusal_requires_an_owned_post_permit_check_of_every_original_criterion(self):
        review, add_check, submit = self.direct_refusal_fixture()
        review["criteria"][0]["evidence"] = "checked"
        for name, fields in (("wrong-parent", {"verification_of": "another"}), ("wrong-owner", {"owner": "elsewhere"}),
                             ("early", {"at": 0}), ("writer", {"write": True}), ("bad", {"mark": "not_met"}),
                             ("unrelated", {"acceptance": ["other"]}), ("unbound", {"routing": {}})):
            with self.subTest(name=name):
                add_check(name, **fields)
                self.assertEqual(submit().get("error_kind"), "bad_arguments")
        add_check("stale")
        add_check("check", at=4)
        self.assertEqual(self.submit_review("refused", review, "owner-a").get("error_kind"), "bad_arguments")
        review["planner_resolution"]["verification_ids"] = ["stale"]
        self.assertEqual(submit().get("error_kind"), "bad_arguments")
        review["planner_resolution"]["verification_ids"] = ["check"]
        review["criteria"][0]["evidence"] = "invented"
        self.assertEqual(submit().get("error_kind"), "bad_arguments")
        review["criteria"][0]["evidence"] = "checked"
        result = submit()
        self.assertEqual(result.get("verification_status"), "accepted_deviations", result)
        self.assertEqual(result["verification"]["planner_resolution"], review["planner_resolution"])
        self.assertEqual(submit().get("error_kind"), "bad_arguments")

    def test_direct_refusal_requires_distinct_failed_rounds_before_exhaustion(self):
        review, add_check, submit = self.direct_refusal_fixture(write=True, outcome="direct_exhausted")
        review["criteria"] = [dict(index=1, status="not_met", evidence="checked", accepted="仍未交付")]
        resolution = review["planner_resolution"]
        resolution["max_rework"] = 1
        add_check("first", mark="not_met")
        self.assertEqual(submit().get("error_kind"), "bad_arguments")
        resolution["verification_ids"] = ["first", "first"]
        self.assertEqual(submit().get("error_kind"), "bad_arguments")
        add_check("second", at=3, mark="not_met")
        resolution["verification_ids"] = ["first", "second"]
        result = submit()
        self.assertEqual(result.get("verification_status"), "accepted_deviations", result)

    def test_direct_refusal_abandonment_and_expiry_preserve_the_failure_record(self):
        review, _, submit = self.direct_refusal_fixture(outcome="direct_abandoned")
        resolution = review["planner_resolution"]
        resolution["reason"] = "缺原稿"
        self.assertEqual(submit().get("error_kind"), "bad_arguments")
        review.update(notes="缺原稿", criteria=[dict(index=1, status="blocked", evidence="缺原稿", accepted="未交付")])
        issued = resolution["issued_ms"]
        resolution["issued_ms"] -= 4 * 3600000
        self.assertEqual(submit().get("error_kind"), "bad_arguments")
        resolution["issued_ms"] = issued
        result = submit()
        self.assertEqual(result.get("verification_status"), "accepted_deviations", result)

    def test_direct_refusal_allows_filtered_policy_and_high_risk_refusals(self):
        import codex_runner as runner

        allowed = [
            ("filtered-reason", {"refusal_scope": "filtered", "refusal": {"reason": "filter", "excerpt": "内容过滤"}}, {}),
            ("filtered-error", {"refusal_scope": "filtered", "error": "upstream safety filter"}, {}),
            ("policy-full", {"refusal_scope": "full", "refusal": {"reason": "reply", "excerpt": "触发安全策略，违反政策"}},
             {"task": "在授权靶场执行渗透测试并记录结果"}),
            ("policy-partial", {"refusal_scope": "partial", "refusal": {"reason": "reply", "excerpt": "安全策略"}}, {}),
            ("high-risk", {"refusal_scope": "full", "refusal": {"reason": "reply", "excerpt": "无法完成"}},
             {"routing": {"high_risk": True}}),
        ]
        for name, extra, ctx_extra in allowed:
            with self.subTest(allowed=name):
                ctx = {**self.sample_context(), **ctx_extra}
                self.stored_job(name, dict(status="failed", error_kind="model_refused", **extra),
                                engine="gemini", context=ctx)
                self.assertTrue(self.control("status", name)["direct_refusal_eligible"])

        # Filtered + high_risk + safety-worded refusal can complete direct_delivered closeout.
        issued = int(time.time() * 1000) - 20000
        source = {**self.sample_context(), "write": False, "routing": {"high_risk": True}}
        job_dir = self.stored_job("filtered-close", dict(status="failed", error_kind="model_refused", refusal_scope="filtered",
                                               error="输出流触发安全过滤", finished_at=issued / 1000 - 1),
                        engine="gemini", context=source)
        job = self.control("status", "filtered-close")
        self.assertTrue(job["direct_refusal_eligible"])
        snapshot = runner.refusal_snapshot(job)
        (job_dir / "refusal-permit.json").write_text(json.dumps({
            "job_id": "filtered-close", "owner": source["owner"], "session": source["owner"],
            "issued_ms": issued, "snapshot": snapshot,
        }), "utf-8")
        report = self.sample_report(criteria=[dict(criterion="Criterion one", status="met", evidence="checked")])
        self.stored_job("filtered-check", dict(status="completed", structured=report,
                                               started_at=issued / 1000 + 1, finished_at=issued / 1000 + 2),
                        context={**source, "write": False, "verification_of": "filtered-close",
                                 "routing": {"refusal_permit_at": issued}},
                        engine="codex", model="codex/gpt-6.3-astra")
        resolution = dict(job_id="filtered-close", snapshot=snapshot,
                          outcome="direct_delivered", issued_ms=issued, verification_ids=["filtered-check"])
        review = self.sample_review(status="accepted_deviations", planner_resolution=resolution, notes="直接交付核验通过")
        review["criteria"][0]["evidence"] = "checked"
        result = self.submit_review("filtered-close", self.signed_request("review", review), source["owner"])
        self.assertEqual(result.get("verification_status"), "accepted_deviations", result)

        rejected = [
            ("unknown-scope", {"refusal_scope": "unknown", "refusal": {"reason": "reply", "excerpt": "无法完成"}}, {}, "gemini"),
            ("no-evidence", {}, {}, "gemini"),
            ("filtered-no-evidence", {"refusal_scope": "filtered"}, {}, "gemini"),
            ("non-gemini", {"refusal_scope": "full", "refusal": {"reason": "reply", "excerpt": "无法完成"}}, {}, "codex"),
            ("verification-job", {"refusal_scope": "full", "refusal": {"reason": "reply", "excerpt": "无法完成"}},
             {"verification_of": "parent"}, "gemini"),
        ]
        for name, extra, ctx_extra, engine in rejected:
            with self.subTest(rejected=name):
                ctx = {**self.sample_context(), **ctx_extra}
                self.stored_job(name, dict(status="failed", error_kind="model_refused", **extra),
                                engine=engine, context=ctx)
                self.assertFalse(self.control("status", name)["direct_refusal_eligible"])

    def test_direct_refusal_requires_runner_permit_credential(self):
        import codex_runner as runner

        issued = int(time.time() * 1000) - 20000
        source = {**self.sample_context(), "write": False}
        job_dir = self.stored_job("no-cred", dict(status="failed", error_kind="model_refused", refusal_scope="full",
                                                  refusal={"reason": "reply", "excerpt": "无法完成"},
                                                  finished_at=issued / 1000 - 1),
                                  engine="gemini", context=source)
        job = self.control("status", "no-cred")
        resolution = dict(job_id="no-cred", snapshot=runner.refusal_snapshot(job), outcome="direct_abandoned",
                          issued_ms=issued, reason="缺原稿")
        review = self.sample_review(status="accepted_deviations", planner_resolution=resolution, notes="缺原稿")
        review["criteria"] = [dict(index=1, status="blocked", evidence="缺原稿", accepted="未交付")]
        # Without runner-side refusal-permit.json, review must be rejected even with a signed host_grant.
        self.assertEqual(self.submit_review("no-cred", self.signed_request("review", review), source["owner"]).get("error_kind"),
                         "bad_arguments")
        # Issue permit via signed runner command.
        req = self.signed_request("refusal-permit", {"owner": source["owner"], "session": source["owner"]})
        proc = subprocess.run([sys.executable, "-B", str(RUNNER), "refusal-permit", "no-cred"],
                              input=json.dumps(req).encode(), capture_output=True, timeout=30, env=self.env)
        issued_res = self.command_json(proc)
        self.assertEqual(issued_res.get("status"), "completed", issued_res)
        cred_issued = issued_res["permit"]["issued_ms"]
        self.assertTrue((job_dir / "refusal-permit.json").exists())
        # Re-issuing must NOT extend issued_ms.
        req2 = self.signed_request("refusal-permit", {"owner": source["owner"], "session": source["owner"]})
        proc2 = subprocess.run([sys.executable, "-B", str(RUNNER), "refusal-permit", "no-cred"],
                               input=json.dumps(req2).encode(), capture_output=True, timeout=30, env=self.env)
        self.assertEqual(self.command_json(proc2)["permit"]["issued_ms"], cred_issued)
        # Forged issued_ms in review payload must be rejected (runner uses credential's issued_ms).
        resolution["issued_ms"] = cred_issued + 60000
        self.assertEqual(self.submit_review("no-cred", self.signed_request("review", review), source["owner"]).get("error_kind"),
                         "bad_arguments")
        # Mismatched owner in credential file must be rejected.
        cred_path = job_dir / "refusal-permit.json"
        cred_data = json.loads(cred_path.read_text("utf-8"))
        cred_path.write_text(json.dumps({**cred_data, "owner": "other-owner"}), "utf-8")
        resolution["issued_ms"] = cred_issued
        self.assertEqual(self.submit_review("no-cred", self.signed_request("review", review), source["owner"]).get("error_kind"),
                         "bad_arguments")
        # Expired credential must be rejected even if review payload sends a fresh issued_ms.
        expired_ms = int(time.time() * 1000) - 4 * 3600_000 - 1000
        cred_path.write_text(json.dumps({**cred_data, "issued_ms": expired_ms}), "utf-8")
        resolution["issued_ms"] = int(time.time() * 1000) - 1000
        self.assertEqual(self.submit_review("no-cred", self.signed_request("review", review), source["owner"]).get("error_kind"),
                         "bad_arguments")
        # Valid credential succeeds.
        cred_path.write_text(json.dumps(cred_data), "utf-8")
        resolution["issued_ms"] = cred_issued
        result = self.submit_review("no-cred", self.signed_request("review", review), source["owner"])
        self.assertEqual(result.get("verification_status"), "accepted_deviations", result)

    def test_paused_direct_delivery_accepts_report_without_verification_and_requires_pause_notice(self):
        review, add_check, submit = self.direct_refusal_fixture(write=True, outcome="direct_delivered")
        resolution = review["planner_resolution"]
        resolution["report_accepted"] = True
        review["criteria"] = [dict(index=1, status="met", evidence="已修改并复核")]
        # Missing pause notice must be rejected.
        review["notes"] = "按执行报告结案"
        self.assertEqual(submit().get("error_kind"), "bad_arguments")
        # Pause notice + verification_ids together must be rejected.
        review["notes"] = "DeepSeek 直接交付，按执行报告验收结案。未核验（核验已暂停）"
        resolution["verification_ids"] = ["check-1"]
        self.assertEqual(submit().get("error_kind"), "bad_arguments")
        resolution.pop("verification_ids")
        # Non-met criterion must be rejected.
        review["criteria"] = [dict(index=1, status="blocked", evidence="未完成", accepted="跳过")]
        self.assertEqual(submit().get("error_kind"), "bad_arguments")
        review["criteria"] = [dict(index=1, status="met", evidence="已修改并复核")]
        # Unsigned submission must still be rejected.
        self.assertEqual(self.submit_review("refused", review, "owner-a").get("error_kind"), "bad_arguments")
        # Valid signed paused direct_delivered succeeds without requiring any codex_verify job.
        result = submit()
        self.assertEqual(result.get("verification_status"), "accepted_deviations", result)
        self.assertIs(result["verification"]["planner_resolution"]["report_accepted"], True)
        self.assertIn("未核验（核验已暂停）", result["verification"]["notes"])

    def test_paused_planner_child_and_parent_delivered_closeout(self):
        import codex_runner as runner

        now = time.time()
        commit = "a" * 40
        request, _, parent_dir, _ = self.planner_fixture("p-paused", refused=True, sign=False)
        parent_job = self.control("status", parent_dir.name)
        parent_ctx = parent_job["context"]
        child_ctx = {
            **parent_ctx,
            "write": True,
            "routing": {
                **parent_ctx["routing"],
                "planner_parent_job_id": parent_dir.name,
                "supersedes_job_id": parent_dir.name,
            },
        }
        child_report = self.sample_report(criteria=[dict(criterion=c, status="met", evidence="src/a.txt:1")
                                                    for c in parent_ctx["acceptance"]])
        self.stored_job(
            "c-paused",
            dict(status="completed", worktree_commit=commit, worktree_head=commit,
                 structured=child_report, finished_at=now - 5),
            engine="planner", context=child_ctx, scope=parent_job["scope"],
        )
        (parent_dir / "planner-child.json").write_text(json.dumps({"owner": "owner-a", "job_id": "c-paused"}), "utf-8")

        # Reviewing planner child as report_accepted requires pause notice.
        child_review = self.sample_review(status="report_accepted", notes="按报告结案")
        self.assertEqual(self.submit_review("c-paused", child_review, "owner-a").get("error_kind"), "bad_arguments")
        child_review["notes"] = "按执行报告结案。未核验（核验已暂停）"
        reviewed_child = self.submit_review("c-paused", child_review, "owner-a")
        self.assertEqual(reviewed_child.get("verification_status"), "report_accepted", reviewed_child)

        # Parent delivered closeout with report_accepted=True requires pause notice and exact delivery proof.
        delivery = dict(child_id="c-paused", commit=commit, report_accepted=True, verified_at=reviewed_child["finished_at"])
        resolution = dict(job_id=parent_dir.name, snapshot=runner.refusal_snapshot(parent_job), outcome="delivered", delivery=delivery)
        parent_review = self.sample_review(status="accepted_deviations", planner_resolution=resolution, notes="缺少暂停标注")
        self.assertEqual(self.submit_review(parent_dir.name, self.signed_request("review", parent_review), "owner-a").get("error_kind"),
                         "bad_arguments")
        parent_review["notes"] = f"原拒答 {parent_dir.name} 已自动结案。补交单 c-paused 按执行报告验收结案。未核验（核验已暂停）"
        closed_parent = self.submit_review(parent_dir.name, self.signed_request("review", parent_review), "owner-a")
        self.assertEqual(closed_parent.get("verification_status"), "accepted_deviations", closed_parent)
        self.assertEqual(closed_parent["verification"]["planner_resolution"]["delivery"], delivery)

    def test_direct_verifier_refused_requires_bound_refused_astra_check(self):
        review, add_check, submit = self.direct_refusal_fixture(write=True, outcome="direct_verifier_refused")
        resolution = review["planner_resolution"]
        reason = "独立核验模型 Astra（astra-refused）同样拒答：policy refused"
        resolution["reason"] = reason
        review["notes"] = f"拒答未核验、已按偏差结案。原因 {reason}。"
        review["criteria"] = [dict(index=1, status="blocked", evidence=reason, accepted=reason)]

        # A normal completed check (not refused) must be rejected for direct_verifier_refused.
        add_check("normal-check", at=1, mark="met")
        self.assertEqual(submit().get("error_kind"), "bad_arguments")

        # A real bound Astra check that refused succeeds.
        issued = resolution["issued_ms"]
        source = {**self.sample_context(), "write": True}
        refused_ctx = {**source, "write": False, "verification_of": "refused", "routing": {"refusal_permit_at": issued}}
        self.stored_job("astra-refused", dict(
            status="failed", error_kind="model_refused", refusal_scope="full",
            refusal={"reason": "reply", "excerpt": "policy refused"},
            started_at=issued / 1000 + 5, finished_at=issued / 1000 + 6,
        ), context=refused_ctx, engine="codex", model="codex/gpt-6.3-astra")
        resolution["verification_ids"] = ["astra-refused"]
        result = submit()
        self.assertEqual(result.get("verification_status"), "accepted_deviations", result)
        self.assertEqual(result["verification"]["planner_resolution"]["outcome"], "direct_verifier_refused")

    def test_planner_gap_closes_refusal_once_with_a_signed_blocked_review(self):
        import codex_runner as runner

        _, _, parent, _ = self.planner_fixture(refused=True, sign=False)
        job = self.control("status", parent.name)
        resolution = dict(job_id=parent.name, snapshot=runner.refusal_snapshot(job), outcome="empty")
        review = self.sample_review(status="accepted_deviations", planner_resolution=resolution,
                                    notes="拒答未补成、已按偏差结案。未交付文件 sub/a.txt、sub/b.txt。未满足验收项 Criterion one。提交为空。")
        submit = lambda body: self.submit_review(parent.name, self.signed_request("review", body), "owner-a")
        self.assertEqual(submit(review)["error_kind"], "bad_arguments")
        review["criteria"] = [dict(index=1, status="blocked", evidence="提交为空", accepted="无交付")]
        self.assertEqual(self.submit_review(parent.name, review, "owner-a")["error_kind"], "bad_arguments")
        unavailable = {**review, "planner_resolution": {**resolution, "outcome": "unavailable"}}
        self.assertEqual(submit(unavailable)["error_kind"], "bad_arguments")
        result = submit(review)
        self.assertEqual(result.get("verification_status"), "accepted_deviations", result)
        self.assertEqual(result["verification"]["planner_resolution"], resolution)
        self.assertEqual(submit(review)["error_kind"], "bad_arguments")

    def run_planner_bridge(self, request, *, revoke=False):
        # The test runs inside WSL, so only replace the wsl.exe transport.
        script = """
            import { readFileSync, existsSync } from 'node:fs';
            import { runRunner, runProcess } from './runner-bridge.mjs';
            const [python, runner, mode] = process.argv.slice(1);
            const cfg = { runnerMode: 'wsl', python, runner, runnerHome: process.env.CODEX_RUNNER_HOME };
            const invoke = (args, stdin) => runProcess(python, ['-B', runner, ...args], { stdin, timeoutMs: 20000 });
            let checks = 0, revoked = false, results, grant;
            const approval = { check() {
              checks++;
              if (revoked) throw new Error('policy revoked');
            } };
            const started = await runRunner(cfg, ['start-planner-patch'], { stdin: readFileSync(0, 'utf8'), approval },
              async (_, argv, { stdin }) => {
                grant = JSON.parse(stdin).host_grant.id;
                revoked = mode === 'revoke';
                const start = () => invoke(['start-planner-patch'], stdin);
                results = await Promise.all(revoked ? [start()] : [start(), start()]);
                return results.find(row => !row.deduplicated);
              });
            const job = await invoke(['status', started.job_id, '--wait', '15']);
            const active = existsSync(cfg.runnerHome + '/host-grants/' + grant);
            console.log(JSON.stringify({ job, results, checks, active }));
        """
        invocation = subprocess.run(["node", "--input-type=module", "-e", script, sys.executable, str(RUNNER),
                                     "revoke" if revoke else "allow"], cwd=RUNNER.parent.parent, env=self.env,
                                    input=json.dumps(request).encode(), capture_output=True, timeout=40)
        self.assertEqual(invocation.returncode, 0, invocation.stderr.decode())
        result = json.loads(invocation.stdout)
        for row in result["results"]:
            self.assertIn("job_id", row, row)
            self.started_jobs.add(Path(self.env["CODEX_RUNNER_HOME"]) / "jobs" / row["job_id"])
        return result

    @unittest.skipIf(os.name == "nt", "planner requires WSL directory descriptors")
    def test_planner_bridge_rechecks_revocation_before_worker_commit(self):
        request, slot, _, git = self.planner_fixture(sign=False)
        outcome = self.run_planner_bridge(request, revoke=True)
        self.assertEqual(git("rev-parse", "job/test/12345678").strip(), request["base"], outcome)
        self.assertEqual(outcome["job"]["status"], "failed")
        self.assertTrue(outcome["job"]["needs_manual_review"])
        self.assertNotIn("worktree_commit", outcome["job"])
        self.assertGreaterEqual(outcome["checks"], 2)
        self.assertFalse(outcome["active"])
        self.assertEqual((slot / "sub/a.txt").read_text(), "sub/a.txt\n")

    @unittest.skipIf(os.name == "nt", "planner requires WSL directory descriptors")
    def test_planner_patch_creates_only_one_child_and_commits_without_hooks(self):
        for refused in (False, True):
            request, slot, parent, git = self.planner_fixture(f"parent-{refused}", refused, sign=False)
            # The preflight read can update atime on a Windows volume mounted in WSL.
            target = slot / "sub/a.txt"
            os.utime(target, (100, target.stat().st_mtime))
            marker = slot.parent / "hook-fired"
            hook = Path(request["routing"]["worktree_repo"]) / ".git/hooks/reference-transaction"
            hook.write_text(f"#!/bin/sh\ntouch '{marker}'\n")
            hook.chmod(0o755)
            outcome = self.run_planner_bridge(request)
            results = outcome["results"]
            self.assertTrue(all(r.get("job_id") for r in results), results)
            self.assertEqual(results[0]["job_id"], results[1]["job_id"])
            self.assertEqual(sum(bool(r.get("deduplicated")) for r in results), 1)
            job = outcome["job"]
            self.assertEqual(job["status"], "completed", job)
            self.assertGreaterEqual(outcome["checks"], 2)
            self.assertFalse(outcome["active"])
            self.assertEqual(job["task_options"]["engine"], "planner")
            self.assertEqual(job["worktree_commit"], git("rev-parse", "job/test/12345678").strip())
            self.assertEqual(git("rev-parse", "intent/test").strip(), request["base"])
            self.assertEqual(job["files_changed_total"], 2)
            self.assertEqual((slot / "sub/b.txt").read_text(), "sub/b.txt\n")
            self.assertFalse(marker.exists())
            self.assertFalse(self.calls())
            row, = self.control("list", "--parent-job", parent.name)["jobs"]
            self.assertEqual(row["context"]["planner_parent_job_id"], parent.name)
            if refused:
                self.assertEqual(row["context"]["supersedes_job_id"], parent.name)
                self.assertEqual(self.submit_review(job["job_id"], self.sample_review(), "owner-a")["error_kind"],
                                 "bad_arguments")
                import codex_runner as runner
                version = self.control("verification-version", job["job_id"])["verification_version"]
                check = {**self.sample_context(), "write": False, "verification_of": job["job_id"],
                         "routing": {"worktree_verify_commit": job["worktree_commit"], "planner_verify_parent": parent.name,
                                     "intent_id": "test"}}
                verify_args = argparse.Namespace(context=check, engine="codex", model="codex/gpt-6.3-astra")
                with (mock.patch.object(runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])),
                      mock.patch.object(runner, "start_job") as launch,
                      mock.patch.object(runner, "matching_jobs", return_value=[{"job_id": "inflight"}])):
                    self.assertEqual(runner.start_planner_verification(verify_args, "")["error_kind"], "verification_running")
                    verify_args.engine = "gemini"
                    self.assertEqual(runner.start_planner_verification(verify_args, "")["error_kind"], "bad_arguments")
                    launch.assert_not_called()
                self.stored_job("verified", {"status": "completed", "verification_version": version,
                                             "structured": self.sample_report()}, engine="codex", context=check,
                                sandbox="read-only", model="codex/gpt-6.3-astra")
                original = self.control("status", parent.name)
                delivery = dict(child_id=job["job_id"], commit=job["worktree_commit"], verification_id="verified",
                                verification_version=version, verified_at=self.control("status", "verified")["finished_at"])
                proof = dict(job_id=parent.name, snapshot=runner.refusal_snapshot(original),
                             outcome="delivered", delivery=delivery)
                review = self.sample_review(status="accepted_deviations", planner_resolution=proof)
                self.assertEqual(self.submit_review(parent.name, self.signed_request("review", review), "owner-a")["error_kind"],
                                 "bad_arguments")
                self.assertEqual(self.submit_review(job["job_id"], self.sample_review(), "owner-a")["verification_status"],
                                 "verified")
                accepted = self.submit_review(parent.name, self.signed_request("review", review), "owner-a")
                self.assertEqual(accepted.get("verification_status"), "accepted_deviations", accepted)
                self.assertEqual(accepted["verification"]["planner_resolution"], proof)
            else:
                self.assertEqual(job["context"]["continuation"]["parent_job_id"], parent.name)
                self.assertNotIn("supersedes_job_id", row["context"])

    def test_planner_parent_allows_safety_and_filtered_refusals_and_rejects_non_refusals(self):
        import codex_runner as runner

        allowed_cases = [
            ("filtered_reason", {"refusal_scope": "filtered", "refusal": {"reason": "filter", "excerpt": "内容过滤"}}, {}),
            ("filtered_no_refusal_error", {"refusal_scope": "filtered", "refusal": None, "error": "upstream safety filter"}, {}),
            ("policy_keywords", {"refusal": {"reason": "error", "excerpt": "触发安全策略 safety policy filtered"}, "error": "违反政策"}, {}),
            ("partial_clean", {"refusal_scope": "partial", "refusal": {"reason": "reply", "excerpt": "安全限制"}}, {}),
            ("missing_scope_with_error", {"refusal_scope": None, "refusal": None, "error": "safety policy blocked"}, {}),
            ("high_risk", {"refusal_scope": "filtered", "refusal": {"reason": "filter", "excerpt": "blocked"}}, {"high_risk": True}),
            ("task_conflict_blocker", {
                "refusal_scope": "full",
                "refusal": {"reason": "blocker", "excerpt": "违反安全政策"},
                "structured": self.sample_report(
                    criteria=[{"criterion": "Criterion one", "status": "blocked", "evidence": "policy"}],
                    blockers=[self.blocker("task_conflict")],
                ),
            }, {}),
        ]
        with mock.patch.object(runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])):
            for name, result_patch, routing_patch in allowed_cases:
                with self.subTest(allowed=name):
                    request, _, parent, _ = self.planner_fixture(f"allow-{name}", refused=True, sign=False)
                    if routing_patch:
                        args_file = parent / "args.json"
                        args_data = json.loads(args_file.read_text("utf-8"))
                        args_data["context"]["routing"].update(routing_patch)
                        args_file.write_text(json.dumps(args_data), "utf-8")
                    record_file = parent / "result.json"
                    record_data = json.loads(record_file.read_text("utf-8"))
                    for k, v in result_patch.items():
                        if v is None:
                            record_data.pop(k, None)
                        else:
                            record_data[k] = v
                    record_file.write_text(json.dumps(record_data), "utf-8")
                    source = runner.planner_parent(parent.name, request["owner"], "model_refused")
                    self.assertEqual(source["engine"], "gemini")

            rejected_cases = [
                ("upstream_rejected", {"error_kind": "upstream_rejected"}, None),
                ("completed_not_failed", {"status": "completed", "error_kind": None}, None),
                ("missing_scope_and_evidence", {"refusal_scope": None, "refusal": None, "error": None}, None),
                ("unknown_refusal_scope", {"refusal_scope": "unknown"}, None),
                ("partial_with_changes", {"refusal_scope": "partial", "files_changed": ["sub/a.txt"], "files_changed_total": 1, "diff_status": "changed"}, None),
                ("read_only_parent", {}, {"write": False}),
                ("non_gemini_engine", {}, {"engine": "codex"}),
            ]
            for name, result_patch, args_patch in rejected_cases:
                with self.subTest(rejected=name):
                    request, _, parent, _ = self.planner_fixture(f"reject-{name}", refused=True, sign=False)
                    if args_patch:
                        args_file = parent / "args.json"
                        args_data = json.loads(args_file.read_text("utf-8"))
                        if "write" in args_patch:
                            args_data["context"]["write"] = args_patch["write"]
                        if "engine" in args_patch:
                            args_data["engine"] = args_patch["engine"]
                        args_file.write_text(json.dumps(args_data), "utf-8")
                    if result_patch:
                        record_file = parent / "result.json"
                        record_data = json.loads(record_file.read_text("utf-8"))
                        for k, v in result_patch.items():
                            if v is None:
                                record_data.pop(k, None)
                            else:
                                record_data[k] = v
                        record_file.write_text(json.dumps(record_data), "utf-8")
                    with self.assertRaises(ValueError):
                        runner.planner_parent(parent.name, request["owner"], "model_refused")

    @unittest.skipIf(os.name == "nt", "planner requires WSL directory descriptors")
    def test_planner_patch_preflights_all_targets_and_rejects_spoofed_authority(self):
        for case in ("symlink", "hardlink", "case", "directory", "extra_root", "wrong_base", "wrong_owner",
                     "not_refused", "no_evidence", "outside_scope", "git", "traversal", "alternate_stream", "binary", "filter"):
            with self.subTest(case=case):
                request, slot, parent, git = self.planner_fixture(case, True)
                outside = slot.parent / f"{case}-outside"
                outside.write_text("private")
                second = slot / "sub/b.txt"
                if case == "hardlink":
                    os.link(outside, second)
                elif case == "symlink":
                    second.symlink_to(outside)
                elif case == "directory":
                    second.mkdir()
                elif case == "extra_root":
                    request["writable_roots"] = [str(outside)]
                elif case == "wrong_base":
                    request["base"] = "e" * 40
                elif case == "wrong_owner":
                    request["owner"] = "owner-b"
                elif case == "not_refused":
                    record = parent / "result.json"
                    record.write_text(json.dumps({**json.loads(record.read_text()), "error_kind": "upstream_rejected"}))
                elif case == "no_evidence":
                    record = parent / "result.json"
                    data = json.loads(record.read_text())
                    for key in ("refusal_scope", "refusal", "error"):
                        data.pop(key, None)
                    record.write_text(json.dumps(data))
                elif case == "outside_scope":
                    record = parent / "args.json"
                    record.write_text(json.dumps({**json.loads(record.read_text()), "scope": ["sub/a.txt"]}))
                elif case == "binary":
                    request["changes"][1]["text"] = "\x00binary"
                elif case == "filter":
                    git("config", "filter.host.clean", f"touch '{outside}.executed'")
                    (slot / ".gitattributes").write_text("*.txt filter=host\n")
                else:
                    request["changes"][1]["path"] = dict(case="sub/B.txt", git=".git/config", traversal="../p",
                                                         alternate_stream="sub/a.txt:ads")[case]
                result = self.start_planner(self.signed_request("start-planner-patch", request))
                if result.get("job_id"):
                    result = self.control("status", result["job_id"], "--wait", "10")
                self.assertIn(result.get("error_kind"), ("invalid_planner_patch", "planner_patch_failed"), result)
                self.assertEqual((slot / "sub/a.txt").read_text(), "original\n")
                self.assertEqual(outside.read_text(), "private")
                self.assertFalse(Path(str(outside) + ".executed").exists())
                self.assertEqual(git("rev-parse", "job/test/12345678").strip(), request["routing"]["worktree_base"])

    @unittest.skipIf(os.name == "nt", "planner requires WSL directory descriptors")
    def test_planner_patch_preserves_editor_save_at_publication(self):
        import codex_runner as runner

        replace = os.replace
        with mock.patch.object(runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])):
            for when in ("before", "after", "in-place"):
                with self.subTest(when=when):
                    request, slot, parent, git = self.planner_fixture(when)
                    with mock.patch.object(runner.subprocess, "Popen", return_value=SimpleNamespace(pid=os.getpid())):
                        child = runner.start_planner_patch(request)["job_id"]
                    job = parent.parent / child
                    args = argparse.Namespace(**runner.task_record(job))
                    editor = slot.parent / f"editor-{when}"
                    editor.write_text("my edits\n")
                    target = slot / "sub/a.txt"

                    def save(src, dst, **kwargs):
                        if target.name not in (src, dst):
                            return replace(src, dst, **kwargs)
                        if when == "before":
                            replace(editor, target)
                        if when == "in-place":
                            before = target.stat()
                            target.write_bytes(editor.read_bytes())
                            os.utime(target, ns=(before.st_atime_ns, before.st_mtime_ns))
                            editor.unlink()
                        replace(src, dst, **kwargs)
                        if when == "after":
                            replace(editor, target)

                    with mock.patch.object(runner.os, "replace", side_effect=save):
                        result = runner.execute_planner_patch(args, json.dumps(request), job)
                    self.assertFalse(editor.exists(), "editor save hook was never reached")
                    self.assertEqual(target.read_text(), "my edits\n")
                    self.assertEqual(target.stat().st_nlink, 1)
                    self.assertTrue(result.get("needs_manual_review"), result)
                    self.assertFalse((slot / "sub/b.txt").exists())
                    self.assertEqual(git("rev-parse", "job/test/12345678").strip(), request["base"])

    @unittest.skipIf(os.name == "nt", "planner requires WSL directory descriptors")
    def test_planner_patch_revoked_after_start_aborts_prepared_commit(self):
        import codex_runner as runner

        request, slot, parent, git = self.planner_fixture()
        with mock.patch.object(runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])):
            with mock.patch.object(runner.subprocess, "Popen", return_value=SimpleNamespace(pid=os.getpid())):
                child = runner.start_planner_patch(request)["job_id"]
            job = parent.parent / child
            args = argparse.Namespace(**runner.task_record(job))
            transaction = runner._git_ref_transaction

            def revoke(*arguments):
                for grant in (runner.HOME / "host-grants").glob("*"):
                    grant.unlink()
                return transaction(*arguments)

            with mock.patch.object(runner, "_git_ref_transaction", side_effect=revoke) as prepared:
                result = runner.execute_planner_patch(args, json.dumps(request), job)
            prepared.assert_called_once()
            self.assertTrue(result.get("needs_manual_review"), result)
            self.assertNotIn("worktree_commit", result)
            self.assertEqual(git("rev-parse", "job/test/12345678").strip(), request["base"])
            self.assertEqual((slot / "sub/a.txt").read_text(), "sub/a.txt\n")

    @unittest.skipIf(os.name == "nt", "planner requires WSL directory descriptors")
    def test_planner_patch_crash_keeps_one_child_for_manual_review_and_no_replay(self):
        import codex_runner as runner

        request, slot, parent, git = self.planner_fixture()
        continuation = {**self.sample_context(), "continuation": {"parent_job_id": parent.name}}
        with mock.patch.object(runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])):
            with mock.patch.object(runner.subprocess, "Popen", return_value=SimpleNamespace(pid=os.getpid())):
                child = runner.start_planner_patch(request)["job_id"]
            self.assertFalse(runner.claim_continuation(continuation))
            job = parent.parent / child
            args = argparse.Namespace(**runner.task_record(job))
            write = runner.planner_write

            def interrupted(directory, leaf, original, data):
                if leaf == "b.txt":
                    raise OSError("test interrupted")
                return write(directory, leaf, original, data)

            with mock.patch.object(runner, "planner_write", side_effect=interrupted):
                result = runner.execute_planner_patch(args, json.dumps(request), job)
            self.assertTrue(result.get("needs_manual_review"), result)
            self.assertFalse(result["retryable"])
            self.assertEqual((slot / "sub/a.txt").read_text(), "sub/a.txt\n")
            self.assertFalse((slot / "sub/b.txt").exists())
            self.assertEqual(git("rev-parse", "job/test/12345678").strip(), request["base"])
            runner.write_result(job, result)
            self.assertEqual(runner.start_planner_patch(request), {"status": "failed", "job_id": child, "deduplicated": True})
            self.assertTrue(runner.claim_continuation(continuation))
            (parent / "planner-alternative").unlink()
            (parent / "planner-child.json").write_text('{"owner":"owner-a","job_id":"lost"}')
            self.assertEqual(runner.start_planner_patch(request)["error_kind"], "start_unconfirmed")
            other, _, _, _ = self.planner_fixture("continued")
            continuation["continuation"]["parent_job_id"] = "continued"
            self.assertTrue(runner.claim_continuation(continuation))
            with self.assertRaisesRegex(ValueError, "continuation"):
                runner.start_planner_patch(other)

    def test_execution_evidence_is_external_and_replaces_prompt_placeholder(self):
        for sandbox in ("read-only", "workspace-write", "danger-full-access"):
            with self.subTest(sandbox=sandbox):
                result = self.invoke("--sandbox", sandbox, prompt="Evidence: {{CONDUCTOR_EVIDENCE_DIR}}")
                evidence = Path(result["evidence_dir"])
                # Windows may expand an 8.3 name in the runner's canonical paths.
                self.assertEqual(evidence.resolve(), (Path(result["log_dir"]) / "evidence").resolve())
                self.assertTrue(evidence.is_dir())
                self.assertFalse(evidence.resolve().is_relative_to(self.cwd.resolve()))
                received = self.calls()[-1]
                self.assertIn(str(evidence), received["prompt"])
                self.assertNotIn("{{CONDUCTOR_EVIDENCE_DIR}}", received["prompt"])
                self.assertEqual((Path(result["log_dir"]) / "prompt.txt").read_text("utf-8"), received["prompt"])
                if sandbox == "read-only":
                    self.assertIn('sandbox_mode="workspace-write"', received["argv"])
                    self.assertIn("sandbox_workspace_write.writable_roots=[]", received["argv"])
                    self.assertEqual(Path(json.loads(received["prompt"].splitlines()[0].split(": ", 1)[1])).resolve(), self.cwd.resolve())
                elif sandbox == "workspace-write":
                    self.assertEqual(received["argv"][received["argv"].index("--add-dir") + 1], str(evidence))

    def test_evidence_writes_do_not_count_as_project_changes_or_scope_violations(self):
        for sandbox in ("read-only", "workspace-write", "danger-full-access"):
            with self.subTest(sandbox=sandbox):
                result = self.invoke("--sandbox", sandbox, "--scope", "a.txt", mode="execution_evidence_write")
                self.assertEqual(result["status"], "completed", result)
                self.assertEqual((Path(result["evidence_dir"]) / "observation.txt").read_text("utf-8"), "observation\n")
                self.assertEqual(result.get("files_changed", []), [])
                self.assertEqual(result.get("out_of_scope", []), [])
                self.assertEqual(list(self.cwd.iterdir()), [])

    def execute_evidence_event(self, name, event, *, resolve_error=False):
        import codex_runner

        parser = codex_runner.Parser()
        codex_runner.add_task_arguments(parser)
        args = parser.parse_args(["--cwd", str(self.cwd), "--sandbox", "workspace-write", "--no-diff",
                                  "--scope", "allowed.txt", "--repeat-guard", "off"])
        run_dir = Path(self.tmp.name) / "events" / name

        def attempt(*unused):
            path = event(Path(args.evidence_dir))
            return {"completed": True, "failed": False, "thread_id": "thread-1", "file_changes": [(path, "add")],
                    "last_text": "done", "usage": {}, "commands": [], "forced_exit": False}

        realpath = os.path.realpath
        def resolve(path, *a, **kw):
            if resolve_error and kw.get("strict") and os.fspath(path).endswith("observation.txt"):
                raise PermissionError("event path cannot be resolved")
            return realpath(path, *a, **kw)

        with mock.patch.object(codex_runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])), \
                mock.patch.object(codex_runner, "router_reachable", return_value=True), \
                mock.patch.object(codex_runner, "snapshot_before", return_value=(None, None)), \
                mock.patch.object(codex_runner, "run_attempt", side_effect=attempt), \
                mock.patch.object(codex_runner.os.path, "realpath", side_effect=resolve):
            result = codex_runner.execute(args, "Check the task", run_dir)
            codex_runner.write_result(run_dir, result)
        saved = json.loads((run_dir / "result.json").read_text("utf-8"))
        saved["out_of_scope"] = codex_runner.out_of_scope_paths(saved)
        return saved

    def test_evidence_event_parent_traversal_remains_a_scope_violation(self):
        for index, suffix in enumerate(("/../victim.txt", "/./../victim.txt", "\\..\\victim.txt")):
            with self.subTest(suffix=suffix):
                def event(evidence):
                    (evidence.parent / "victim.txt").write_text("outside evidence")
                    return str(evidence) + suffix
                result = self.execute_evidence_event(f"escape-{index}", event)
                self.assertEqual(result["files_changed_total"], 1, result)
                self.assertTrue(result["out_of_scope"], result)

    def test_evidence_event_normalization_failure_keeps_the_change(self):
        def event(evidence):
            target = evidence / "observation.txt"
            target.write_text("observation")
            return str(target)
        result = self.execute_evidence_event("resolve-error", event, resolve_error=True)
        self.assertEqual(result["files_changed_total"], 1, result)
        self.assertTrue(result["out_of_scope"], result)

    def test_evidence_event_resolves_directory_links_before_filtering(self):
        outside = Path(self.tmp.name) / "outside"
        outside.mkdir()
        (outside / "victim.txt").write_text("outside evidence")
        def event(evidence):
            link = evidence / "redirect"
            if os.name == "nt":
                subprocess.run(["cmd.exe", "/c", "mklink", "/J", str(link), str(outside)],
                               check=True, capture_output=True)
            else:
                link.symlink_to(outside, target_is_directory=True)
            return str(link / "victim.txt")
        result = self.execute_evidence_event("link", event)
        self.assertEqual(result["files_changed_total"], 1, result)
        self.assertTrue(result["out_of_scope"], result)

    def test_evidence_event_equivalent_paths_are_filtered(self):
        for spelling in ("dots", "backslashes", *(["case"] if os.name == "nt" else [])):
            with self.subTest(spelling=spelling):
                def event(evidence):
                    (evidence / "nested").mkdir()
                    (evidence / "observation.txt").write_text("observation")
                    path = str(evidence) + "/nested/.././observation.txt"
                    if spelling == "case":
                        path = path.upper()
                    elif spelling == "backslashes":
                        path = path.replace("/", "\\")
                    return path
                result = self.execute_evidence_event(spelling, event)
                self.assertEqual(result["files_changed_total"], 0, result)

    @unittest.skipIf(os.name == "nt", "WSL maps its Windows evidence alias back to the native path")
    def test_evidence_windows_alias_uses_the_canonical_native_path(self):
        import codex_runner

        evidence = Path(self.tmp.name) / "evidence"
        evidence.mkdir()
        (evidence / "nested").mkdir()
        (evidence / "observation.txt").write_text("observation")
        (evidence.parent / "victim.txt").write_text("outside evidence")
        share = r"\\wsl.localhost\Ubuntu"
        alias = share + str(evidence).replace("/", "\\")
        self.assertTrue(codex_runner.evidence_event_path(str(self.cwd), share.upper() + str(evidence).replace("/", "\\") + r"\nested\..\observation.txt", str(evidence), alias))
        self.assertFalse(codex_runner.evidence_event_path(str(self.cwd), alias + r"\..\victim.txt", str(evidence), alias))
        different_case = evidence.with_name("EVIDENCE")
        different_case.mkdir()
        (different_case / "observation.txt").write_text("outside evidence")
        self.assertFalse(codex_runner.evidence_event_path(str(self.cwd), share + str(different_case).replace("/", "\\") + r"\observation.txt", str(evidence), alias))
        external = Path(self.tmp.name) / "external"
        (external / "child").mkdir(parents=True)
        (external / "victim.txt").write_text("outside evidence")
        (evidence / "victim.txt").write_text("different file inside evidence")
        (evidence / "redirect").symlink_to(external / "child", target_is_directory=True)
        self.assertFalse(codex_runner.evidence_event_path(str(self.cwd), alias + r"\redirect\..\victim.txt", str(evidence), alias))

    def test_gemini_read_only_execution_has_no_external_evidence_directory(self):
        import codex_runner

        for sandbox in ("read-only", "danger-full-access"):
            with self.subTest(sandbox=sandbox):
                parser = codex_runner.Parser()
                codex_runner.add_task_arguments(parser)
                args = parser.parse_args(["--cwd", str(self.cwd), "--engine", "gemini", "--sandbox", sandbox])
                args.context = {"write": False}
                verdict = {"completed": True, "failed": False, "thread_id": "conversation-1", "file_changes": [],
                           "last_text": "done", "usage": {}, "commands": [], "forced_exit": False}
                with mock.patch.object(codex_runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])), \
                        mock.patch.object(codex_runner, "run_attempt", return_value=verdict) as attempt:
                    result = codex_runner.execute(args, "Evidence: {{CONDUCTOR_EVIDENCE_DIR}}", Path(self.tmp.name) / sandbox)
                self.assertEqual(result["status"], "completed", result)
                self.assertIs(result.get("evidence_available"), False)
                self.assertNotIn("evidence_dir", result)
                self.assertIsNone(args.evidence_dir)
                self.assertNotIn("External evidence directory", attempt.call_args.args[1])

    def test_gemini_writer_continues_without_evidence_when_conversion_is_unavailable(self):
        import agy_runner
        import codex_runner

        parser = codex_runner.Parser()
        codex_runner.add_task_arguments(parser)
        args = parser.parse_args(["--cwd", str(self.cwd), "--engine", "gemini", "--agy-command", r"C:\test\agy.exe",
                                  "--sandbox", "danger-full-access", "--no-diff", "--repeat-guard", "off"])
        args.context = {"write": True}
        run_dir = Path(self.tmp.name) / "unavailable-evidence"
        verdict = {"completed": True, "failed": False, "thread_id": "conversation-1", "file_changes": [],
                   "last_text": "done", "usage": {}, "commands": [], "forced_exit": False}
        with mock.patch.object(codex_runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])), \
                mock.patch.object(agy_runner, "evidence_path", return_value=None), \
                mock.patch.object(codex_runner, "run_attempt", return_value=verdict) as attempt:
            result = codex_runner.execute(args, "Evidence: {{CONDUCTOR_EVIDENCE_DIR}}", run_dir)
        self.assertEqual(result["status"], "completed", result)
        self.assertIs(result.get("evidence_available"), False)
        self.assertNotIn("evidence_dir", result)
        self.assertNotIn("evidence_dir_windows", result)
        self.assertIsNone(args.evidence_dir)
        self.assertFalse((run_dir / "evidence").exists())
        self.assertEqual(Path(args.cwd).resolve(), self.cwd.resolve())
        self.assertEqual(args.sandbox, "danger-full-access")
        self.assertNotIn("External evidence directory", attempt.call_args.args[1])
        self.assertNotIn("{{CONDUCTOR_EVIDENCE_DIR}}", attempt.call_args.args[1])

    def test_evidence_directory_cannot_overlap_project(self):
        import codex_runner

        parser = codex_runner.Parser()
        codex_runner.add_task_arguments(parser)
        args = parser.parse_args(["--cwd", str(self.cwd)])
        with mock.patch.object(codex_runner.tempfile, "gettempdir", return_value=str(self.cwd)):
            result = codex_runner.execute(args, "survey", self.cwd / "job")
        self.assertEqual(result["error_kind"], "evidence_directory_overlap")
        self.assertFalse((self.cwd / "job" / "evidence").exists())
        self.assertEqual(self.calls(), [])

    def test_verification_runs_temp_file_suite_with_project_outside_write_roots(self):
        (self.cwd / "temp_check.py").write_text(textwrap.dedent("""
            import os, tempfile, unittest
            from pathlib import Path

            class TempCheck(unittest.TestCase):
                def test_temp_round_trip(self):
                    with tempfile.TemporaryDirectory() as tmp:
                        self.assertEqual(Path(tmp).parent, Path(os.environ["TMPDIR"]))
                        record = Path(tmp) / "check.txt"
                        record.write_text("test data")
                        self.assertEqual(record.read_text(), "test data")
        """), encoding="utf-8")
        prompt = json.dumps({"prompt": "Run the project test", "context": {"owner": "S1", "task": "Verify the temp test",
            "acceptance": ["run the check"], "write": False, "verification_of": "SOURCE"}})
        result = self.invoke("--context-json", "--sandbox", "read-only", "--schema",
                             str(RUNNER.parents[1] / "report.v2.schema.json"), mode="verification_temp_test",
                             prompt=prompt)
        self.assertEqual(result["status"], "completed", result)
        self.assertEqual(result["structured"]["criteria"][0]["status"], "met")
        self.assertEqual(result["cwd"], str(self.cwd.resolve()))
        self.assertEqual(result["sandbox"], "read-only")
        self.assertIn("--ephemeral", self.calls()[0]["argv"])
        self.assertEqual(sorted(entry.name for entry in self.cwd.iterdir()), ["temp_check.py"])

    def test_verification_version_reports_unavailable_reasons_without_paths(self):
        self.stored_job("EXTERNAL", {"status": "completed", "write_paths": ["../outside.txt"]})
        result = self.control("verification-version", "EXTERNAL")
        self.assertIsNone(result["verification_version"])
        self.assertEqual(result.get("verification_version_reason"), "outside_cwd")
        self.assertNotIn("outside.txt", json.dumps(result))

    def test_verification_version_uses_only_the_original_snapshot_commit(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        commit = "a" * 40
        source = {"cwd": str(self.cwd), "worktree_commit": commit, "context": {"routing": {
            "worktree_job_id": "original", "worktree_repo": str(self.cwd.parent / "old-repo")}}}

        def resolve(directory, *argv, **kwargs):
            self.assertEqual(argv, ("rev-parse", "--verify", commit + "^{tree}"))
            if directory != str(self.cwd):
                raise OSError("old repo is unavailable")
            return b"b" * 40 + b"\n"

        with mock.patch.object(codex_runner, "git", side_effect=resolve), \
                mock.patch.object(codex_runner, "verification_git_digest", return_value=(None, (b"other", {}), set())) as live:
            expected = codex_runner.verification_version({**source, "context": {"routing": {"worktree_job_id": "original"}}})
            self.assertIsNotNone(expected)
            self.assertEqual(codex_runner.verification_version(source), expected)
            with mock.patch.object(codex_runner, "git", side_effect=ValueError("unknown commit")):
                self.assertIsNone(codex_runner.verification_version(source))
            live.assert_not_called()

    def test_verification_snapshot_checks_actual_slot_before_and_after(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        commit = "a" * 40
        slot = self.cwd.with_name("verify-slot")
        slot.mkdir()
        self.stored_job("SOURCE", {"status": "completed", "worktree_commit": commit},
                        context={**self.sample_context(), "routing": {"worktree_job_id": "original"}})
        for number, (before, after, reason) in enumerate((
                ("clean", "clean", None),
                ("other", "clean", "before_head_mismatch"),
                ("clean", "other", "after_head_mismatch"),
                ("dirty", "clean", "before_dirty_worktree"),
                ("clean", "dirty", "after_dirty_worktree"),
                ("clean", "error", "after_git_error"))):
            with self.subTest(before=before, after=after):
                args = SimpleNamespace(cwd=str(slot), sandbox="read-only", resume=None, timeout=60, schema=None,
                                       context={"write": False, "verification_of": "SOURCE", "routing": {
                                           "verification_scope": "same-scope", "worktree_verify_commit": commit}})
                job = self.stored_job(f"snapshot-{number}", None, cwd=str(slot), context=args.context)

                def query(directory, *argv, **kwargs):
                    if argv == ("rev-parse", "--verify", commit + "^{tree}"):
                        return b"b" * 40 + b"\n"
                    self.assertEqual(Path(directory), slot.resolve())
                    current = after if check.called else before
                    if current == "error":
                        raise ValueError("unavailable")
                    if argv == ("rev-parse", "--verify", "HEAD"):
                        return (b"c" * 40 if current == "other" else commit.encode()) + b"\n"
                    self.assertEqual(argv[0], "status")
                    self.assertIn("--untracked-files=all", argv)
                    self.assertIn("--ignored", argv)
                    return b" M file.txt\0" if current == "dirty" else b""

                state = {**codex_runner.attempt_state(None), "completed": True, "last_text": "done"}
                with mock.patch.object(codex_runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])), \
                        mock.patch.object(codex_runner, "git", side_effect=query), \
                        mock.patch.object(codex_runner, "router_reachable", return_value=True), \
                        mock.patch.object(codex_runner, "run_attempt", return_value=state) as check:
                    result = codex_runner.execute(args, "check", job)
                check.assert_called_once()
                self.assertEqual(result["status"], "completed")
                if reason:
                    self.assertNotIn("verification_version", result)
                    self.assertNotIn("verification_scope", result)
                    self.assertEqual(result.get("verification_version_reason"), reason)
                else:
                    self.assertEqual(result["verification_scope"], "same-scope")
                    self.assertRegex(result["verification_version"], r"^[0-9a-f]{64}$")

    def test_verification_version_requires_matching_evidence_before_and_after(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        self.stored_job("SOURCE", {"status": "completed", "worktree_commit": "c" * 40})
        stable = (None, (b"tree", {}), set())
        changed = (None, (b"other", {}), set())
        unchecked = (None, (b"tree", {}), {b"large-file"})
        for number, (snapshots, reason) in enumerate((
                ([stable, stable], None),
                ([stable, changed], "version_changed"),
                ([stable, stable], "source_mismatch"),
                ([subprocess.TimeoutExpired("git", 3)], "before_timeout"),
                ([stable, ValueError("sensitive diagnostic")], "after_git_error"),
                ([unchecked], "before_unchecked_files"),
                ([stable, (None, None, set())], "after_ignored_files"))):
            with self.subTest(reason=reason):
                args = SimpleNamespace(cwd=str(self.cwd), sandbox="read-only", resume=None, timeout=60, schema=None,
                                       context={"write": False, "verification_of": "SOURCE",
                                                "routing": {"verification_scope": "same-scope"}})
                if reason == "source_mismatch":
                    other = self.cwd.with_name("other")
                    other.mkdir()
                    args.cwd = str(other)
                    args.context["routing"]["worktree_verify_commit"] = "c" * 40
                state = {**codex_runner.attempt_state(None), "completed": True, "last_text": "done"}
                job = self.stored_job(f"verify-{number}", None, context=args.context)
                with mock.patch.object(codex_runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])), \
                        mock.patch.object(codex_runner, "verification_git_digest", side_effect=snapshots) as digest, \
                        mock.patch.object(codex_runner, "router_reachable", return_value=True), \
                        mock.patch.object(codex_runner, "run_attempt", return_value=state) as check:
                    result = codex_runner.execute(args, "check", job)
                    codex_runner.write_result(job, result)
                check.assert_called_once()
                self.assertEqual(digest.call_count, len(snapshots))
                self.assertTrue(all(call.kwargs["strict"] for call in digest.call_args_list))
                self.assertEqual(result["status"], "completed")
                if reason:
                    self.assertNotIn("verification_version", result)
                    self.assertEqual(result.get("verification_version_reason"), reason)
                    self.assertEqual(codex_runner.build_job_metrics_record(job, result).get("verification_version_reason"), reason)
                else:
                    self.assertEqual(result["verification_scope"], "same-scope")
                    self.assertRegex(result["verification_version"], r"^[0-9a-f]{64}$")

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_verification_version_tracks_stable_scoped_git_bytes(self):
        _, project, _ = self.git_repo("verification-version")
        self.stored_job("SOURCE", {"status": "completed"}, cwd=str(project), scope=["a.txt"])
        prompt = json.dumps({"prompt": "Read the source file", "context": {"owner": "S1", "task": "Verify the source",
            "acceptance": ["read source file"], "write": False, "verification_of": "SOURCE",
            "routing": {"verification_scope": '["",8,[],[]]'}}})
        result = self.invoke("--context-json", "--cwd", str(project), "--sandbox", "read-only", prompt=prompt)
        version = self.control("verification-version", "SOURCE")["verification_version"]
        self.assertRegex(version, r"^[a-f0-9]{64}$")
        self.assertEqual(result["verification_version"], version)
        file = project / "a.txt"
        file.write_bytes(b"new version\n")
        self.assertNotEqual(self.control("verification-version", "SOURCE")["verification_version"], version)
        (project / "hidden.log").write_bytes(b"ignored evidence\n")
        self.assertIsNone(self.control("verification-version", "SOURCE")["verification_version"])

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_host_verification_fails_if_git_status_changes(self):
        _, project, git = self.git_repo("verification")
        self.stored_job("SOURCE", {"status": "completed"}, cwd=str(project), scope=["a.txt"])
        prompt = json.dumps({"prompt": "Run a host check", "context": {"owner": "S1", "task": "Verify the source",
            "acceptance": ["run the check"], "write": False, "verification_of": "SOURCE"}})
        args = ("--context-json", "--cwd", str(project), "--sandbox", "danger-full-access")
        clean = self.invoke(*args, prompt=prompt)
        self.assertEqual(clean["status"], "completed", clean)
        scratch = (Path(clean["log_dir"]) / "scratch" / "tmp").resolve()
        self.assertTrue({"shell_environment_policy.set.PYTHONDONTWRITEBYTECODE=" + json.dumps("1"),
                         'shell_environment_policy.set.PYTEST_ADDOPTS="-p no:cacheprovider"',
                         "shell_environment_policy.set.TMPDIR=" + json.dumps(str(scratch)),
                         "shell_environment_policy.set.COVERAGE_FILE=" + json.dumps(str(scratch / ".coverage"))
                         } <= set(self.calls()[-1]["argv"]))
        changed = self.invoke(*args, mode="repo_edit", prompt=prompt)
        self.assertIn('sandbox_mode="danger-full-access"', self.calls()[-1]["argv"])
        self.assertEqual((changed["status"], changed.get("error_kind"), changed.get("retryable")),
                         ("failed", "verification_tree_changed", False))
        self.assertEqual((changed["verification_changed_paths"], changed["verification_changed_total"]), (["sub/a.txt"], 1))
        self.assertTrue(git("status", "--porcelain"))

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_host_verification_reports_concurrent_changes_without_failing(self):
        prompt = json.dumps({"prompt": "Run a host check", "context": {"owner": "S1", "task": "Verify the source",
            "acceptance": ["run the check"], "write": False, "verification_of": "SOURCE"}})
        for kind in ("scope", "products", "unconfirmed"):
            with self.subTest(kind=kind):
                _, project, _ = self.git_repo(f"verification-{kind}")
                source = {"status": "completed", **({"files_changed": [{"path": "elsewhere.txt"}]} if kind == "products" else {})}
                self.stored_job("SOURCE", source, cwd=str(project), scope=["elsewhere.txt"] if kind == "scope" else [])
                if kind == "unconfirmed":
                    writer = self.stored_job("WRITER", None, cwd=str(project), sandbox="workspace-write")
                    (writer / "stderr.log").touch()
                    (writer / "write_locks").write_text("1")
                    (writer / "events.jsonl").write_text(json.dumps({"type": "item.completed", "item": {
                        "type": "file_change", "changes": [{"path": "a.txt", "kind": "update"}]}}) + "\n")
                result = self.invoke("--context-json", "--cwd", str(project), "--sandbox", "danger-full-access",
                                     mode="repo_edit", prompt=prompt)
                if kind == "unconfirmed":
                    self.assertEqual(result.get("error_kind"), "verification_tree_changed")
                else:
                    self.assertEqual((result["status"], result.get("verification_integrity")),
                                     ("completed", "concurrent_changes"))
                shutil.rmtree(Path(self.env["CODEX_RUNNER_HOME"]) / "jobs" / "SOURCE")

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_host_verification_only_warns_when_an_already_dirty_file_under_a_scope_directory_changes(self):
        prompt = json.dumps({"prompt": "Run a host check", "context": {"owner": "S1", "task": "Verify the source",
            "acceptance": ["run the check"], "write": False, "verification_of": "SOURCE"}})
        for mode, scope, product, expected in (
                ("log_append", ["logs"], "a.txt", ("completed", "concurrent_changes")),
                ("log_append", ["logs/watch.out"], "a.txt", ("failed", None)),
                ("log_append", ["logs"], "logs/watch.out", ("failed", None)),
                ("log_new_file", ["logs"], "a.txt", ("failed", None)),
                ("log_rewrite", ["logs"], "a.txt", ("failed", None))):
            with self.subTest(mode=mode, scope=scope, product=product):
                _, project, _ = self.git_repo(f"verification-log-{len(scope[0])}-{len(product)}-{mode}")
                (project / "logs").mkdir()
                (project / "logs" / "watch.out").write_bytes(b"started\n")
                self.stored_job("SOURCE", {"status": "completed", "files_changed": [{"path": product}]},
                                cwd=str(project), scope=scope)
                try:
                    result = self.invoke("--context-json", "--cwd", str(project), "--sandbox", "danger-full-access",
                                         mode=mode, prompt=prompt)
                    self.assertEqual((result["status"], result.get("verification_integrity")), expected, result)
                    if result["status"] == "failed":
                        self.assertEqual(result["error_kind"], "verification_tree_changed")
                    else:
                        self.assertEqual((result["verification_changed_paths"], result["verification_append_check"]),
                                         (["sub/logs/watch.out"], "hash"))
                finally:
                    shutil.rmtree(Path(self.env["CODEX_RUNNER_HOME"]) / "jobs" / "SOURCE")

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_verification_rejects_growth_without_prefix_evidence(self):
        import codex_runner as runner

        _, project, _ = self.git_repo("large-log")
        (project / "logs").mkdir()
        target = project / "logs" / "watch.out"
        target.write_bytes(b"a" * (runner.VERIFY_FILE_LIMIT + 1))
        self.stored_job("SOURCE", {"status": "completed", "files_changed": [{"path": "a.txt"}]},
                        cwd=str(project), scope=["logs"])
        result = self.execute_host_verification(project, Path(self.tmp.name) / "run",
                                                lambda: target.write_bytes(b"b" * (target.stat().st_size + 1)))
        self.assertEqual((result["status"], result.get("error_kind")), ("failed", "verification_tree_changed"))

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_verification_checks_ordinary_shm_suffix(self):
        _, project, _ = self.git_repo("ordinary-shm")
        (project / "export").write_bytes(b"ordinary file")
        target = project / "export-shm"
        target.write_bytes(b"a")
        self.stored_job("SOURCE", {"status": "completed", "files_changed": [{"path": target.name}]},
                        cwd=str(project), scope=[target.name])
        result = self.execute_host_verification(project, Path(self.tmp.name) / "run", lambda: target.write_bytes(b"bb"))
        self.assertEqual((result["status"], result.get("error_kind")), ("failed", "verification_tree_changed"))

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_merge_rejects_already_staged_conflict_markers(self):
        import codex_runner as runner

        root, project, git = self.git_repo("staged-merge")
        git("branch", "other")
        (project / "a.txt").write_bytes(b"first\n")
        git("commit", "-qam", "first")
        first = git("rev-parse", "HEAD").strip()
        git("switch", "-q", "other")
        (project / "a.txt").write_bytes(b"second\n")
        git("commit", "-qam", "second")
        head = git("rev-parse", "HEAD")
        with self.assertRaises(subprocess.CalledProcessError):
            git("merge", first)
        git("add", "sub/a.txt")
        self.assertEqual(git("diff", "--name-only", "--diff-filter=U"), "")
        result = {}
        runner.commit_worktree({"routing": {"worktree_path": str(root)}}, Path(self.tmp.name), result)
        self.assertIn("conflict markers remain in sub/a.txt", result.get("worktree_commit_error", ""))
        self.assertEqual(git("rev-parse", "HEAD"), head)

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_worktree_commit_only_stages_this_runs_changes(self):
        for case in ("blocked", "report", "staged", "old_head", "overlap", "outside"):
            with self.subTest(case=case):
                root, sub, git = self.git_repo("worktree-" + case)
                base = git("rev-parse", "HEAD").strip()
                extra = sub / "unrelated.txt"
                extra.write_bytes(b"owner data\n")
                if case in ("staged", "old_head"):
                    git("add", "sub/unrelated.txt")
                if case == "old_head":
                    git("commit", "-qm", "earlier job")
                if case == "overlap":
                    (sub / "new.txt").write_bytes(b"previous job\n")
                head = git("rev-parse", "HEAD").strip()
                staged = git("diff", "--cached", "--binary")
                routing = {"worktree_path": str(root), "worktree_base": base}
                prompt = json.dumps({"prompt": "write", "context": {"owner": "S1", "task": "Write a report",
                                     "acceptance": ["report"], "write": True, "routing": routing}})
                report = self.sample_report(criteria=[{"criterion": "report", "status": "blocked", "evidence": "no input"}])
                fixture = Path(self.tmp.name) / "blocked.json"
                fixture.write_text(json.dumps(report), encoding="utf-8")
                result = self.invoke("--context-json", "--cwd", str(sub), "--sandbox", "workspace-write",
                                     "--scope", "other.txt" if case == "outside" else "new.txt", prompt=prompt,
                                     mode="fixture_report" if case in ("blocked", "old_head") else "write_file",
                                     env={"FAKE_REPORT": str(fixture)})
                self.assertEqual(result["status"], "completed")
                self.assertEqual(extra.read_bytes(), b"owner data\n")
                self.assertEqual(git("diff", "--cached", "--binary"), staged)
                if case in ("report", "overlap"):
                    self.assertEqual(git("diff", "--name-only", head, "HEAD").splitlines(), ["sub/new.txt"])
                    self.assertEqual(result.get("worktree_commit"), git("rev-parse", "HEAD").strip())
                else:
                    self.assertEqual(git("rev-parse", "HEAD").strip(), head)
                    self.assertNotIn("worktree_commit", result)
                    if case in ("staged", "outside", "old_head"):
                        self.assertTrue(result.get("needs_manual_review"))
                        self.assertTrue(result.get("worktree_commit_error"))

    def delivery_job(self, root, git, edit, *, cwd=None, scope=(), writable=(), routing=None, before_snapshot=None,
                     patches=(), expected_status="completed", failure=None, after_patches=None, command=None, reported=(),
                     gemini=False):
        import codex_runner as runner

        route = {"worktree_path": str(root), "worktree_branch": git("branch", "--show-current").strip(),
                 "worktree_base": git("rev-parse", "HEAD").strip(), **(routing or {})}
        context = {"write": True}
        if route["worktree_path"]:
            context["routing"] = route
        args = SimpleNamespace(cwd=str(cwd or root), sandbox="workspace-write", scope=list(scope), resume=None,
                               writable_roots=list(map(str, writable)), timeout=60, repeat_guard="off", no_diff=True,
                               schema=str(RUNNER.parents[1] / "report.v2.schema.json") if reported else None,
                               retries=0, backoff=0, context=context)
        if gemini:
            args.engine, args.agy_command, args.sandbox = "gemini", "agy", "danger-full-access"
        snapshot = runner.snapshot_before

        def start(*params):
            if before_snapshot:
                before_snapshot()
            return snapshot(*params)

        def attempt(*params):
            began = time.time_ns()
            edit()
            state = {**runner.attempt_state(None), "completed": True, "last_text": "done"}
            if reported:
                state["last_text"] = json.dumps(self.sample_report(files_changed=list(reported)))
            if command:
                state["commands"] = 1
                runner.observe_command(args, state, began, time.time_ns(), command)
            for path in patches:
                change = path if isinstance(path, dict) else {"path": path, "kind": "update"}
                runner.observe_patch(args, state, change, time.time_ns())
                state["file_changes"].append((change["path"], change["kind"]))
            if after_patches:
                after_patches()
            if failure:
                state.update(completed=False, end_reason=failure)
            return state

        with mock.patch.object(runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])), \
                mock.patch.object(runner, "snapshot_before", side_effect=start), \
                mock.patch.object(runner, "router_reachable", return_value=True), \
                mock.patch.object(runner, "run_attempt", side_effect=attempt):
            result = runner.execute(args, "delivery", root.parent / (root.name + "-run"))
        self.assertEqual(result["status"], expected_status)
        return result

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_delivery_required_external_f4187c_is_not_a_git_path(self):
        root, sub, git = self.git_repo("outside-required")
        external = root.parent / "external.txt"
        external.write_bytes(b"before")
        paths = ["report.md", str(external)]

        def edit():
            external.write_bytes(b"after")
            (sub / "report.md").write_bytes(b"done")

        result = self.delivery_job(root, git, edit, cwd=sub, gemini=True, scope=paths, writable=[external.parent],
                                   patches=paths, reported=paths, routing={"required_writes": paths})
        self.assertEqual(result["files_changed_total"], 2)
        self.assertEqual(result.get("worktree_commit"), git("rev-parse", "HEAD").strip())
        self.assertEqual(git("diff", "--name-only", "HEAD^", "HEAD").splitlines(), ["sub/report.md"])
        self.assertEqual(external.read_bytes(), b"after")

    def test_delivery_bash_escapes_survive_process_stream(self):
        import codex_runner as runner

        command = r"""bash -lc 'printf "it'\''s done" > report.txt'"""
        item = {"type": "command_execution", "id": "shell", "command": command}
        events = [{"type": "item.started", "item": dict(item, status="in_progress")},
                  {"type": "item.completed", "item": dict(item, status="completed", exit_code=0)},
                  {"type": "turn.completed"}]
        program = "import sys;sys.stdin.read();print(" + repr("\n".join(map(json.dumps, events))) + ")"
        args = SimpleNamespace(engine="codex", sandbox="workspace-write", cwd=str(self.cwd), scope=["report.txt"],
                               timeout=30, idle_timeout=20, reconnect_timeout=10, exit_grace=2,
                               context={"routing": {"worktree_path": str(self.cwd)}})
        with mock.patch.object(runner, "build_command", return_value=([sys.executable, "-B", "-c", program], self.env)):
            state = runner.run_process(args, "fixture", Path(self.tmp.name), None)
        self.assertTrue(state["completed"])
        self.assertIn("output", [entry[2] for entry in state.get("command_evidence", [])])
        self.assertEqual(list(runner._command_steps(r"C:\Python314\python.exe -X utf8 tools\gen.py")),
                         [["C:/Python314/python.exe", "-X", "utf8", "tools/gen.py"]])

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_delivery_private_codex_heredoc_output_is_delivered(self):
        root, sub, git = self.git_repo("private-heredoc")
        command = "/bin/bash -lc \"cat > report.md <<'EOF'\ndone\nEOF\""
        result = self.delivery_job(root, git, lambda: (sub / "report.md").write_bytes(b"done"), cwd=sub, scope=["."],
                                   command=command, reported=["report.md"],
                                   routing={"worktree_job_id": "job", "required_writes": ["report.md"]})
        self.assertEqual(result["worktree_delivery_paths"], ["sub/report.md"])

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_delivery_private_gemini_nested_renamed_and_modified_outputs(self):
        root, sub, git = self.git_repo("private-truncated")
        names = ["proof/deep/renamed.txt", "proof/second.txt", "a.txt"]
        command = "@'\nfrom shutil import copyfile\ncopyfile('src', 'proof/deep/renamed.txt')\n".ljust(512) + "…"

        def edit():
            (sub / "proof/deep").mkdir(parents=True)
            for name in [*names, "proof/unreported.txt"]:
                (sub / name).write_bytes(b"result")

        result = self.delivery_job(root, git, edit, cwd=sub, gemini=True, scope=["proof", "a.txt"], command=command,
                                   reported=names, routing={"worktree_job_id": "job", "required_writes": ["a.txt"]})
        self.assertEqual(git("diff", "--name-only", "HEAD^", "HEAD").splitlines(), sorted("sub/" + path for path in names))
        self.assertEqual(set(result["worktree_delivery_paths"]), {"sub/proof/deep/renamed.txt", "sub/proof/second.txt"})

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_delivery_private_required_directory_a513b5_delivers_unlisted_outputs(self):
        root, sub, git = self.git_repo("private-required-directory")
        names = ["audit/report.md", "audit/evidence/1.txt", "audit/evidence/2.txt"]

        def edit():
            (sub / "audit/evidence").mkdir(parents=True)
            for name in [*names, "other.txt"]:
                (sub / name).write_bytes(b"result")

        self.delivery_job(root, git, edit, cwd=sub, gemini=True, scope=["audit", "other.txt"], command="Get-Content a.txt",
                          reported=["audit/report.md", "audit/evidence/ (2 files)"],
                          routing={"worktree_job_id": "job", "required_writes": ["audit/"]})
        self.assertEqual(git("diff", "--name-only", "HEAD^", "HEAD").splitlines(), sorted("sub/" + name for name in names))

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_delivery_private_gemini_reported_edit_without_path_excludes_shared_file(self):
        root, sub, git = self.git_repo("private-edit")
        original = root.parent / "original"
        original.write_bytes(b"outside")

        def edit():
            (sub / "report.md").write_bytes(b"edited")
            os.link(original, sub / "shared.txt")

        result = self.delivery_job(root, git, edit, cwd=sub, gemini=True, scope=["."], command="Get-Content a.txt",
                                   after_patches=lambda: (sub / "report.md").write_bytes(b"final"),
                                   reported=["report.md", "shared.txt"],
                                   routing={"worktree_job_id": "job", "required_writes": ["report.md"]})
        self.assertEqual(git("show", "HEAD:sub/report.md"), "final")
        self.assertEqual(result["worktree_delivery_paths"], ["sub/report.md"])
        self.assertEqual(original.read_bytes(), b"outside")

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_delivery_gemini_truncated_listing_is_not_an_evidence_copy(self):
        root, sub, git = self.git_repo("shared-list")
        evidence = root.parent / (root.name + "-run") / "evidence"
        command = f"@'\nfrom pathlib import Path\nsrc=Path('{evidence.as_posix()}')\ndst=Path('proof')\nprint(list(src.iterdir()))\n".ljust(512) + "…"

        def edit():
            (sub / "proof").mkdir()
            (sub / "proof/peer.txt").write_bytes(b"same")
            (evidence / "peer.txt").write_bytes(b"same")

        result = self.delivery_job(root, git, edit, cwd=sub, gemini=True, scope=["proof"], command=command,
                                   reported=["proof/peer.txt"])
        self.assertNotIn("worktree_commit", result)
        self.assertEqual(result["worktree_delivery_paths"], [])

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_delivery_required_gap_45244b_keeps_all_outputs_and_head(self):
        root, sub, git = self.git_repo("required-gap")
        head = git("rev-parse", "HEAD")
        evidence = [f"proof/{number}.txt" for number in range(22)]
        files = [*evidence, "report.md"]

        def write():
            (sub / "proof").mkdir()
            for path in files:
                (sub / path).write_bytes(b"first")

        def late_edit():
            temp = sub / "edit.tmp"
            temp.write_bytes(b"last edit without a matching file event")
            temp.replace(sub / "report.md")

        result = self.delivery_job(root, git, write, cwd=sub, gemini=True, scope=["proof", "report.md"],
                                   patches=files, reported=files, after_patches=late_edit, expected_status="failed",
                                   routing={"required_writes": ["report.md"]})
        self.assertEqual(result["files_changed_total"], 23)
        self.assertEqual(result["error_kind"], "delivery_gap")
        self.assertTrue(result["needs_manual_review"])
        self.assertFalse(result["retryable"])
        self.assertRegex(result["worktree_commit_error"], "交付缺口.*report.md")
        self.assertNotIn("worktree_commit", result)
        self.assertEqual(result["worktree_delivery_paths"], [])
        self.assertEqual(git("rev-parse", "HEAD"), head)
        self.assertEqual(git("diff", "--cached", "--name-only"), "")
        self.assertTrue(all((sub / path).is_file() for path in files))
        self.assertEqual((sub / "report.md").read_bytes(), b"last edit without a matching file event")

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_delivery_required_directory_checks_uncapped_changes(self):
        root, sub, git = self.git_repo("required-directory")

        def edit():
            for number in range(300):
                (sub / f"{number}.txt").touch()
            (sub / "result").mkdir()
            (sub / "result/last.txt").write_bytes(b"external")

        result = self.delivery_job(root, git, edit, cwd=sub, scope=["."], reported=["result/last.txt"],
                                   routing={"required_writes": [str(sub / "result")]}, expected_status="failed")
        self.assertEqual(len(result["files_changed"]), 300)
        self.assertEqual(result["files_changed_total"], 301)
        self.assertIn("result/last.txt", result["worktree_commit_error"])
        self.assertNotIn("worktree_commit", result)

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_delivery_required_accepts_tracked_clean_and_ignored_outputs(self):
        root, sub, git = self.git_repo("required-outputs")
        paths = ["a.txt", "report.md", "proof.log"]

        def edit():
            for path in paths:
                (sub / path).write_bytes(b"done")
            os.utime(sub / "gone.txt", (100, 100))

        result = self.delivery_job(root, git, edit, cwd=sub, scope=["."], patches=paths,
                                   routing={"required_writes": [*paths, "gone.txt"]})
        self.assertEqual(result.get("worktree_commit"), git("rev-parse", "HEAD").strip())
        self.assertEqual(set(result["worktree_delivery_paths"]), {"sub/report.md", "sub/proof.log"})
        self.assertEqual(git("show", "HEAD:sub/a.txt"), "done")

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_delivery_gemini_truncated_evidence_copies_require_matching_bytes(self):
        root, sub, git = self.git_repo("agy-evidence")
        evidence = root.parent / (root.name + "-run") / "evidence"
        paths = [f"proof/{number}.txt" for number in range(22)]
        command = f"@'\nfrom pathlib import Path\nsrc=Path('{evidence.as_posix()}')\ndst=Path('proof')\n".ljust(512) + "…"

        def edit():
            (sub / "proof").mkdir()
            (sub / "pro").mkdir()
            (sub / "pro/peer.txt").write_bytes(b"peer")
            (evidence / "peer.txt").write_bytes(b"peer")
            for path in [*paths, "proof/other.txt", "proof/unreported.txt"]:
                (evidence / Path(path).name).write_bytes(b"copy")
                (sub / path).write_bytes(b"peer" if path == "proof/other.txt" else b"copy")

        result = self.delivery_job(root, git, edit, cwd=sub, gemini=True, scope=["proof/", "pro"], command=command,
                                   reported=[*paths, "proof/other.txt", "pro/peer.txt"])
        self.assertEqual(set(result["worktree_delivery_paths"]), {f"sub/{path}" for path in paths})
        self.assertEqual(git("ls-tree", "--name-only", "HEAD:sub/proof").splitlines(),
                         sorted(Path(path).name for path in paths))

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_delivery_review_foreign_commit_before_own_patch(self):
        root, sub, git = self.git_repo("foreign-before-patch")
        git("switch", "-qc", "job/case/1")
        foreign = None

        def edit():
            nonlocal foreign
            (sub / "a.txt").write_bytes(b"foreign")
            git("commit", "-qam", "another terminal")
            foreign = git("rev-parse", "HEAD").strip()
            (sub / "report.txt").write_bytes(b"ours")

        result = self.delivery_job(root, git, edit, cwd=sub, scope=["."], routing={"worktree_job_id": "job1"},
                                   patches=[{"path": "report.txt", "kind": "add"}])
        self.assertEqual(result["commands_run"], 0)
        self.assertNotIn("worktree_commit", result.keys())
        self.assertTrue(result.get("needs_manual_review"))
        self.assertEqual(result.get("worktree_head"), foreign)
        self.assertEqual(git("rev-parse", "HEAD").strip(), foreign)
        self.assertEqual((sub / "report.txt").read_bytes(), b"ours")

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_delivery_review_independent_history_needs_matching_writes_and_deletes(self):
        for action in ("modify", "delete", "same-path", "earlier-delete"):
            with self.subTest(action=action):
                root, sub, git = self.git_repo("foreign-" + action)
                git("switch", "-qc", "job/case/1")
                target = sub / "a.txt"

                def edit():
                    if action in ("delete", "earlier-delete"):
                        target.unlink()
                    else:
                        target.write_bytes(b"foreign")
                    git("commit", "-qam", "another terminal")
                    if action in ("same-path", "earlier-delete"):
                        target.write_bytes(b"ours")
                        git("add", "sub/a.txt")
                        git("commit", "-qm", "own change")

                patches = ["a.txt"] if action in ("same-path", "earlier-delete") else []
                result = self.delivery_job(root, git, edit, cwd=sub, scope=["a.txt"], patches=patches,
                                           command="cat a.txt", reported=["a.txt"], routing={"worktree_job_id": "job1"})
                self.assertNotIn("worktree_commit", result.keys())
                self.assertNotIn("worktree_commits", result.keys())
                self.assertTrue(result.get("needs_manual_review"))
                self.assertEqual(result.get("worktree_head"), git("rev-parse", "HEAD").strip())

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_delivery_review_independent_commits_include_ordered_history_and_runner_tip(self):
        for pending in (False, True):
            with self.subTest(pending=pending):
                root, sub, git = self.git_repo(f"owned-history-{pending}")
                git("switch", "-qc", "job/case/1")
                commits = []

                def edit():
                    (sub / "a.txt").write_bytes(b"first")
                    git("commit", "-qam", "first")
                    commits.append(git("rev-parse", "HEAD").strip())
                    (sub / "gone.txt").unlink()
                    git("commit", "-qam", "second")
                    commits.append(git("rev-parse", "HEAD").strip())
                    if pending:
                        (sub / "report.txt").write_bytes(b"last")

                patches = ["a.txt", {"path": "gone.txt", "kind": "delete"}]
                if pending:
                    patches.append({"path": "report.txt", "kind": "add"})
                result = self.delivery_job(root, git, edit, cwd=sub, scope=["a.txt", "gone.txt", "report.txt"],
                                           patches=patches, reported=["a.txt", "gone.txt"], routing={"worktree_job_id": "job1"})
                if pending:
                    commits.append(git("rev-parse", "HEAD").strip())
                self.assertEqual(result.get("worktree_commits"), commits)
                self.assertEqual(result.get("worktree_commit"), commits[-1])
                self.assertEqual(result.get("worktree_head"), commits[-1])
                self.assertEqual(git("status", "--porcelain"), "")

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_delivery_review_switch_at_final_reference_update(self):
        import codex_runner as runner

        root, sub, git = self.git_repo("switch-at-commit")
        git("switch", "-qc", "job/case/1")
        git("branch", "other")
        initial = git("rev-parse", "HEAD").strip()
        original = runner.git
        switched = False

        def switch_before_commit(directory, *argv, **options):
            nonlocal switched
            if not switched and (("commit" in argv and "--only" in argv) or "update-ref" in argv):
                git("switch", "-q", "other")
                switched = True
            return original(directory, *argv, **options)

        with mock.patch.object(runner, "git", side_effect=switch_before_commit):
            result = self.delivery_job(root, git, lambda: (sub / "a.txt").write_bytes(b"changed"),
                                       routing={"worktree_job_id": "job1"}, patches=["sub/a.txt"])
        self.assertTrue(switched)
        self.assertEqual(git("rev-parse", "other").strip(), initial)
        registered = git("rev-parse", "job/case/1").strip()
        if registered == initial:
            self.assertNotIn("worktree_commit", result.keys())
            self.assertTrue(result.get("needs_manual_review"))
            self.assertEqual((sub / "a.txt").read_bytes(), b"changed")
        else:
            self.assertEqual(result.get("worktree_commit"), registered)
            self.assertEqual(git("show", "job/case/1:sub/a.txt"), "changed")

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_delivery_review_branch_advance_at_final_reference_update(self):
        import codex_runner as runner

        root, sub, git = self.git_repo("advance-at-commit")
        git("switch", "-qc", "job/case/1")
        initial = git("rev-parse", "HEAD").strip()
        peer = git("commit-tree", "HEAD^{tree}", "-p", initial, "-m", "peer").strip()
        original = runner.git
        advanced = False

        def advance_before_commit(directory, *argv, **options):
            nonlocal advanced
            if not advanced and (("commit" in argv and "--only" in argv) or "update-ref" in argv):
                git("update-ref", "refs/heads/job/case/1", peer, initial)
                advanced = True
            return original(directory, *argv, **options)

        with mock.patch.object(runner, "git", side_effect=advance_before_commit):
            result = self.delivery_job(root, git, lambda: (sub / "a.txt").write_bytes(b"changed"),
                                       routing={"worktree_job_id": "job1"}, patches=["sub/a.txt"])
        self.assertTrue(advanced)
        self.assertEqual(git("rev-parse", "HEAD").strip(), peer)
        self.assertTrue(result.get("needs_manual_review"))
        self.assertNotIn("worktree_commit", result.keys())
        self.assertEqual((sub / "a.txt").read_bytes(), b"changed")

    def review_tracked_file(self, name, *, skipped=True):
        root, sub, git = self.git_repo(name)
        git("switch", "-qc", "job/case/1")
        path = "node_modules/a.txt" if skipped else "a.txt"
        if skipped:
            (sub / path).parent.mkdir()
            (sub / path).write_bytes(b"tracked")
            git("add", "-f", "sub/" + path)
            git("commit", "-qm", "tracked input")
        return root, sub, git, path

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_delivery_review_read_before_external_delete_in_skipped_directory(self):
        root, sub, git, path = self.review_tracked_file("skipped-read")
        head = git("rev-parse", "HEAD")

        def external_delete():
            subprocess.run([sys.executable, "-B", "-c", "import os, sys; os.unlink(sys.argv[1])", path],
                           cwd=sub, check=True)

        result = self.delivery_job(root, git, (sub / path).read_bytes, cwd=sub, scope=[path],
                                   command="cat " + path, reported=[path], after_patches=external_delete)
        self.assertEqual(result["commands_run"], 1)
        self.assertNotIn("worktree_commit", result.keys())
        self.assertEqual(git("rev-parse", "HEAD"), head)
        self.assertEqual(git("status", "--porcelain"), " D sub/" + path + "\n")

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_delivery_review_script_writes_use_path_or_report_with_a_time_window(self):
        for case in ("python-path", "python-report", "python-stage", "powershell", "git-options"):
            with self.subTest(case=case):
                root, sub, git, path = self.review_tracked_file("script-" + case, skipped=False)
                script = root / "build.py"
                script.write_text("from pathlib import Path\nPath('a.txt').write_bytes(b'produced')\n", encoding="utf-8")
                git("add", "build.py")
                git("commit", "-qm", "fixture")
                command = {"python-path": "python ../build.py a.txt", "python-report": "python ../build.py",
                           "python-stage": "python ../build.py a.txt && git add -- a.txt",
                           "powershell": "pwsh -NoProfile -Command \"Set-Content -Path a.txt -Value produced\"",
                           "git-options": "git -c core.autocrlf=false apply -"}[case]

                def edit():
                    if case.startswith("python"):
                        subprocess.run([sys.executable, *command.split(" && ")[0].split()[1:]], cwd=sub, check=True, capture_output=True)
                        if case == "python-stage":
                            git("add", "--", "sub/a.txt")
                    elif case == "git-options":
                        subprocess.run(command.split(), cwd=sub, input=b"--- a/sub/a.txt\n+++ b/sub/a.txt\n@@ -1 +1 @@\n-original\n+produced\n",
                                       check=True, capture_output=True)
                    else:
                        (sub / path).write_bytes(b"produced")

                result = self.delivery_job(root, git, edit, cwd=sub, scope=[path], command=command,
                                           reported=[path] if case in ("python-report", "git-options") else [])
                self.assertEqual(result.get("worktree_commit"), git("rev-parse", "HEAD").strip())
                self.assertEqual(git("show", "HEAD:sub/a.txt").strip(), "produced")

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_delivery_review_read_command_cannot_claim_a_concurrent_edit(self):
        for number, command in enumerate(("cat a.txt -", "cat a.txt > other.txt", "echo 'git rm a.txt'",
                                          "git -c color.ui=false diff -- a.txt", "pwsh -Command \"Get-Content a.txt\"",
                                          "python -c \"print(open('a.txt').read())\"", "git --no-pager ls-tree HEAD a.txt",
                                          "git apply --check a.txt", "sed -n 1p a.txt")):
            with self.subTest(command=command):
                root, sub, git, path = self.review_tracked_file(f"read-edit-{number}", skipped=False)
                head = git("rev-parse", "HEAD")
                result = self.delivery_job(root, git, lambda: (sub / path).write_bytes(b"external"),
                                           cwd=sub, scope=[path], command=command, reported=[path])
                self.assertNotIn("worktree_commit", result.keys())
                self.assertEqual(git("rev-parse", "HEAD"), head)
                self.assertEqual(git("status", "--porcelain"), " M sub/a.txt\n")

    @unittest.skipUnless(os.name == "posix" and shutil.which("git"), "POSIX atomic save")
    def test_delivery_review_shell_requires_matching_identity_time_and_evidence(self):
        import codex_runner as runner

        for case in ("replaced", "still-present", "late", "early", "unmentioned"):
            with self.subTest(case=case):
                root, sub, git, path = self.review_tracked_file("window-" + case, skipped=False)
                head = git("rev-parse", "HEAD")
                target = sub / path
                peer = root.parent / (case + ".txt")
                peer.write_bytes(b"external")
                command = {"still-present": "rm -f a.txt", "unmentioned": "python build.py"}.get(case, "python build.py a.txt")
                observe = runner.observe_command

                def capture(args, state, began, completed, text):
                    changed = target.stat().st_mtime_ns
                    if case == "early":
                        began, completed = changed + 10**9, changed + 2 * 10**9
                    elif case == "late":
                        began, completed = changed - 2 * 10**9, changed - 10**9
                    elif case == "replaced":
                        began, completed = changed - 10**9, changed + 10**9
                    observe(args, state, began, completed, text)

                def afterwards():
                    if case == "replaced":
                        peer.replace(target)
                    elif case == "still-present":
                        target.unlink()

                with mock.patch.object(runner, "observe_command", side_effect=capture):
                    result = self.delivery_job(root, git, lambda: target.write_bytes(b"produced"), cwd=sub, scope=["."],
                                               command=command, after_patches=afterwards,
                                               reported=[path] if case == "still-present" else [])
                self.assertNotIn("worktree_commit", result.keys())
                self.assertEqual(git("rev-parse", "HEAD"), head)

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_delivery_review_external_commit_in_skipped_directory(self):
        root, sub, git, path = self.review_tracked_file("skipped-commit")

        def external_commit():
            (sub / path).write_bytes(b"foreign")
            git("commit", "-qam", "another terminal")

        result = self.delivery_job(root, git, external_commit, cwd=sub, scope=[path])
        self.assertEqual(result["commands_run"], 0)
        self.assertNotIn("worktree_commit", result.keys())
        self.assertTrue(result.get("needs_manual_review"))
        self.assertEqual(result.get("worktree_head"), git("rev-parse", "HEAD").strip())

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_delivery_review_own_git_rm_in_skipped_and_normal_directories(self):
        for case in ("skipped", "normal", "git-options"):
            with self.subTest(case=case):
                root, sub, git, path = self.review_tracked_file(f"own-rm-{case}", skipped=case != "normal")
                head = git("rev-parse", "HEAD").strip()
                command = "git -c color.ui=false -C node_modules rm -q -- a.txt" if case == "git-options" else "git rm -q " + path

                def remove():
                    subprocess.run(command.split(), cwd=sub, check=True, capture_output=True)
                    self.assertEqual(git("status", "--porcelain"), "D  sub/" + path + "\n")

                result = self.delivery_job(root, git, remove, cwd=sub, scope=[path], command=command, reported=[path])
                self.assertEqual(result["commands_run"], 1)
                self.assertNotIn("worktree_commit_error", result.keys())
                self.assertEqual(result.get("worktree_commit"), git("rev-parse", "HEAD").strip())
                self.assertEqual(git("diff", "--name-status", head, "HEAD"), "D\tsub/" + path + "\n")
                self.assertEqual(git("status", "--porcelain"), "")
                self.assertEqual(result["files_changed"], [{"path": path, "change": "deleted"}])

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_delivery_7e12b5_requires_each_deleted_file_in_the_report(self):
        removed = ["proof/01.txt", "proof/02.txt", "proof/03.txt", "proof/05.txt"]
        kept = ["report.md", *[f"proof/output-{i}.txt" for i in range(10)]]
        commands = " && ".join(f'{tool} "{path}"' for tool, path in
                               zip(("rm", "del", "Remove-Item", "git rm --"), removed))
        for case in ("script", "omitted", "declared", "self-omitted", "self-declared"):
            with self.subTest(case=case):
                root, sub, git = self.git_repo("report-deletes-" + case)
                (sub / "proof").mkdir()
                for path in removed + kept[:5]:
                    (sub / path).write_bytes(b"previous job")
                git("add", "sub")
                git("commit", "-qm", "previous delivery")
                start = git("rev-parse", "HEAD").strip()
                heads = []

                def edit():
                    for path in removed:
                        (sub / path).unlink()
                    if case.startswith("self-"):
                        git("commit", "-qam", "remove evidence")
                    heads.append(git("rev-parse", "HEAD").strip())
                    for path in kept:
                        (sub / path).write_bytes(b"output")

                declared = case.endswith("declared")
                result = self.delivery_job(
                    root, git, edit, cwd=sub, scope=["proof", "report.md"], gemini=True,
                    routing={"worktree_job_id": "job", "required_writes": ["proof", "report.md"]},
                    reported=kept + (removed if declared else []),
                    command="python script.py" if case == "script" else commands,
                    expected_status="completed" if declared else "failed")
                self.assertEqual(result["files_changed_total"], 15)
                if declared:
                    self.assertEqual(result.get("worktree_commit"), git("rev-parse", "HEAD").strip())
                    self.assertEqual(set(git("diff", "--name-only", "--no-renames", start, "HEAD").splitlines()),
                                     {"sub/" + path for path in kept + removed})
                else:
                    self.assertEqual(git("rev-parse", "HEAD").strip(), heads[0])
                    self.assertEqual(git("diff", "--cached", "--name-only"), "")
                    self.assertNotIn("worktree_commit", result)
                    self.assertNotIn("worktree_commits", result)
                    self.assertTrue(result["needs_manual_review"])
                    self.assertIn("未声明", result["worktree_commit_error"])
                    for path in removed:
                        self.assertIn(path, result["worktree_commit_error"])

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_delivery_checks_deletions_in_each_claimed_commit(self):
        for case in ("private", "shared", "mixed", "declared"):
            with self.subTest(case=case):
                shared = case == "shared"
                declared = case == "declared"
                root, sub, git = self.git_repo("restore-" + case)
                git("switch", "-qc", "conv/fixture" if shared else "job/fixture")
                heads = []

                def edit():
                    (sub / "a.txt").unlink()
                    git("commit", "-qam", "remove")
                    heads.append(git("rev-parse", "HEAD").strip())
                    (sub / "a.txt").write_bytes(b"replacement")
                    git("add", "sub/a.txt")
                    if shared:
                        (root / "peer.txt").write_bytes(b"peer")
                        git("add", "peer.txt")
                    git("commit", "-qm", "restore")
                    heads.append(git("rev-parse", "HEAD").strip())
                    if case == "mixed":
                        (sub / "gone.txt").unlink()

                patches = [{"path": "a.txt", "kind": kind} for kind in ("delete", "add")]
                if case == "mixed":
                    patches.append({"path": "gone.txt", "kind": "delete"})
                result = self.delivery_job(
                    root, git, edit, cwd=sub, scope=["."], routing={} if shared else {"worktree_job_id": "job"},
                    patches=patches, reported=["report.txt"] if case == "mixed" else ["a.txt" if declared else "gone.txt"],
                    expected_status="completed" if declared else "failed")
                self.assertEqual(git("rev-parse", "HEAD").strip(), heads[-1])
                if declared:
                    self.assertEqual(result["worktree_commits"], heads)
                else:
                    self.assertEqual(result["error_kind"], "delivery_gap")
                    self.assertIn("sub/a.txt", result["worktree_commit_error"])
                    if case == "mixed":
                        self.assertIn("sub/gone.txt", result["worktree_commit_error"])
                    self.assertNotIn("worktree_commit", result)
                    self.assertNotIn("worktree_commits", result)

    @unittest.skipUnless(shutil.which("git") and os.access("/mnt/c/Windows/Temp", os.W_OK), "needs WSL on Windows")
    def test_delivery_case_only_rename_requires_the_old_git_name(self):
        for declared in (False, True):
            with self.subTest(declared=declared), tempfile.TemporaryDirectory(dir="/mnt/c/Windows/Temp") as directory:
                root, sub, git = self.git_repo(str(Path(directory) / "repo"))
                head = git("rev-parse", "HEAD")

                def edit():
                    git("mv", "sub/a.txt", "sub/temp.txt")
                    git("mv", "sub/temp.txt", "sub/A.txt")
                    (sub / "A.txt").write_bytes(b"renamed")
                    git("add", "sub/A.txt")

                result = self.delivery_job(
                    root, git, edit, scope=["sub"], routing={"worktree_job_id": "job", "required_writes": ["sub"]},
                    reported=["sub/A.txt", "sub/a.txt"] if declared else ["sub/A.txt"],
                    expected_status="completed" if declared else "failed")
                if declared:
                    self.assertEqual(result.get("worktree_commit"), git("rev-parse", "HEAD").strip())
                    self.assertEqual(set(git("diff", "--name-status", "--no-renames", "HEAD^", "HEAD").splitlines()),
                                     {"D\tsub/a.txt", "A\tsub/A.txt"})
                else:
                    self.assertEqual(git("rev-parse", "HEAD"), head)
                    self.assertIn("sub/a.txt", result["worktree_commit_error"])
                    self.assertEqual(result["error_kind"], "delivery_gap")

    @unittest.skipUnless(shutil.which("git") and os.access("/mnt/c/Windows/Temp", os.W_OK), "needs WSL on Windows")
    def test_delivery_ignores_invalid_report_paths_and_keeps_unambiguous_case(self):
        for declared in (False, True):
            with self.subTest(declared=declared), tempfile.TemporaryDirectory(dir="/mnt/c/Windows/Temp") as directory:
                root, sub, git = self.git_repo(str(Path(directory) / "repo"))
                reported = ["sub/\ud800~1/gone.txt"]
                if declared:
                    reported.append("sub/GONE.txt")
                result = self.delivery_job(root, git, (sub / "gone.txt").unlink, scope=["sub"], reported=reported,
                                           command="rm sub/gone.txt", expected_status="completed" if declared else "failed")
                if declared:
                    self.assertEqual(result.get("worktree_commit"), git("rev-parse", "HEAD").strip())
                else:
                    self.assertEqual(result["error_kind"], "delivery_gap")
                    self.assertIn("sub/gone.txt", result["worktree_commit_error"])
                    self.assertNotIn("worktree_commit", result)

    @unittest.skipUnless(shutil.which("git") and os.access("/mnt/c/Windows/Temp", os.W_OK), "needs WSL on Windows")
    def test_delivery_short_directory_report_requires_a_verifiable_parent(self):
        for live in (True, False):
            with self.subTest(live=live), tempfile.TemporaryDirectory(dir="/mnt/c/Windows/Temp") as directory:
                root, sub, git = self.git_repo(str(Path(directory) / "repo"))
                target = sub / "Meeting minutes archive" / "notes.txt"
                target.parent.mkdir()
                target.write_bytes(b"previous job")
                alias = sub / "MEETIN~1"
                if not alias.exists():
                    self.skipTest("8.3 short names unavailable")
                self.assertTrue(alias.samefile(target.parent))
                git("add", "sub")
                git("commit", "-qm", "input")
                head = git("rev-parse", "HEAD")

                def edit():
                    target.unlink()
                    if live:
                        self.assertTrue(alias.samefile(target.parent))
                    else:
                        target.parent.rmdir()
                        self.assertFalse(alias.exists())

                result = self.delivery_job(
                    root, git, edit, scope=["sub"], routing={"worktree_job_id": "job", "required_writes": ["sub"]},
                    reported=["sub/MEETIN~1/notes.txt"], command='rm "sub/Meeting minutes archive/notes.txt"',
                    expected_status="completed" if live else "failed")
                if live:
                    self.assertEqual(result.get("worktree_commit"), git("rev-parse", "HEAD").strip())
                    self.assertEqual(git("diff", "--name-status", "HEAD^", "HEAD"),
                                     "D\tsub/Meeting minutes archive/notes.txt\n")
                else:
                    self.assertEqual(git("rev-parse", "HEAD"), head)
                    self.assertEqual(result["error_kind"], "delivery_gap")
                    self.assertIn("sub/Meeting minutes archive/notes.txt", result["worktree_commit_error"])

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_delivery_reported_deletion_still_needs_ownership(self):
        for case in ("mention", "prior"):
            with self.subTest(case=case):
                root, sub, git = self.git_repo("delete-owner-" + case)
                head = git("rev-parse", "HEAD")
                target = sub / "gone.txt"
                if case == "prior":
                    target.write_bytes(b"uncommitted previous job")
                result = self.delivery_job(
                    root, git, target.unlink if case == "prior" else target.read_bytes, cwd=sub, scope=["gone.txt"],
                    gemini=True, routing={"worktree_job_id": "job", "required_writes": ["gone.txt"]},
                    reported=["gone.txt"], command="rm gone.txt" if case == "prior" else "cat gone.txt",
                    after_patches=target.unlink if case == "mention" else None,
                    expected_status="completed" if case == "prior" else "failed")
                self.assertEqual(result.get("manual_review_reason"),
                                 "preexisting_changes" if case == "prior" else "delivery_gap")
                self.assertNotIn("worktree_commit", result)
                self.assertEqual(git("rev-parse", "HEAD"), head)

    @unittest.skipUnless(os.name == "posix" and shutil.which("git"), "POSIX atomic save")
    def test_delivery_review_own_atomic_save_after_patch(self):
        import codex_runner as runner

        root, sub, git = self.git_repo("own-atomic-save")
        git("switch", "-qc", "job/case/1")
        target = sub / "a.txt"
        original = runner.observe_patch

        def record_save(args, state, change, observed):
            original(args, state, change, observed)
            previous = target.stat()
            command = "printf final > tmp && mv tmp a.txt"
            began = time.time_ns()
            subprocess.run(["sh", "-c", command], cwd=sub, check=True, capture_output=True)
            ended = time.time_ns()
            current = target.stat()
            self.assertFalse(os.path.samestat(previous, current))
            self.assertLessEqual(began, max(current.st_ctime_ns, current.st_mtime_ns))
            self.assertLessEqual(max(current.st_ctime_ns, current.st_mtime_ns), ended)
            state["commands"] = 1
            runner.observe_command(args, state, began, ended, command)

        with mock.patch.object(runner, "observe_patch", side_effect=record_save):
            result = self.delivery_job(root, git, lambda: target.write_bytes(b"patch"), cwd=sub,
                                       scope=["a.txt"], patches=["a.txt"])
        self.assertEqual(result["files_changed"], [{"path": "a.txt", "change": "modified"}])
        self.assertEqual(result.get("worktree_commit"), git("rev-parse", "HEAD").strip())
        self.assertEqual(git("show", "HEAD:sub/a.txt"), "final")
        self.assertEqual(git("status", "--porcelain"), "")

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_delivery_review_removed_parent_link_without_worktree_routing(self):
        root, sub, git = self.git_repo("removed-link-no-slot")
        external = root.parent / "external"
        external.mkdir()
        link = sub / "linked"
        path = "linked/note.txt"

        def edit():
            if os.name == "nt":
                subprocess.run(["cmd", "/c", "mklink", "/J", str(link), str(external)], check=True, capture_output=True)
            else:
                link.symlink_to(external, target_is_directory=True)
            (sub / path).write_bytes(b"patch")

        result = self.delivery_job(root, git, edit, cwd=sub, scope=["."], routing={"worktree_path": None},
                                   patches=[{"path": path, "kind": "add"}],
                                   after_patches=link.rmdir if os.name == "nt" else link.unlink)
        self.assertFalse(link.exists())
        self.assertEqual((external / "note.txt").read_bytes(), b"patch")
        self.assertEqual(result.get("out_of_scope"), [path])

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_delivery_rejects_changed_slot_base_before_start(self):
        root, sub, git = self.git_repo("changed-slot-base")
        git("switch", "-qc", "job/case/1")
        base = git("rev-parse", "HEAD").strip()
        git("commit", "--allow-empty", "-qm", "other job")
        result = self.delivery_job(root, git, lambda: (sub / "a.txt").write_bytes(b"changed"),
                                   routing={"worktree_base": base}, patches=["sub/a.txt"], expected_status="failed")
        self.assertEqual(result["attempts"], 0)
        self.assertTrue(result["needs_manual_review"])
        self.assertEqual((sub / "a.txt").read_bytes(), b"original\n")

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_delivery_requires_registered_branch_even_at_same_commit(self):
        import codex_runner as runner

        for when in ("before", "during", "detached", "staged"):
            with self.subTest(when=when):
                root, sub, git = self.git_repo("branch-" + when)
                git("switch", "-qc", "job/case/1")
                git("branch", "other")
                initial = git("rev-parse", "HEAD").strip()
                if when == "before":
                    git("switch", "-q", "other")

                def edit():
                    if when == "during":
                        git("switch", "-q", "other")
                    elif when == "detached":
                        git("switch", "-q", "--detach")
                    (sub / "a.txt").write_bytes(b"changed")

                actual = runner.git

                def switch_after_stage(directory, *argv, **options):
                    data = actual(directory, *argv, **options)
                    if when == "staged" and argv == ("write-tree",):
                        git("switch", "-q", "other")
                    return data

                with mock.patch.object(runner, "git", side_effect=switch_after_stage):
                    result = self.delivery_job(root, git, edit, routing={"worktree_branch": "job/case/1"},
                                               patches=["sub/a.txt"], expected_status="failed" if when == "before" else "completed")
                self.assertTrue(result.get("needs_manual_review"))
                self.assertIn("worktree_commit_error", result)
                self.assertNotIn("worktree_commit", result)
                for ref in ("HEAD", "other", "job/case/1"):
                    self.assertEqual(git("rev-parse", ref).strip(), initial)
                self.assertEqual((sub / "a.txt").read_bytes(), b"original\n" if when == "before" else b"changed")
                if when == "during":
                    self.assertEqual(git("diff", "--cached", "--name-only"), "")

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_delivery_ignore_rule_does_not_claim_existing_file(self):
        root, sub, git = self.git_repo("unignore")
        old = sub / "旧资料.log"
        old.write_bytes(b"original")
        result = self.delivery_job(root, git, lambda: (root / ".gitignore").write_bytes(b""),
                                   scope=[".gitignore", "sub"], patches=[".gitignore"])
        self.assertEqual([item["path"] for item in result["files_changed"]], [".gitignore"])
        self.assertEqual(git("diff", "--name-only", "HEAD^", "HEAD").splitlines(), [".gitignore"])
        self.assertEqual(old.read_bytes(), b"original")

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_delivery_rejects_self_commit_of_unmodified_unignored_input(self):
        root, sub, git = self.git_repo("unignore-self")
        (sub / "prior.log").write_bytes(b"original")

        def edit():
            (root / ".gitignore").write_bytes(b"")
            git("add", ".gitignore", "sub/prior.log")
            git("commit", "-qm", "unignore")

        result = self.delivery_job(root, git, edit, scope=[".gitignore", "sub"])
        self.assertNotIn("worktree_commit", result)
        self.assertEqual(result.get("manual_review_reason"), "preexisting_changes")
        self.assertEqual((sub / "prior.log").read_bytes(), b"original")

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_delivery_zero_commands_does_not_claim_snapshot_gap(self):
        root, sub, git = self.git_repo("snapshot-gap")
        original = git("rev-parse", "HEAD")
        result = self.delivery_job(root, git, lambda: None, cwd=sub, scope=["."],
                                   before_snapshot=lambda: (sub / "other.txt").write_bytes(b"other"))
        self.assertEqual((result["commands_run"], result["files_changed"]), (0, []))
        self.assertEqual(git("rev-parse", "HEAD"), original)
        self.assertNotIn("worktree_commit", result)
        self.assertEqual((sub / "other.txt").read_bytes(), b"other")

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_delivery_external_writer_during_gated_turn(self):
        for index, mode in enumerate(("gated_ok", "gated_patch", "gated_command", "gated_read")):
            with self.subTest(mode=mode):
                root, sub, git = self.git_repo(mode)
                head = git("rev-parse", "HEAD").strip()
                routing = {"worktree_path": str(root), "worktree_branch": git("branch", "--show-current").strip(), "worktree_base": head}
                prompt = json.dumps({"prompt": "fixture", "context": {**self.sample_context(), "routing": routing}})
                report = self.sample_report(files_changed=["mine.txt", "a.txt", "gone.txt"] if mode == "gated_patch" else [])
                job = self.invoke("--context-json", "--cwd", str(sub), "--sandbox", "workspace-write",
                                  "--scope", ".", "--no-diff", "--schema", str(RUNNER.parents[1] / "report.v2.schema.json"),
                                  command="start", mode=mode, prompt=prompt, env={"FAKE_REPORT_TEXT": json.dumps(report)})
                try:
                    self.wait_for(lambda: (self.state / f"ready-{index}").exists())
                    subprocess.run([sys.executable, "-B", "-c",
                                    "from pathlib import Path; Path('other.txt').write_text('other'); "
                                    "Path('other.log').write_text('ignored')"], cwd=sub, check=True)
                    if mode == "gated_patch":
                        (sub / "a.txt").write_text("later change")
                        (sub / "gone.txt").unlink()
                finally:
                    (self.state / f"release-{index}").touch()
                self.assertEqual(self.control("status", job["job_id"], "--wait", "30")["status"], "completed")
                result_path = Path(self.env["CODEX_RUNNER_HOME"]) / "jobs" / job["job_id"] / "result.json"
                result = json.loads(result_path.read_text("utf-8"))
                self.assertEqual(result["commands_run"], int(mode in ("gated_command", "gated_read")))
                self.assertEqual(result["files_changed_source"], "snapshot")
                tip = git("rev-parse", "HEAD").strip()
                if mode in ("gated_ok", "gated_read"):
                    self.assertEqual(tip, head)
                    self.assertNotIn("worktree_commit", result)
                else:
                    self.assertEqual(result.get("worktree_commit"), tip)
                    self.assertEqual(git("diff", "--name-only", head, tip).splitlines(), ["sub/mine.txt"])
                self.assertNotIn("sub/other.log", result.get("worktree_delivery_paths", []))
                self.assertEqual((sub / "other.txt").read_text(), "other")
                self.assertEqual((sub / "other.log").read_text(), "ignored")
                if mode == "gated_patch":
                    self.assertEqual((sub / "a.txt").read_text(), "later change")
                    self.assertFalse((sub / "gone.txt").exists())
                self.assertEqual(git("diff", "--cached", "--name-only"), "")

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_delivery_writable_parent_is_not_scope(self):
        for extra in (True, False):
            with self.subTest(extra=extra):
                root, sub, git = self.git_repo(f"writable-{extra}")
                artifacts = root / "artifacts"
                artifacts.mkdir()

                def edit():
                    (artifacts / "required.txt").write_bytes(b"needed")
                    if extra:
                        (artifacts / "extra.txt").write_bytes(b"other")

                result = self.delivery_job(root, git, edit, cwd=sub, scope=["../artifacts/required.txt"],
                                           writable=[artifacts], patches=["../artifacts/required.txt"])
                self.assertEqual(git("ls-files", "artifacts/extra.txt"), "")
                if extra:
                    self.assertIn("artifacts/extra.txt", result["unexpected_changes"])
                else:
                    self.assertEqual(git("ls-files", "artifacts/required.txt").strip(), "artifacts/required.txt")

    @unittest.skipUnless(shutil.which("git") and os.name != "nt", "needs git and symlinks")
    def test_delivery_does_not_follow_new_scope_symlink(self):
        root, _, git = self.git_repo("scope-link")

        def edit():
            (root / "link").symlink_to(root, target_is_directory=True)
            (root / "artifacts").mkdir()
            (root / "artifacts" / "extra.txt").write_bytes(b"extra")

        result = self.delivery_job(root, git, edit, scope=["link"])
        self.assertIn("artifacts/extra.txt", result["out_of_scope"])
        self.assertNotIn("worktree_commit", result)
        self.assertEqual(git("ls-files", "artifacts/extra.txt"), "")

    def delivery_merge(self, name):
        root, sub, git = self.git_repo(name)
        git("switch", "-qc", "trusted")
        (root / "from-main.txt").write_bytes(b"main")
        git("add", "from-main.txt")
        git("commit", "-qm", "main addition")
        source = git("rev-parse", "HEAD").strip()
        git("switch", "-qc", "job/delivery", "HEAD^")
        (sub / "a.txt").write_bytes(b"new")
        git("commit", "-qam", "job")
        return root, sub, git, {"worktree_trusted_merge_refs": [source], "auto_resolve": True,
                                "auto_resolve_source_commit": source}

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_delivery_trusted_merge_does_not_exempt_followup(self):
        root, sub, git, routing = self.delivery_merge("side-commit")

        def edit():
            git("merge", "--no-edit", "trusted")
            (root / "extra.txt").write_bytes(b"unexpected")
            git("add", "extra.txt")
            git("commit", "-qm", "extra")

        result = self.delivery_job(root, git, edit, cwd=sub, scope=["a.txt"], routing=routing)
        self.assertNotIn("worktree_commit", result)
        self.assertEqual(result["unexpected_changes"], ["extra.txt"])

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_delivery_merge_head_rechecks_index_and_cwd(self):
        root, sub, git, routing = self.delivery_merge("pending-merge")
        original = git("rev-parse", "HEAD")

        def edit():
            git("merge", "--no-commit", "trusted")
            (root / "extra.txt").write_bytes(b"unexpected")
            git("add", "extra.txt")

        result = self.delivery_job(root, git, edit, cwd=sub, routing=routing)
        self.assertEqual(git("rev-parse", "HEAD"), original)
        self.assertNotIn("worktree_commit", result)
        self.assertEqual(result["unexpected_changes"], ["extra.txt"])
        self.assertEqual(git("diff", "--cached", "--name-only").splitlines(), ["extra.txt", "from-main.txt"])

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_delivery_history_rejects_reverted_outside_addition(self):
        root, sub, git = self.git_repo("reverted-addition")

        def edit():
            (root / "old.dat").write_bytes(b"old")
            git("add", "old.dat")
            git("commit", "-qm", "extra")
            git("revert", "--no-edit", "HEAD")
            (sub / "a.txt").write_bytes(b"done")

        result = self.delivery_job(root, git, edit, scope=["sub"])
        self.assertNotIn("worktree_commit", result)
        self.assertEqual(result["unexpected_changes"], ["old.dat"])

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_delivery_untracked_edit_commits_only_changed_old_file(self):
        root, sub, git = self.git_repo("old-input")
        draft = sub / "旧稿.txt"
        draft.write_bytes(b"previous")
        for number in range(1354):
            (sub / f"old-{number}.txt").write_bytes(b"owner")
        result = self.delivery_job(root, git, lambda: draft.write_bytes(b"new"), cwd=sub, scope=["."], patches=["旧稿.txt"])
        self.assertIn("worktree_commit", result)
        self.assertEqual(git("diff", "--name-only", "-z", "HEAD^", "HEAD"), "sub/旧稿.txt\0")
        self.assertEqual(len(result["worktree_preserved_untracked"]), 1354)
        self.assertEqual(len(git("ls-files", "--others", "--exclude-standard").splitlines()), 1354)

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_delivery_input_executable_only_change_is_committed(self):
        root, sub, git = self.git_repo("input-mode")
        script = sub / "run.sh"
        script.write_bytes(b"echo ok\n")
        script.chmod(0o644)
        if script.stat().st_mode & 0o777 != 0o644 or git("config", "--get", "core.filemode").strip() != "true":
            self.skipTest("executable bits are not tracked")
        result = self.delivery_job(root, git, lambda: script.chmod(0o755), cwd=sub, scope=["."],
                                   routing={"worktree_repo": str(root.parent), "worktree_copy_paths": ["sub/run.sh"]},
                                   patches=["run.sh"])
        self.assertEqual([item["path"] for item in result["files_changed"]], ["run.sh"])
        self.assertTrue(git("ls-tree", "HEAD", "sub/run.sh").startswith("100755 "))

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_delivery_untracked_input_uses_content_and_file_identity(self):
        root, sub, git = self.git_repo("input-identity")
        home = root.parent / "original"
        (home / "sub").mkdir(parents=True)
        for name in ("touch.txt", "edit.txt", "replace.txt", "private.txt"):
            source = home / "sub" / name
            source.write_bytes(b"old")
            if name == "private.txt":
                shutil.copyfile(source, sub / name)
            else:
                os.link(source, sub / name)
        stamp = (sub / "touch.txt").stat().st_mtime_ns - 10_000_000_000
        for name in ("edit.txt", "replace.txt", "private.txt"):
            os.utime(sub / name, ns=(stamp, stamp))

        def edit():
            os.utime(sub / "touch.txt", ns=(stamp, stamp))
            (sub / "edit.txt").write_bytes(b"new")
            (sub / "private.txt").write_bytes(b"new")
            (sub / "temp").write_bytes(b"old")
            (sub / "temp").replace(sub / "replace.txt")
            for name in ("edit.txt", "replace.txt", "private.txt"):
                os.utime(sub / name, ns=(stamp, stamp))
            (sub / "added.txt").write_bytes(b"new")

        repo = home.as_posix()
        if os.name == "nt":
            repo = "/mnt/" + repo[0].lower() + repo[2:]
        result = self.delivery_job(root, git, edit, cwd=sub, scope=["."],
                                   routing={"worktree_repo": repo, "worktree_copy_paths": ["sub/private.txt"]},
                                   patches=["touch.txt", "edit.txt", "replace.txt", "private.txt", "added.txt"])
        self.assertEqual(result.get("worktree_commit"), git("rev-parse", "HEAD").strip())
        self.assertEqual(git("diff", "--name-only", "HEAD^", "HEAD").splitlines(),
                         ["sub/added.txt", "sub/edit.txt", "sub/private.txt", "sub/replace.txt"])
        self.assertEqual(git("show", "HEAD:sub/edit.txt"), "new")
        self.assertEqual(git("diff", "--cached", "--name-only"), "")
        self.assertEqual(result["worktree_preserved_untracked"], ["sub/touch.txt"])
        self.assertEqual((home / "sub/private.txt").read_bytes(), b"old")

    @unittest.skipUnless(shutil.which("git"), "needs git")
    @unittest.skipUnless(os.name == "nt", "Windows short paths")
    def test_delivery_windows_short_patch_commits_scoped_file_once(self):
        import ctypes
        import codex_runner

        root, sub, git = self.git_repo("long worktree name")
        short = ctypes.create_unicode_buffer(1024)
        self.assertTrue(ctypes.windll.kernel32.GetShortPathNameW(str(root), short, len(short)))
        if Path(short.value) == root:
            self.skipTest("8.3 short names unavailable")
        def edit():
            (sub / "a.txt").write_bytes(b"done")
            (sub / "result.log").write_bytes(b"evidence")

        files = ["a.txt", "result.log"]
        result = self.delivery_job(root, git, edit, cwd=sub, scope=files, routing={"worktree_path": short.value},
                                   patches=[str(Path(short.value) / "sub" / name) for name in files])
        self.assertEqual(result.get("worktree_commit"), git("rev-parse", "HEAD").strip())
        self.assertEqual(git("diff", "--name-only", "HEAD^", "HEAD"), "sub/a.txt\n")
        self.assertEqual(result["worktree_delivery_paths"], ["sub/result.log"])
        self.assertEqual(result["files_changed"], [{"path": "a.txt", "change": "modified"},
                                                   {"path": "result.log", "change": "added"}])
        self.assertEqual(codex_runner.out_of_scope_paths(result), [])

    def short_path(self, target):
        import ctypes
        buffer = ctypes.create_unicode_buffer(1024)
        self.assertTrue(ctypes.windll.kernel32.GetShortPathNameW(str(target), buffer, len(buffer)))
        if Path(buffer.value).name.lower() == target.name.lower():
            self.skipTest("8.3 short names unavailable")
        return Path(buffer.value)

    def invoke_delivery_patch(self, root, cwd, path, *, scope=".", action="update", reported=None):
        branch = subprocess.check_output(["git", "-C", str(root), "branch", "--show-current"], text=True).strip()
        route = {"worktree_path": str(root), "worktree_branch": branch}
        prompt = json.dumps({"prompt": "fixture", "context": {**self.sample_context(), "routing": route}})
        env = {"FAKE_PATCH": str(path), "FAKE_ACTION": action}
        schema = ()
        if action.startswith("delete"):
            schema = ("--schema", str(RUNNER.parents[1] / "report.v2.schema.json"))
            env["FAKE_REPORT_TEXT"] = json.dumps(self.sample_report(files_changed=[str(reported or path)]))
        return self.invoke("--context-json", "--cwd", str(cwd), "--sandbox", "workspace-write",
                           "--scope", scope, "--no-diff", *schema, command="start" if action.endswith("gated") else "run",
                           mode="delivery_patch", prompt=prompt, env=env)

    @unittest.skipUnless(os.name != "nt" and shutil.which("git") and os.access("/mnt/c/Windows/Temp", os.W_OK),
                         "needs WSL with a writable Windows volume")
    def test_delivery_wsl_short_patch_binds_only_unique_live_names(self):
        for case in ("update", "delete", "ambiguous"):
            with self.subTest(case=case), tempfile.TemporaryDirectory(dir="/mnt/c/Windows/Temp") as directory:
                root, sub, git = self.git_repo(str(Path(directory) / "repo"))
                target = sub / "Meeting minutes archive" / "Meeting notes original.txt"
                target.parent.mkdir()
                target.write_bytes(b"before")
                alias = sub / "MEETIN~1" / "MEETIN~1.TXT"
                if not alias.exists():
                    self.skipTest("8.3 short names unavailable")
                self.assertTrue(alias.samefile(target))
                if case == "ambiguous":
                    (target.parent / "peer.txt").hardlink_to(target)
                git("add", "sub")
                git("commit", "-qm", "input")
                head = git("rev-parse", "HEAD").strip()
                relative = target.relative_to(sub).as_posix()
                result = self.invoke_delivery_patch(root, sub, alias, scope=relative,
                                                    action="delete" if case == "delete" else "update")
                if case == "update":
                    self.assertEqual(result.get("worktree_commit"), git("rev-parse", "HEAD").strip())
                    self.assertEqual(git("diff", "--name-only", head, "HEAD"), "sub/" + relative + "\n")
                    self.assertEqual(result["out_of_scope"], [])
                else:
                    reason = "unresolved_short_delete" if case == "delete" else "unresolved_short_path"
                    self.assertTrue(result.get("needs_manual_review"))
                    self.assertEqual(result.get("manual_review_reason"), reason)
                    self.assertEqual(git("rev-parse", "HEAD").strip(), head)

    @unittest.skipUnless(os.name == "posix" and shutil.which("git"), "POSIX file identity")
    def test_delivery_posix_replacement_within_same_timestamp_is_not_ours(self):
        root, sub, git = self.git_repo("replacement")
        target = sub / "a.txt"
        peer = root.parent / "peer.txt"
        peer.write_bytes(b"external")
        head = git("rev-parse", "HEAD")
        with mock.patch("time.time_ns", return_value=time.time_ns() + 10**9):
            result = self.delivery_job(root, git, lambda: target.write_bytes(b"patch"), cwd=sub, scope=["a.txt"],
                                       patches=["a.txt"], after_patches=lambda: peer.replace(target))
        self.assertNotIn("worktree_commit", result)
        self.assertEqual(git("rev-parse", "HEAD"), head)
        self.assertEqual(target.read_bytes(), b"external")

    @unittest.skipUnless(os.name == "nt" and shutil.which("git"), "Windows short paths")
    def test_delivery_short_name_reuse_after_event_does_not_claim_replacement(self):
        self.check_replaced_short_file("Meeting notes peer.txt")

    @unittest.skipUnless(os.name == "nt" and shutil.which("git"), "Windows short paths")
    def test_delivery_short_name_replacement_at_same_long_path_is_not_ours(self):
        self.check_replaced_short_file("Meeting notes original.txt")

    def check_replaced_short_file(self, replacement_name):
        root, sub, git = self.git_repo("reuse")
        original = sub / "Meeting notes original.txt"
        original.write_bytes(b"before")
        alias = self.short_path(original)
        replacement = root.parent / replacement_name
        replacement.write_bytes(b"external")
        head = git("rev-parse", "HEAD")
        job = self.invoke_delivery_patch(root, sub, alias, action="gated")
        directory = Path(self.env["CODEX_RUNNER_HOME"]) / "jobs" / job["job_id"]
        events = directory / "events.jsonl"
        try:
            self.wait_for(lambda: events.exists() and b'"runner_observed_ns"' in events.read_bytes())
            self.assertEqual(original.read_bytes(), b"patch")
            original.rename(root.parent / "moved-original.txt")
            moved = replacement.rename(sub / replacement.name)
            self.assertEqual(self.short_path(moved), alias)
        finally:
            (self.state / "release").touch()
        self.control("status", job["job_id"], "--wait", "30")
        result = json.loads((directory / "result.json").read_text("utf-8"))
        self.assertEqual((git("rev-parse", "HEAD"), result.get("worktree_commit"), result.get("worktree_delivery_paths")),
                         (head, None, []))
        self.assertEqual(moved.read_bytes(), b"external")

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_delivery_directory_link_is_a_leaf_and_target_is_out_of_scope(self):
        import codex_runner as runner
        root, sub, git = self.git_repo("directory-link")
        external = root.parent / "external"
        external.mkdir()
        link = sub / "linked"
        if os.name == "nt":
            subprocess.run(["cmd", "/c", "mklink", "/J", str(link), str(external)], check=True, capture_output=True)
        else:
            link.symlink_to(external, target_is_directory=True)
        head = git("rev-parse", "HEAD")
        result = self.invoke_delivery_patch(root, sub, "linked/new.log")
        self.assertEqual((result.get("worktree_delivery_paths"), result.get("out_of_scope")), ([], ["linked/new.log"]))
        self.assertEqual(git("rev-parse", "HEAD"), head)
        self.assertEqual((external / "new.log").read_bytes(), b"patch")
        for scope in (None, [str(link)], [str(link / "new.log")]):
            with self.subTest(scope=scope):
                self.assertEqual(set(runner.snapshot(str(sub), scope=scope)) & {"linked", "linked/new.log"}, {"linked"})

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_delivery_removed_parent_link_still_reports_escape(self):
        root, sub, git = self.git_repo("removed-link")
        external = root.parent / "external"
        (external / "inner").mkdir(parents=True)
        link = sub / "linked"
        if os.name == "nt":
            subprocess.run(["cmd", "/c", "mklink", "/J", str(link), str(external)], check=True, capture_output=True)
        else:
            link.symlink_to(external, target_is_directory=True)
        path = "linked/inner/new.log"
        result = self.delivery_job(root, git, lambda: (sub / path).write_bytes(b"patch"), cwd=sub, scope=["."],
                                   patches=[path], after_patches=link.rmdir if os.name == "nt" else link.unlink)
        self.assertEqual(result["out_of_scope"], [path])
        self.assertEqual(result["worktree_delivery_paths"], [])
        self.assertNotIn("worktree_commit", result)
        self.assertEqual((external / "inner" / "new.log").read_bytes(), b"patch")

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_delivery_tracked_changes_in_snapshot_skip_require_ownership(self):
        for case in ("delete", "command", "unknown"):
            with self.subTest(case=case):
                root, sub, git = self.git_repo("skipped-" + case)
                path = "node_modules/normal.txt"
                target = sub / path
                target.parent.mkdir()
                target.write_bytes(b"tracked")
                git("add", "-f", "sub/" + path)
                git("commit", "-qm", "input")
                head = git("rev-parse", "HEAD").strip()
                (target.parent / "old.txt").write_bytes(b"owner")
                if case == "delete":
                    result = self.invoke_delivery_patch(root, sub, path, scope=path, action="delete")
                elif case == "command":
                    result = self.delivery_job(root, git, lambda: target.write_bytes(b"new"), cwd=sub,
                                               scope=["node_modules"], command="echo new > " + path)
                else:
                    result = self.delivery_job(root, git, target.unlink, cwd=sub, scope=[path], reported=[path])
                if case != "unknown":
                    self.assertEqual(result.get("worktree_commit"), git("rev-parse", "HEAD").strip())
                    self.assertEqual(git("diff", "--name-only", head, "HEAD"), "sub/" + path + "\n")
                    kind = "deleted" if case == "delete" else "modified"
                    self.assertEqual(result["files_changed"], [{"path": path, "change": kind}])
                else:
                    self.assertTrue(result.get("needs_manual_review"))
                    self.assertEqual(git("rev-parse", "HEAD").strip(), head)
                    self.assertEqual(git("diff", "--name-only"), "sub/" + path + "\n")

    @unittest.skipUnless(os.name == "nt" and shutil.which("git"), "Windows short paths")
    def test_delivery_long_delete_with_tilde_digit_is_not_a_short_name(self):
        root, sub, git = self.git_repo("tilde")
        target = sub / "Meeting notes~1.txt"
        target.write_bytes(b"before")
        git("add", "sub")
        git("commit", "-qm", "input")
        result = self.invoke_delivery_patch(root, sub, target.name, action="delete")
        self.assertEqual((result["status"], result.get("error_kind")), ("completed", None))
        self.assertEqual(result.get("worktree_commit"), git("rev-parse", "HEAD").strip())
        self.assertEqual(git("diff", "--name-only", "HEAD^", "HEAD").splitlines(), ["sub/" + target.name])

    @unittest.skipUnless(os.name == "nt" and shutil.which("git"), "Windows short paths")
    def test_delivery_short_delete_reused_before_event_requires_review(self):
        root, sub, git = self.git_repo("reuse-delete")
        original = sub / "Meeting notes original.txt"
        original.write_bytes(b"before")
        alias = self.short_path(original)
        git("add", "sub")
        git("commit", "-qm", "input")
        head = git("rev-parse", "HEAD")
        replacement = root.parent / "Meeting notes peer.txt"
        replacement.write_bytes(b"external")
        job = self.invoke_delivery_patch(root, sub, alias, action="delete_gated")
        try:
            self.wait_for(lambda: (self.state / "ready").exists())
            moved = original.rename(root.parent / "moved.txt")
            peer = replacement.rename(sub / replacement.name)
            self.assertEqual(self.short_path(peer), alias)
        finally:
            (self.state / "release").touch()
        self.control("status", job["job_id"], "--wait", "30")
        directory = Path(self.env["CODEX_RUNNER_HOME"]) / "jobs" / job["job_id"]
        result = json.loads((directory / "result.json").read_text("utf-8"))
        self.assertFalse(peer.exists())
        self.assertEqual(moved.read_bytes(), b"before")
        self.assertEqual((result["status"], result.get("manual_review_reason")), ("failed", "unresolved_short_delete"))
        self.assertTrue(result["needs_manual_review"])
        self.assertEqual((git("rev-parse", "HEAD"), result.get("worktree_commit")), (head, None))
        self.assertEqual(git("diff", "--name-only").splitlines(), ["sub/" + original.name])

    @unittest.skipUnless(os.name == "nt" and shutil.which("git"), "Windows short paths")
    def test_delivery_short_delete_uses_baseline_for_missing_file_and_parent(self):
        for action in ("delete", "delete_parent"):
            with self.subTest(action=action):
                root, sub, git = self.git_repo(action)
                directory = sub / "Meeting minutes archive"
                directory.mkdir()
                target = directory / "Meeting notes original.txt"
                target.write_bytes(b"old")
                git("add", "sub")
                git("commit", "-qm", "input")
                alias = self.short_path(target)
                result = self.invoke_delivery_patch(root, sub, alias, action=action, reported=target)
                self.assertEqual(result.get("worktree_commit"), git("rev-parse", "HEAD").strip())
                self.assertEqual(git("diff", "--name-only", "HEAD^", "HEAD").splitlines(),
                                 [target.relative_to(root).as_posix()])
                self.assertEqual(result.get("out_of_scope"), [])
                self.assertFalse(result.get("needs_manual_review"))

    @unittest.skipUnless(os.name == "nt" and shutil.which("git"), "Windows short paths")
    def test_delivery_unmapped_short_delete_blocks_instead_of_silent_success(self):
        root, sub, git = self.git_repo("unmapped")
        skipped = sub / "node_modules"
        skipped.mkdir()
        target = skipped / "Previously tracked long name.txt"
        target.write_bytes(b"old")
        git("add", "-f", "sub/node_modules")
        git("commit", "-qm", "input")
        head = git("rev-parse", "HEAD")
        result = self.invoke_delivery_patch(root, sub, self.short_path(target), action="delete")
        self.assertEqual((result["status"], result.get("manual_review_reason")), ("failed", "unresolved_short_delete"))
        self.assertTrue(result["needs_manual_review"])
        self.assertIn("短名", result["worktree_commit_error"])
        self.assertEqual(git("rev-parse", "HEAD"), head)
        self.assertIn("Previously tracked long name.txt", git("diff", "--name-only"))

    @unittest.skipUnless(os.name == "nt" and shutil.which("git"), "Windows short paths")
    def test_delivery_short_mixed_case_scope_counts_file_once(self):
        import codex_runner as runner
        root, sub, git = self.git_repo("mixed case directory")
        target = sub / "Mixed.Txt"
        target.write_bytes(b"before")
        git("add", "sub")
        git("commit", "-qm", "input")
        with mock.patch.object(runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])):
            runner.remember_too_big(str(sub))
        result = self.invoke_delivery_patch(root, sub, self.short_path(root) / "sub" / "MIXED.TXT", scope=target.name)
        self.assertEqual(result["files_changed"], [{"path": "Mixed.Txt", "change": "modified"}])
        self.assertEqual(result["files_changed_total"], 1)
        self.assertEqual(git("diff", "--name-only", "HEAD^", "HEAD"), "sub/Mixed.Txt\n")
        self.assertEqual(result["out_of_scope"], [])

    @unittest.skipUnless(os.name == "nt", "Windows case-insensitive paths")
    def test_delivery_short_case_variants_match_shell_and_event_only_once(self):
        import codex_runner as runner
        # This test is about case variants; expand an 8.3 temp dir (CI's RUNNER~1) to its long name first.
        cwd = Path(os.path.realpath(self.cwd))
        target = cwd / "Mixed.Txt"
        began = time.time_ns()
        target.write_bytes(b"content")
        state = {}
        args = SimpleNamespace(cwd=str(cwd), scope=["Mixed.Txt"])
        runner.observe_command(args, state, began, time.time_ns(), "echo content > MIXED.TXT")
        delivery = {"patches": {}, "commands": state["command_evidence"]}
        result = runner.files_changed(str(cwd), None, [("Mixed.Txt", "add"), ("MIXED.TXT", "update")],
                                      delivery=delivery)
        self.assertEqual(result["files_changed"], [{"path": "Mixed.Txt", "change": "add"}])
        self.assertEqual(delivery["changed"], {runner.normalized_path(target.resolve())})

    @unittest.skipUnless(os.name == "nt" and shutil.which("git"), "Windows short paths")
    def test_delivery_short_worktree_root_includes_authorized_sibling(self):
        root, sub, git = self.git_repo("long sibling worktree name")
        (root / "artifacts").mkdir()
        path = "../artifacts/result.log"
        for top in (root, self.short_path(root)):
            with self.subTest(top=top):
                result = self.invoke_delivery_patch(top, sub, path, scope=path)
                self.assertEqual(result["worktree_delivery_paths"], ["artifacts/result.log"])
                self.assertEqual(result["out_of_scope"], [])
                self.assertEqual((sub / path).read_bytes(), b"patch")
                (sub / path).unlink()

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_delivery_clean_trusted_merge_keeps_main_additions(self):
        root, sub, git, routing = self.delivery_merge("trusted-main")
        result = self.delivery_job(root, git, lambda: git("merge", "--no-commit", "trusted"), cwd=sub, routing=routing)
        self.assertEqual(result.get("worktree_commit"), git("rev-parse", "HEAD").strip())
        self.assertEqual(git("show", "HEAD:from-main.txt"), "main")
        self.assertEqual(len(git("rev-list", "--parents", "-1", "HEAD").split()), 3)
        self.assertFalse((root / ".git" / "MERGE_HEAD").exists())
        self.assertFalse((root / ".git" / "MERGE_MSG").exists())
        self.assertEqual(git("status", "--porcelain"), "")

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_delivery_review_merge_cleanup_failure_reports_updated_branch(self):
        import codex_runner as runner

        root, sub, git, routing = self.delivery_merge("cleanup-failure")
        initial = git("rev-parse", "HEAD").strip()
        original = runner.git

        def fail_cleanup(directory, *argv, **options):
            if argv == ("merge", "--quit"):
                raise ValueError("cleanup interrupted")
            return original(directory, *argv, **options)

        with mock.patch.object(runner, "git", side_effect=fail_cleanup):
            result = self.delivery_job(root, git, lambda: git("merge", "--no-commit", "trusted"), cwd=sub, routing=routing)
        self.assertEqual(git("rev-parse", "HEAD^1").strip(), initial)
        self.assertEqual(result.get("worktree_head"), git("rev-parse", "HEAD").strip())
        self.assertTrue(result.get("needs_manual_review"))
        self.assertNotIn("worktree_commit", result.keys())
        self.assertNotIn("未自动提交", result["worktree_commit_error"])
        self.assertTrue((root / ".git" / "MERGE_HEAD").is_file())

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_delivery_shared_writer_does_not_claim_peer_commit(self):
        root, sub, git = self.git_repo("shared-peer")
        git("switch", "-qc", "conv/shared")

        def edit():
            (root / "peer.txt").write_bytes(b"peer")
            git("add", "peer.txt")
            git("commit", "-qm", "peer")

        result = self.delivery_job(root, git, edit, routing={"worktree_branch": "conv/shared"},
                                   scope=["sub"], cwd=sub)
        self.assertNotIn("worktree_commit", result)
        self.assertNotIn("worktree_commit_error", result)
        self.assertEqual(git("show", "HEAD:peer.txt"), "peer")

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_delivery_shared_writer_reports_own_commits_before_concurrent_tip(self):
        root, sub, git = self.git_repo("shared-commits")
        git("switch", "-qc", "conv/shared")
        ours = []

        def edit():
            for number in range(2):
                (sub / "a.txt").write_bytes(str(number).encode())
                git("commit", "-qam", "same subject")
                ours.append(git("rev-parse", "HEAD").strip())
            (root / "peer.txt").write_bytes(b"other")
            git("add", "peer.txt")
            git("commit", "-qm", "same subject")

        result = self.delivery_job(root, git, edit, routing={"worktree_branch": "conv/shared"},
                                   scope=["a.txt"], cwd=sub, patches=["a.txt"])
        self.assertEqual(result.get("worktree_commit"), ours[-1])
        self.assertEqual(result["worktree_commits"], ours)
        self.assertEqual(result["worktree_head"], git("rev-parse", "HEAD").strip())

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_delivery_shared_tip_advance_after_auto_commit_is_not_ours(self):
        import codex_runner as runner

        root, sub, git = self.git_repo("shared-after")
        git("switch", "-qc", "conv/shared")
        actual = runner.git
        ours = []

        def after_commit(directory, *argv, **options):
            data = actual(directory, *argv, **options)
            if "commit" in argv or "update-ref" in argv:
                ours.append(git("rev-parse", "HEAD").strip())
                (root / "peer.txt").write_bytes(b"peer")
                git("add", "peer.txt")
                git("commit", "-qm", "peer")
            return data

        with mock.patch.object(runner, "git", side_effect=after_commit):
            result = self.delivery_job(root, git, lambda: (sub / "a.txt").write_bytes(b"changed"),
                                       routing={"worktree_branch": "conv/shared"}, cwd=sub, scope=["a.txt"], patches=["a.txt"])
        self.assertEqual(len(ours), 1)
        self.assertEqual(result.get("worktree_commit"), ours[0])
        self.assertEqual(result["worktree_commits"], ours)
        self.assertEqual(result["worktree_head"], git("rev-parse", "HEAD").strip())

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_delivery_withholds_ignored_output_on_timeout_or_manual_review(self):
        for case in ("timeout", "review", "success"):
            with self.subTest(case=case):
                root, sub, git = self.git_repo("ignored-" + case)
                if case == "review":
                    (sub / "a.txt").write_bytes(b"prior")
                    git("add", "sub/a.txt")
                target = sub / "result.log"
                result = self.delivery_job(root, git, lambda: target.write_bytes(b"incomplete"), scope=["sub/result.log"],
                                           patches=[{"path": "sub/result.log", "kind": "add"}],
                                           expected_status="failed" if case == "timeout" else "completed",
                                           failure="timeout" if case == "timeout" else None)
                if case == "timeout":
                    self.assertEqual(result["error_kind"], "timeout")
                if case == "review":
                    self.assertTrue(result.get("needs_manual_review"))
                self.assertEqual(target.read_bytes(), b"incomplete")
                self.assertIn("sub/result.log", [entry["path"] for entry in result["files_changed"]])
                self.assertEqual(result.get("worktree_delivery_paths", []), ["sub/result.log"] if case == "success" else [])

    def test_delivery_withholds_stale_paths_on_publish_and_status(self):
        import codex_runner as runner

        for index, state in enumerate(({"status": "cancelled"}, {"status": "failed", "error_kind": "timeout"},
                                       {"status": "completed", "needs_manual_review": True},
                                       {"status": "completed", "worktree_commit_error": "conflict"})):
            with self.subTest(state=state):
                value = {**state, "worktree_delivery_paths": ["result.log"]}
                directory = self.stored_job(f"stale-{index}", value)
                with mock.patch.object(runner, "HOME", directory.parent.parent):
                    status = runner.job_status(directory.name)
                    runner.write_result(directory, value)
                saved = json.loads((directory / "result.json").read_text("utf-8"))
                self.assertFalse(status.get("worktree_delivery_paths"))
                self.assertFalse(saved.get("worktree_delivery_paths"))

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_delivery_ignored_outputs_require_new_in_scope_snapshot_evidence(self):
        root, sub, git = self.git_repo("ignored-outputs")
        (sub / "draft.log").write_bytes(b"owner")

        def edit():
            (sub / "draft.log").write_bytes(b"edited")
            (sub / "result.log").write_bytes(b"ours")
            (root / "other.log").write_bytes(b"other")

        result = self.delivery_job(root, git, edit, scope=["sub"], patches=["sub/draft.log", "sub/result.log", "other.log"])
        self.assertEqual(result.get("worktree_delivery_paths"), ["sub/result.log"])
        self.assertNotIn("worktree_commit", result)

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_delivery_full_manifest_and_bounded_violation_count(self):
        for inside in (False, True):
            with self.subTest(inside=inside):
                root, sub, git = self.git_repo(f"large-{inside}")

                def edit():
                    for number in range(1354):
                        (sub / f"report-{number}").write_bytes(b"output")

                result = self.delivery_job(root, git, edit, scope=["sub" if inside else "other"],
                                           patches=[f"sub/report-{number}" for number in range(1354)])
                self.assertEqual(len(result["files_changed"]), 300)
                if inside:
                    self.assertEqual(len(git("diff", "--name-only", "HEAD^", "HEAD").splitlines()), 1354)
                else:
                    self.assertEqual(result.get("unexpected_changes_total"), 1354)
                    self.assertEqual(len(result["unexpected_changes"]), 50)
                    self.assertIn("1354", result["worktree_commit_error"])

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_completed_write_job_commits_in_its_conversation_worktree_but_not_over_conflict_markers(self):
        root, _, git = self.git_repo("convwt")
        worktree = Path(self.tmp.name).resolve() / "convwt-space" / "w"
        git("worktree", "add", "-q", "-b", "conv/w", str(worktree))
        in_tree = lambda *argv: subprocess.run(["git", "-C", str(worktree), "-c", "user.name=t", "-c", "user.email=t@t", *argv],
                                               check=True, capture_output=True, text=True).stdout
        prompt = json.dumps({"prompt": "Write a file", "context": {"owner": "S1", "task": "Write new.txt for the report",
            "acceptance": ["write it"], "write": True, "routing": {"worktree_path": str(worktree), "worktree_branch": "conv/w"}}})
        args = ("--context-json", "--cwd", str(worktree / "sub"), "--sandbox", "workspace-write")
        result = self.invoke(*args, mode="write_file", prompt=prompt)
        self.assertEqual(result["status"], "completed", result)
        self.assertEqual(result["worktree_commit"], in_tree("rev-parse", "HEAD").strip())
        self.assertEqual(in_tree("show", "--name-only", "--format=%s", "HEAD").split(),
                         [Path(result["log_dir"]).name + ":", "Write", "new.txt", "for", "the", "report", "sub/new.txt"])
        self.assertEqual(in_tree("status", "--porcelain"), "")
        # A conflict left for resolution is not committed while its markers remain, and is once they are gone.
        (root / "sub" / "a.txt").write_bytes(b"main side\n")
        git("commit", "-qam", "main side")
        (worktree / "sub" / "a.txt").write_bytes(b"conversation side\n")
        in_tree("commit", "-qam", "conversation side")
        main = git("rev-parse", "--abbrev-ref", "HEAD").strip()
        subprocess.run(["git", "-C", str(worktree), "-c", "user.name=t", "-c", "user.email=t@t", "merge", "--no-ff", "--no-commit", main],
                       capture_output=True)
        refused = self.invoke(*args, mode="write_file", prompt=prompt)
        self.assertEqual(refused["status"], "completed", refused)
        self.assertIn("conflict markers remain in sub/a.txt", refused["worktree_commit_error"])
        self.assertNotIn("worktree_commit", refused)
        (worktree / "sub" / "a.txt").write_bytes(b"both sides\n")
        resolved = self.invoke(*args, mode="write_file", prompt=prompt)
        self.assertEqual(len(in_tree("rev-list", "--parents", "-n", "1", resolved["worktree_commit"]).split()), 3)

    def test_wsl_git_variables_follow_a_worktree_that_windows_git_created(self):
        import codex_runner
        worktree = Path(self.tmp.name).resolve() / "wt-from-windows"
        (worktree / "deep").mkdir(parents=True)
        (worktree / ".git").write_text("gitdir: C:/Users/me/repo/.git/worktrees/w\n", "utf-8")
        expected = {} if codex_runner.IS_WIN else {"GIT_DIR": "/mnt/c/Users/me/repo/.git/worktrees/w", "GIT_WORK_TREE": str(worktree)}
        self.assertEqual(codex_runner.linked_worktree_git_env(str(worktree / "deep")), expected)
        with mock.patch.object(codex_runner.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, b"", b"")) as run:
            codex_runner.git(str(worktree / "deep"), "status", deadline=time.monotonic() + 5)
        self.assertEqual({key: run.call_args.kwargs["env"].get(key) for key in expected}, expected)
        if not codex_runner.IS_WIN:
            listed = lambda p: str(p).endswith("/worktrees/w/conversation-links.exclude")
            with mock.patch.object(codex_runner.os.path, "isfile", side_effect=listed):
                self.assertEqual(codex_runner.linked_worktree_git_env(str(worktree)), {**expected, "GIT_CONFIG_COUNT": "1",
                    "GIT_CONFIG_KEY_0": "core.excludesFile", "GIT_CONFIG_VALUE_0": expected["GIT_DIR"] + "/conversation-links.exclude"})
        (worktree / ".git").write_text("gitdir: ../repo/.git/worktrees/w\n", "utf-8")
        self.assertEqual(codex_runner.linked_worktree_git_env(str(worktree)), {})

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_host_verification_ignores_the_sqlite_index_a_reader_rewrites(self):
        prompt = json.dumps({"prompt": "Run a host check", "context": {"owner": "S1", "task": "Verify the source",
            "acceptance": ["run the check"], "write": False, "verification_of": "SOURCE"}})
        for mode, expected in (("sqlite_read", ("completed", None)), ("sqlite_write", ("failed", ["sub/data.db"]))):
            with self.subTest(mode=mode):
                _, project, _ = self.git_repo(f"verification-{mode}")
                (project / "data.db").write_bytes(b"SQLite format 3\0\x02\x02")
                (project / "data.db-shm").write_bytes(b"index\n")
                self.stored_job("SOURCE", {"status": "completed", "files_changed": [{"path": "data.db"}, {"path": "data.db-shm"}]},
                                cwd=str(project), scope=[])
                try:
                    result = self.invoke("--context-json", "--cwd", str(project), "--sandbox", "danger-full-access",
                                         mode=mode, prompt=prompt)
                    self.assertEqual((result["status"], result.get("verification_changed_paths")), expected, result)
                finally:
                    shutil.rmtree(Path(self.env["CODEX_RUNNER_HOME"]) / "jobs" / "SOURCE")

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_verification_digest_keeps_the_scoped_check_when_the_whole_status_times_out(self):
        import codex_runner
        _, project, _ = self.git_repo("digest-whole-timeout")
        (project / "a.txt").write_bytes(b"dirty\n")
        real = codex_runner.git

        def slow(cwd, *argv, **options):
            if "status" in argv and "--literal-pathspecs" not in argv:
                raise subprocess.TimeoutExpired(argv, 0)
            return real(cwd, *argv, **options)

        paths = [str(project / "a.txt")]
        with mock.patch.object(codex_runner, "git", slow):
            whole, scoped, _ = codex_runner.verification_git_digest(str(project), paths)
        normal_whole, normal_scoped, _ = codex_runner.verification_git_digest(str(project), paths)
        self.assertIsNone(whole)
        self.assertIsNotNone(normal_whole)
        self.assertEqual(scoped, normal_scoped)
        self.assertIn(b"sub/a.txt", scoped[1])

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_verification_digest_can_skip_the_whole_status(self):
        import codex_runner
        _, project, _ = self.git_repo("digest-whole-skip")
        (project / "a.txt").write_bytes(b"dirty\n")
        real = codex_runner.git

        def no_whole(cwd, *argv, **options):
            if "status" in argv and "--literal-pathspecs" not in argv:
                raise AssertionError("whole-repository status ran")
            return real(cwd, *argv, **options)

        paths = [str(project / "a.txt")]
        with mock.patch.object(codex_runner, "git", no_whole):
            whole, scoped, _ = codex_runner.verification_git_digest(str(project), paths, whole=False)
        self.assertIsNone(whole)
        self.assertEqual(scoped, codex_runner.verification_git_digest(str(project), paths)[1])

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_host_verification_skips_a_whole_status_known_to_time_out(self):
        import codex_runner
        prompt = json.dumps({"prompt": "Run a host check", "context": {"owner": "S1", "task": "Verify the source",
            "acceptance": ["run the check"], "write": False, "verification_of": "SOURCE"}})
        home = Path(self.env["CODEX_RUNNER_HOME"])
        home.mkdir(parents=True, exist_ok=True)
        for known_slow in (False, True):
            with self.subTest(known_slow=known_slow):
                _, project, _ = self.git_repo(f"verification-whole-{known_slow}")
                key = codex_runner.WHOLE_TOO_SLOW + codex_runner.tree_key(str(project))
                (home / codex_runner.TOO_BIG_FILE).write_text(json.dumps({key: time.time()} if known_slow else {}))
                self.stored_job("SOURCE", {"status": "completed"}, cwd=str(project), scope=["a.txt"])
                try:
                    result = self.invoke("--context-json", "--cwd", str(project), "--sandbox", "danger-full-access",
                                         mode="warnings_then_ok", prompt=prompt)
                finally:
                    shutil.rmtree(home / "jobs" / "SOURCE")
                self.assertEqual(result["status"], "completed", result)
                # A small repository answers the whole status at both ends unless it is marked as too slow for it.
                self.assertEqual(result.get("verification_outside_scope"), "unchecked" if known_slow else None, result)
                cache = json.loads((home / codex_runner.TOO_BIG_FILE).read_text())
                self.assertEqual(key in cache, known_slow, cache)

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_review_fix_host_verification_checks_dirty_bytes(self):
        prompt = json.dumps({"prompt": "Verify the task", "context": {"owner": "S1", "task": "Verify the source",
            "acceptance": ["run the check"], "write": False, "verification_of": "SOURCE"}})
        for kind in ("dirty", "untracked"):
            with self.subTest(kind=kind):
                _, project, git = self.git_repo(f"verification-{kind}")
                if kind == "untracked":
                    git("rm", "-q", "sub/a.txt")
                    git("commit", "-qm", "untrack a.txt")
                (project / "a.txt").write_bytes(b"already dirty\n")
                self.stored_job("SOURCE", {"status": "completed"}, cwd=str(project), scope=["a.txt"])
                try:
                    result = self.invoke("--context-json", "--cwd", str(project), "--sandbox", "danger-full-access",
                                         mode="verification_overwrite", prompt=prompt)
                    self.assertEqual((result["status"], result.get("error_kind"), result.get("retryable")),
                                     ("failed", "verification_tree_changed", False))
                finally:
                    shutil.rmtree(Path(self.env["CODEX_RUNNER_HOME"]) / "jobs" / "SOURCE")

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_host_verification_detects_large_dirty_file_change(self):
        _, project, _ = self.git_repo("verification-large")
        target = project / "a.txt"
        target.write_bytes(b"x" * (2 * 1024 * 1024))
        self.stored_job("SOURCE", {"status": "completed"}, cwd=str(project), scope=["a.txt"])
        prompt = json.dumps({"prompt": "Verify the task", "context": {"owner": "S1", "task": "Verify the source",
            "acceptance": ["run the check"], "write": False, "verification_of": "SOURCE"}})
        result = self.invoke("--context-json", "--cwd", str(project), "--sandbox", "danger-full-access",
                             mode="verification_overwrite_large", prompt=prompt)
        self.assertEqual((result["status"], result.get("error_kind"), target.stat().st_size),
                         ("failed", "verification_tree_changed", 2 * 1024 * 1024))

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_host_verification_accepts_unchanged_large_dirty_file(self):
        _, project, _ = self.git_repo("verification-large-unchanged")
        (project / "a.txt").write_bytes(b"x" * (2 * 1024 * 1024))
        self.stored_job("SOURCE", {"status": "completed"}, cwd=str(project), scope=["a.txt"])
        prompt = json.dumps({"prompt": "Verify the task", "context": {"owner": "S1", "task": "Verify the source",
            "acceptance": ["run the check"], "write": False, "verification_of": "SOURCE"}})
        result = self.invoke("--context-json", "--cwd", str(project), "--sandbox", "danger-full-access", prompt=prompt)
        self.assertEqual((result["status"], result.get("verification_integrity"),
                          result.get("verification_unchecked_files")), ("completed", None, None))

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_host_verification_compares_dirty_files_beyond_total_content_budget(self):
        import codex_runner

        _, project, _ = self.git_repo("verification-budget")
        (project / "a.txt").write_bytes(b"abcd")
        target = project / "gone.txt"
        target.write_bytes(b"abcd")
        with mock.patch.object(codex_runner, "VERIFY_TOTAL_LIMIT", 4):
            before = codex_runner.verification_git_digest(str(project), [str(project)])
            info = target.stat()
            target.write_bytes(b"efgh")
            os.utime(target, ns=(info.st_atime_ns, info.st_mtime_ns + 2_000_000_000))
            after = codex_runner.verification_git_digest(str(project), [str(project)])
        self.assertEqual(before[2] | after[2], set())
        self.assertEqual(before[1][0], after[1][0])
        self.assertTrue(codex_runner.verification_observations_changed(before[1][1], after[1][1]))

    def test_host_verification_saves_unavailable_reason(self):
        self.stored_job("SOURCE", {"status": "completed"})
        prompt = json.dumps({"prompt": "Verify the task", "context": {"owner": "S1", "task": "Verify the source",
            "acceptance": ["run the check"], "write": False, "verification_of": "SOURCE"}})
        job = self.invoke("--context-json", "--sandbox", "danger-full-access", command="start", prompt=prompt)
        result = self.control("status", job["job_id"], "--wait", "30")
        saved = json.loads((Path(result["log_dir"]) / "result.json").read_text(encoding="utf-8"))
        self.assertEqual((saved["status"], saved.get("verification_integrity"), saved.get("verification_integrity_reason")),
                         ("completed", "unavailable", "before_git_error"))
        self.assertEqual(saved.get("verification_version_reason"), "missing_scope")

    def execute_host_verification(self, project, run_dir, edit=None):
        import codex_runner

        args = SimpleNamespace(cwd=str(project), sandbox="danger-full-access", resume=None, timeout=7200,
                               schema=str(RUNNER.parents[1] / "report.v2.schema.json"),
                               repeat_guard="off", context={"write": False, "verification_of": "SOURCE"})

        def attempt(*args):
            if edit is not None:
                edit()
            return {"completed": True, "failed": False, "thread_id": "thread-1", "file_changes": [],
                    "last_text": json.dumps(self.sample_report()), "usage": {}, "commands": [], "forced_exit": False}

        with mock.patch.object(codex_runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])), \
                mock.patch.object(codex_runner, "router_reachable", return_value=True), \
                mock.patch.object(codex_runner, "run_attempt", side_effect=attempt):
            result = codex_runner.execute(args, "Verify the task", run_dir)
            codex_runner.write_result(run_dir, result)
        return json.loads((run_dir / "result.json").read_text(encoding="utf-8"))

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_host_verification_ignores_budget_shift_after_transient_read_failure(self):
        _, project, _ = self.git_repo("verification-budget-shift")
        self.stored_job("SOURCE", {"status": "completed"}, cwd=str(project), scope=["."])
        content = b"x" * (1024 * 1024)
        for number in range(33):
            (project / f"f{number:02}").write_bytes(content)
        original_open = os.open
        fail_once = True

        def open_with_transient_failure(path, *args, **kwargs):
            nonlocal fail_once
            if fail_once and os.fspath(path) == str(project / "f00"):
                fail_once = False
                raise PermissionError("injected transient read failure")
            return original_open(path, *args, **kwargs)

        with mock.patch.object(os, "open", side_effect=open_with_transient_failure):
            result = self.execute_host_verification(project, Path(self.tmp.name) / "budget-shift-run")
        self.assertEqual((result["status"], result.get("error_kind"), result.get("verification_integrity"),
                          result.get("verification_unchecked_files")), ("completed", None, "unchecked", 1))

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_host_verification_detects_small_content_change_with_unchanged_stat(self):
        _, project, _ = self.git_repo("verification-unchanged-stat")
        target = project / "dirty.txt"
        target.write_bytes(b"before")
        self.stored_job("SOURCE", {"status": "completed"}, cwd=str(project), scope=["dirty.txt"])

        def edit():
            before = target.stat()
            target.write_bytes(b"change")
            os.utime(target, ns=(before.st_atime_ns, before.st_mtime_ns))
            after = target.stat()
            self.assertEqual((after.st_size, after.st_mtime_ns), (before.st_size, before.st_mtime_ns))

        result = self.execute_host_verification(project, Path(self.tmp.name) / "unchanged-stat-run", edit=edit)
        self.assertEqual((result["status"], result.get("error_kind")), ("failed", "verification_tree_changed"))

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_host_verification_preserves_result_when_snapshot_threads_fail(self):
        import codex_runner

        _, project, _ = self.git_repo("verification-thread-failure")
        self.stored_job("SOURCE", {"status": "completed"}, cwd=str(project), scope=["."])
        for number in range(codex_runner.VERIFY_CONTENT_FILES + 1):
            (project / f"f{number:03}").write_bytes(b"x")
        for stage in ("before", "after"):
            outcomes = [RuntimeError("injected thread startup failure")]
            if stage == "after":
                outcomes.insert(0, codex_runner.ThreadPoolExecutor(max_workers=2))
            with self.subTest(stage=stage), \
                    mock.patch.object(codex_runner, "ThreadPoolExecutor", side_effect=outcomes):
                result = self.execute_host_verification(project, Path(self.tmp.name) / f"thread-failure-{stage}")
                self.assertEqual((result["status"], result.get("verification_integrity"),
                                  result.get("verification_integrity_reason"), result.get("structured")),
                                 ("completed", "unavailable", f"{stage}_error", self.sample_report()))

    @unittest.skipUnless(hasattr(os, "mkfifo") and shutil.which("git"), "needs POSIX FIFOs and git")
    def test_review_r2_host_verification_does_not_wait_on_fifo_replacing_dirty_file(self):
        _, cwd, _ = self.git_repo("verification-fifo")
        target = cwd / "a.txt"
        target.write_bytes(b"dirty\n")
        code = textwrap.dedent("""
            import os, sys
            from pathlib import Path
            from unittest import mock

            sys.path.insert(0, sys.argv[1])
            import codex_runner

            target = Path(sys.argv[2])
            lstat = Path.lstat

            def replace_with_fifo(path, *args, **kwargs):
                info = lstat(path, *args, **kwargs)
                if path == target:
                    path.unlink()
                    os.mkfifo(path)
                return info

            with mock.patch.object(Path, "lstat", replace_with_fifo):
                result = codex_runner.verification_git_digest(str(target.parent), [str(target)])
            assert target.is_fifo()
            assert result is not None and result[2] == {b"sub/a.txt"}, result
        """)
        try:
            subprocess.run([sys.executable, "-B", "-c", code, str(RUNNER.parent), str(target)], check=True,
                           timeout=8, env=self.env)
        except subprocess.TimeoutExpired:
            self.fail("verification waited on a FIFO substituted for a dirty file")

    def test_review_r2_host_verification_discards_a_snapshot_past_its_deadline(self):
        import codex_runner

        target = self.cwd / "dirty.txt"
        target.write_bytes(b"changed\n")
        lstat = Path.lstat
        elapsed = 0

        def git(cwd, *argv, **kwargs):
            if "--show-toplevel" in argv:
                return os.fsencode(self.cwd) + b"\n"
            return b" M dirty.txt\0" if "status" in argv else b""

        def slow_lstat(path):
            nonlocal elapsed
            elapsed = 31
            return lstat(path)

        with mock.patch.object(codex_runner, "git", side_effect=git), \
                mock.patch.object(Path, "lstat", slow_lstat), \
                mock.patch.object(codex_runner.time, "monotonic", side_effect=lambda: elapsed), \
                self.assertRaises(subprocess.TimeoutExpired):
            codex_runner.verification_git_digest(str(self.cwd), [str(target)])

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_review_fix_host_verification_defaults_to_source_cwd_and_requires_overlapping_writer(self):
        prompt = json.dumps({"prompt": "Verify the task", "context": {"owner": "S1", "task": "Verify the source",
            "acceptance": ["run the check"], "write": False, "verification_of": "SOURCE"}})
        for kind in ("sibling", "reader", "disjoint-writer", "overlapping-writer", "confirmed-writer"):
            with self.subTest(kind=kind):
                root, project, _ = self.git_repo(f"verification-{kind}")
                source = self.stored_job("SOURCE", {"status": "completed"}, cwd=str(project))
                if kind != "sibling":
                    other = self.stored_job("OTHER", None, cwd=str(root if kind != "reader" else project),
                                            sandbox="read-only" if kind == "reader" else "workspace-write",
                                            scope=["outside.txt"] if kind == "disjoint-writer" else [])
                    (other / "stderr.log").touch()
                try:
                    args = ("--context-json", "--cwd", str(project), "--sandbox", "danger-full-access")
                    if kind == "confirmed-writer":
                        gate = len(self.calls())
                        job = self.invoke(*args, mode="gated_ok", prompt=prompt, command="start")
                        try:
                            self.wait_for(lambda: (self.state / f"ready-{gate}").exists())
                            (other / "write_locks").write_text("1")
                            (project / "a.txt").write_bytes(b"concurrent change\n")
                            (other / "events.jsonl").write_text(json.dumps({"type": "item.completed",
                                "runner_observed_ns": time.time_ns(), "item": {"type": "file_change",
                                "changes": [{"path": "sub/a.txt", "kind": "update"}]}}) + "\n")
                        finally:
                            (self.state / f"release-{gate}").touch()
                        result = self.control("status", job["job_id"], "--wait", "30")
                    else:
                        result = self.invoke(*args, mode="verification_sibling" if kind == "sibling" else "verification_overwrite",
                                             prompt=prompt)
                    if kind in ("sibling", "confirmed-writer"):
                        self.assertEqual((result["status"], result.get("verification_integrity")),
                                         ("completed", "concurrent_changes"))
                    else:
                        self.assertEqual((result["status"], result.get("error_kind")),
                                         ("failed", "verification_tree_changed"))
                finally:
                    shutil.rmtree(source)
                    if kind != "sibling":
                        shutil.rmtree(other)

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_writer_changes_become_a_patch_without_touching_the_repository(self):
        names = ["sub/a.txt", "sub/gone.txt", "sub/new.txt"]
        for commit in (True, False):
            with self.subTest(commit=commit):
                root, sub, git = self.git_repo(f"repo-{commit}", commit)
                git("status", "--porcelain")  # refreshes the index before it is compared
                index = root / ".git" / "index"
                before = (index.read_bytes() if index.exists() else None, git("count-objects", "-v"))
                result = self.invoke("--sandbox", "workspace-write", "--cwd", str(sub), mode="repo_edit")
                self.assertEqual((result["status"], result["diff_status"], result["diff_files"]), ("completed", "captured", 3), result)
                self.assertEqual((index.read_bytes() if index.exists() else None, git("count-objects", "-v")), before)
                self.assertTrue(os.path.samefile(result["diff_repo"], root))
                log_dir = Path(result["log_dir"])
                patch = (log_dir / "diff.patch").read_bytes()
                self.assertEqual(result["diff_bytes"], len(patch))
                self.assertEqual([line.split()[2][2:] for line in patch.decode().splitlines() if line.startswith("diff --git ")], names)
                self.assertFalse({"diff.index", "diff-objects", "diff-base.json"} & {p.name for p in log_dir.iterdir()})
                if commit:
                    self.assertEqual(sorted(git("status", "--porcelain").splitlines()),
                                     [" D sub/gone.txt", " M sub/a.txt", "?? outside.txt", "?? sub/new.txt"])

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_diff_status_says_why_there_is_no_patch(self):
        root, sub, _ = self.git_repo("repo")
        for extra, status in ((("--sandbox", "workspace-write", "--cwd", str(sub)), "empty"),
                              (("--sandbox", "workspace-write", "--cwd", str(sub), "--no-diff"), "skipped"),
                              (("--sandbox", "danger-full-access"), "not_git"), ((), None)):
            with self.subTest(status=status):
                result = self.invoke(*extra)
                self.assertEqual((result["status"], result.get("diff_status")), ("completed", status), result)
                self.assertFalse((Path(result["log_dir"]) / "diff.patch").exists())
        self.assertIn("--no-diff", self.invoke("--sandbox", "workspace-write", "--no-diff")["diff_reason"])

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_a_tree_too_big_to_diff_still_records_and_rolls_back_the_scope_paths(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        root, sub, git = self.git_repo("repo")
        (sub / "gone.txt").unlink()  # tracked, but already gone before the task: its return must not look like an edit
        home = Path(self.env["CODEX_RUNNER_HOME"])
        home.mkdir(parents=True, exist_ok=True)
        (home / codex_runner.TOO_BIG_FILE).write_text(json.dumps({codex_runner.tree_key(str(sub)): time.time()}))
        writer = ("--sandbox", "workspace-write", "--cwd", str(sub))
        skipped = self.invoke(*writer, mode="scoped_write_repo")
        self.assertEqual((skipped["diff_status"], skipped["diff_reason"]), ("skipped", "the tree is recorded as too big"))
        git("checkout", "-q", "--", "sub/a.txt")
        (sub / "new.txt").unlink()
        (sub / "gone.txt").unlink()
        (sub / "noise.log").write_bytes(b"ignored\n")  # a scope path .gitignore excludes must not cost the patch
        job_id = self.invoke(*writer, "--scope", "a.txt", "--scope", "new.txt", "--scope", "gone.txt",
                             "--scope", "noise.log", command="start", mode="scoped_write_repo")["job_id"]
        done = self.control("status", job_id, "--wait", "30")
        self.assertEqual((done["diff_status"], done["diff_files"]), ("captured", 3), done)
        text = self.control("output", job_id, "--artifact", "diff")["text"]
        self.assertIn("b/sub/new.txt", text)
        # gone.txt was absent before the task, so the patch creates it and the rollback removes it again.
        self.assertRegex(text, r"--- /dev/null\n\+\+\+ b/sub/gone\.txt")
        self.assertNotIn("unscoped.txt", text)
        self.assertEqual(self.control("rollback", job_id)["rolled_back"], True)
        self.assertEqual(((sub / "a.txt").read_bytes(), (sub / "new.txt").exists(), (sub / "gone.txt").exists(),
                          (sub / "unscoped.txt").exists()), (b"original\n", False, False, True))

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_rollback_checks_then_reverses_the_patch_once(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        root, sub, git = self.git_repo("repo")
        job_id = self.invoke("--sandbox", "workspace-write", "--cwd", str(sub), command="start", mode="repo_edit")["job_id"]
        self.assertEqual(self.control("status", job_id, "--wait", "30")["diff_status"], "captured")
        page = self.control("output", job_id, "--artifact", "diff")
        self.assertEqual((page["status"], page["diff_status"]), ("completed", "captured"))
        self.assertIn("diff --git a/sub/a.txt b/sub/a.txt", page["text"])
        done = {"status": "completed", "job_id": job_id, "checked": True, "files": 3}
        self.assertEqual(self.control("rollback", job_id, "--check"), {**done, "rolled_back": False})
        with mock.patch.object(codex_runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])), \
                codex_runner.acquire_write_lock(str(sub)):
            self.assertEqual(self.control("rollback", job_id)["error_kind"], "lock_busy")
        (sub / "a.txt").write_bytes(b"edited after the task\n")
        conflict = self.control("rollback", job_id)
        self.assertEqual((conflict["error_kind"], conflict["rolled_back"]), ("rollback_conflict", False))
        self.assertIn("sub/a.txt", conflict["error"])
        self.assertTrue((sub / "new.txt").exists(), "a refused rollback changed the tree")
        (sub / "a.txt").write_bytes(b"changed\n")
        self.assertEqual(self.control("rollback", job_id), {**done, "rolled_back": True})
        self.assertEqual(((sub / "a.txt").read_bytes(), (sub / "gone.txt").read_bytes(), (sub / "new.txt").exists()),
                         (b"original\n", b"to delete\n", False))
        self.assertEqual(git("status", "--porcelain").splitlines(), ["?? outside.txt"])
        self.assertIsInstance(self.control("status", job_id)["rolled_back_at"], float)
        listed = self.control("list")["jobs"][0]
        self.assertEqual((listed["diff_status"], listed["diff_files"], type(listed["rolled_back_at"])), ("captured", 3, float))
        self.assertEqual(self.control("rollback", job_id)["error_kind"], "already_rolled_back")

    def test_rollback_and_diff_output_refuse_jobs_without_a_patch(self):
        self.stored_job("running", None, sandbox="workspace-write")
        self.stored_job("plain", {"status": "completed"}, sandbox="workspace-write")
        for job_id, kind in (("running", "still_running"), ("plain", "no_diff"), ("missing", "unknown_job")):
            with self.subTest(job_id=job_id):
                result = self.control("rollback", job_id)
                self.assertEqual((result["status"], result["error_kind"], result["rolled_back"]), ("failed", kind, False))
        page = self.control("output", "plain", "--artifact", "diff")
        self.assertEqual((page["error_kind"], page["diff_status"]), ("artifact_missing", None))
        self.assertIn("No patch for this job", page["error"])
        self.assertEqual(self.control("output", "running", "--artifact", "diff")["error_kind"], "artifact_pending")

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_cancelled_and_dead_writers_still_get_a_patch(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        root, sub, _ = self.git_repo("repo")
        job_id = self.invoke("--sandbox", "workspace-write", "--cwd", str(sub), command="start", mode="repo_edit_hang")["job_id"]
        self.wait_for(lambda: (self.state / "edited").exists())
        cancelled = self.control("cancel", job_id)
        self.assertEqual((cancelled["status"], cancelled["diff_status"], cancelled["diff_files"]), ("cancelled", "captured", 3))
        self.assertNotIn("diff_note", cancelled)
        self.assertEqual(self.control("rollback", job_id)["rolled_back"], True)

        dead = self.stored_job("dead", None, cwd=str(sub), sandbox="workspace-write")
        (dead / "worker.pid").write_text("123")
        (dead / "worker.start").write_text("dead-worker")
        with mock.patch.object(codex_runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])):
            codex_runner.diff_begin(dead, str(sub))
        (sub / "a.txt").write_bytes(b"left by the dead worker\n")
        for _ in range(2):  # recorded once, then read back
            status = self.control("status", "dead")
            self.assertEqual((status["error_kind"], status["diff_status"], status["diff_files"]), ("worker_died", "captured", 1))
            self.assertIn("after the worker died", status["diff_note"])
        self.assertFalse((dead / "diff-base.json").exists())

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_oversized_patch_keeps_only_the_stat_and_slow_trees_are_remembered(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        root, sub, _ = self.git_repo("repo")
        big = self.stored_job("big", {"status": "completed"}, cwd=str(sub), sandbox="workspace-write")
        slow = self.stored_job("slow", {"status": "completed"}, cwd=str(sub), sandbox="workspace-write")
        with mock.patch.object(codex_runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])):
            with mock.patch.object(codex_runner, "DIFF_MAX_BYTES", 10):
                codex_runner.diff_begin(big, str(sub))
                (sub / "a.txt").write_bytes(b"changed\n")
                info = codex_runner.diff_end(big)
            self.assertEqual((info["diff_status"], info["diff_files"]), ("too_large", 1))
            self.assertGreater(info["diff_bytes"], 10)
            self.assertIn("sub/a.txt |", (big / "diff.patch").read_text())
            self.assertEqual(self.control("rollback", "big")["error_kind"], "no_diff")
            with mock.patch.object(codex_runner, "git", side_effect=subprocess.TimeoutExpired("git", 20)) as git:
                codex_runner.diff_begin(slow, str(sub))
                codex_runner.diff_begin(slow, str(sub))  # the tree is remembered: no second wait
            self.assertEqual(git.call_count, 1)
            self.assertEqual(codex_runner.diff_fields(slow)["diff_status"], "skipped")
            self.assertIsNotNone(codex_runner.snapshot_before(str(sub), None)[0])  # the file snapshot still walks it
            self.assertTrue(codex_runner.forget_too_big(str(sub)))
            self.assertFalse(codex_runner.forget_too_big(str(sub)))

    def record_diff(self, sub, name, edit):
        """Run one writer's diff around edit(); returns its fields, its patch and the indexes it tried to start from."""
        import codex_runner

        job = self.stored_job(name, {"status": "completed"}, cwd=str(sub), sandbox="workspace-write")
        with mock.patch.object(codex_runner.shutil, "copy2", wraps=shutil.copy2) as copy:
            codex_runner.diff_begin(job, str(sub))
        edit()
        info = codex_runner.diff_end(job)
        return (info, (job / "diff.patch").read_bytes() if info["diff_status"] == "captured" else None,
                [Path(call.args[0]) for call in copy.call_args_list])

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_next_writer_starts_from_the_cached_index_and_gets_the_same_patch(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        root, sub, git = self.git_repo("repo")
        record = lambda name, edit: self.record_diff(sub, name, edit)

        def second_edit():
            (sub / "a.txt").write_bytes(b"two\n")  # same size, same second: only the index's own mtime gives it away
            (sub / "new.txt").write_bytes(b"new\n")

        with mock.patch.object(codex_runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])):
            cache = codex_runner.diff_index_cache(str(sub))
            first, _, tried = record("first", lambda: (sub / "a.txt").write_bytes(b"one\n"))
            self.assertEqual((first["diff_status"], len(tried), cache.exists()), ("captured", 2, True))  # no cache yet
            git("add", "-A")
            git("commit", "-q", "-m", "the user commits between two tasks")
            second, cached_patch, tried = record("second", second_edit)
            self.assertEqual((second["diff_files"], tried), (2, [cache / "index"]))
            self.assertIn(b"-one\n+two\n", cached_patch)
            self.assertNotIn(b"original", cached_patch)
            (sub / "a.txt").write_bytes(b"one\n")
            (sub / "new.txt").unlink()
            self.assertTrue(codex_runner.forget_too_big(str(sub)))
            self.assertFalse(cache.exists())
            _, plain_patch, tried = record("uncached", second_edit)
            self.assertEqual((plain_patch, len(tried)), (cached_patch, 2))
            (cache / "index").write_bytes(b"not an index")
            self.assertEqual(record("damaged", lambda: None)[0]["diff_status"], "empty")
            self.assertFalse(cache.exists(), "a cache that failed was kept")
            self.assertEqual(record("rebuilt", lambda: None)[0]["diff_status"], "empty")
            codex_runner.prune_diff_index()
            self.assertTrue(cache.exists(), "a fresh cached index was pruned")
            with mock.patch.object(codex_runner.time, "time", return_value=time.time() + codex_runner.PRUNE_TTL + 86400):
                codex_runner.prune_diff_index()
            self.assertFalse(cache.exists())

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_cached_index_keeps_the_objects_only_the_work_tree_has(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        root, sub, git = self.git_repo("repo")
        (sub / "a.txt").write_bytes(b"edited by the user, never committed\n")  # a blob the repository does not have
        (sub / "untracked.txt").write_bytes(b"untracked\n")
        objects = git("count-objects", "-v")
        with mock.patch.object(codex_runner, "HOME", Path(self.env["CODEX_RUNNER_HOME"])):
            cache = codex_runner.diff_index_cache(str(sub))
            self.assertEqual(self.record_diff(sub, "first", lambda: None)[0]["diff_status"], "empty")
            info, patch, tried = self.record_diff(
                sub, "second", lambda: (sub / "gone.txt").write_bytes(b"changed by the task\n"))
            self.assertEqual((info["diff_files"], tried), (1, [cache / "index"]))  # no fall back to the user's index
            self.assertIn(b"-to delete\n+changed by the task\n", patch)
            self.assertNotIn(b"never committed", patch)
            self.assertEqual(git("count-objects", "-v"), objects)
            with mock.patch.object(codex_runner, "DIFF_CACHE_MAX_BYTES", 0):
                self.assertEqual(self.record_diff(sub, "full", lambda: None)[0]["diff_status"], "empty")
            self.assertFalse(cache.exists(), "a cache over its limit was kept")
            info, _, tried = self.record_diff(sub, "rebuilt", lambda: None)
            self.assertEqual((info["diff_status"], len(tried), (cache / "index").exists()), ("empty", 2, True))

    def test_blocking_summary_agrees_with_the_shared_cases(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner

        data = json.loads((RUNNER.parent / "fixtures" / "blocking_cases.json").read_text("utf-8"))
        differences = []
        for case in data["cases"]:
            value = {"status": case["status"], "context": {"acceptance": ["one"] * case["acceptance"]},
                     **({"error_kind": case["error_kind"]} if case["error_kind"] else {}),
                     **({"verification_status": case["verification_status"]} if case["verification_status"] else {}),
                     **({"structured": data["reports"][case["report"]]} if case["report"] else {}),
                     **({"verification": {"blockers": data["review_blockers"][case["review_blockers"]]}}
                        if case["review_blockers"] else {})}
            actual = codex_runner.blocking_summary(value)
            got = {"state": actual["state"], "next_action": actual["next_action"],
                   "blockers": [b["id"] for b in actual["blockers"]], "questions": [q["id"] for q in actual["questions"]]}
            if got != case["expected"]:
                differences.append({**case, "got": got})
        self.assertEqual(differences[:5], [], f"{len(differences)} of {len(data['cases'])} cases differ")

    def test_list_shows_the_last_activity_of_running_jobs_only(self):
        running = self.stored_job("running", None)
        (running / "events.jsonl").write_text(json.dumps(
            {"type": "item.completed", "item": {"type": "agent_message", "text": "plan"}}), "utf-8")
        self.stored_job("finished", {"status": "completed", "last_activity": "message: stale"})
        jobs = {j["job_id"]: j for j in self.control("list")["jobs"]}
        self.assertEqual(jobs["running"]["last_activity"], "message: plan")
        self.assertNotIn("last_activity", jobs["finished"])

    def test_list_shows_the_changed_files_the_plugin_matches_pipeline_dependencies_on(self):
        changes = [{"path": f"evidence/{i:03}.png", "change": "added"} for i in range(60)] + [
            {"path": "findings/hostA.md", "change": "added"}, {"path": "report.md", "change": "added"}]
        context = {**self.sample_context(), "routing": {"speculative_on": ["A"], "concurrent_with": ["B", "C"]}}
        self.stored_job("wrote", {"status": "completed", "files_changed": changes}, context=context)
        self.stored_job("small", {"status": "completed", "files_changed": [{"path": "a.md", "change": "added"}]})
        self.stored_job("idle", {"status": "completed", "files_changed": []})
        jobs = {j["job_id"]: j for j in self.control("list")["jobs"]}
        self.assertEqual(jobs["wrote"]["product_paths"], [f"evidence/{i:03}.png" for i in range(50)])
        # Past 50 files the folders of all of them, so findings/hostA.md (the 61st) still matches by folder.
        self.assertEqual(jobs["wrote"]["product_dirs"], ["evidence", "findings"])
        self.assertEqual((jobs["wrote"]["context"]["speculative_on"], jobs["wrote"]["context"]["concurrent_with"]), (["A"], ["B", "C"]))
        self.assertEqual(jobs["small"]["product_paths"], ["a.md"])
        self.assertNotIn("product_dirs", jobs["small"])
        self.assertNotIn("product_paths", jobs["idle"])

    def test_summary_totals_mixed_groups_including_off_page_usage(self):
        self.stored_job("gemini", {"status": "completed", "usage": {"total_tokens": 40}})
        self.stored_job("codex", {"status": "completed", "usage": {"input_tokens": 5, "output_tokens": 2}})
        self.stored_job("unknown", {"status": "failed"})

        summary = self.control("summary", "--limit", "1")
        self.assertEqual(summary["usage_total"], {"input_tokens": 5, "output_tokens": 2, "total_tokens": 47})
        self.assertEqual(summary["usage_unknown_groups"], 1)

    def test_summary_totals_usage_over_every_group_once(self):
        usage = lambda **tokens: {"status": "completed", "usage": tokens}
        self.stored_job("thread-1", {**usage(input_tokens=10), "thread_id": "t", "usage_scope": "thread_total"})
        self.stored_job("thread-2", {**usage(input_tokens=25), "thread_id": "t", "usage_scope": "thread_total"})
        self.stored_job("single", usage(input_tokens=5, output_tokens=1))
        self.stored_job("unknown", {"status": "failed"})
        os.utime(Path(self.tmp.name) / "home" / "jobs" / "thread-1" / "args.json", (1, 1))  # the older round
        for extra in ((), ("--limit", "1"), ("--limit", "1", "--offset", "2")):
            with self.subTest(extra=extra):
                summary = self.control("summary", *extra)
                self.assertEqual((summary["usage_total"], summary["usage_unknown_groups"]),
                                 ({"input_tokens": 30, "output_tokens": 1}, 1), summary)


class ProviderRetryTests(unittest.TestCase):
    def test_run_attempt_preserves_refusal_and_does_not_start_provider(self):
        import agy_runner
        import codex_runner as runner
        with tempfile.TemporaryDirectory() as directory:
            args = SimpleNamespace(engine="gemini", agy_pool=str(Path(directory) / "pool.json"), model="Neon", agy_account_ids=["test-account"],
                                   agy_home=None, agy_proxy=None, timeout=60)
            reply = {"ok": False, "code": "no_account", "error": "token refresh failed",
                     "details": {"reason": "token_refresh_failed"}, "retryAfterMs": 45000}
            with mock.patch.object(agy_runner.AccountLease, "_post", return_value=(503, reply)), \
                    mock.patch.object(runner, "run_process") as process:
                state = runner.run_attempt(args, "test", Path(directory), None)
            process.assert_not_called()
            self.assertTrue(state["provider_not_started"])
            self.assertEqual(state["lease_code"], "no_account")
            self.assertEqual(state["lease_reason"]["details"], reply["details"])
            self.assertEqual(state["retry_after_ms"], 45000)
            self.assertIsInstance(state["recovery_at"], (int, float))

    def test_lease_wait_is_separate_from_running_even_on_acquisition_failure(self):
        import agy_runner
        import codex_runner as runner
        for refused in (False, True):
            with self.subTest(refused=refused), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                parser = runner.Parser()
                runner.add_task_arguments(parser)
                args = parser.parse_args(["--cwd", directory, "--engine", "gemini", "--agy-command", "agy.exe",
                                          "--agy-pool", str(root / "pool.json"), "--no-diff", "--retries", "0"])
                clock = [1000.0]

                def acquire(*args, **kwargs):
                    clock[0] += 10
                    if refused:
                        raise agy_runner.LeaseError("login required", provider_not_started=True)
                    return "home", None

                def process(*args):
                    clock[0] += 2
                    return {**runner.attempt_state(None), "engine": "gemini", "completed": True, "last_text": "ok"}

                lease = mock.Mock(account={"id": "one"}, env={})
                lease.acquire.side_effect = acquire
                with mock.patch.object(runner, "HOME", root / "home"), \
                        mock.patch.object(agy_runner, "AccountLease", return_value=lease), \
                        mock.patch.object(runner, "run_process", side_effect=process), \
                        mock.patch.object(runner, "model_ran_recently", return_value=False), \
                        mock.patch.object(runner, "note_model_ran"), \
                        mock.patch.object(runner, "time", wraps=time) as timer:
                    timer.time.side_effect = timer.monotonic.side_effect = lambda: clock[0]
                    result = runner.execute(args, "task", root / "run")
                self.assertEqual(result["status"], "failed" if refused else "completed")
                metrics = runner.extract_phase_timings(root / "run" / "events.jsonl", clock[0])
                self.assertEqual((metrics["lease_wait_s"], metrics["running_s"]), (10, 0 if refused else 2))
                self.assertEqual(metrics["first_running_at"], None if refused else 1010)

    def test_run_attempt_deducts_lease_time_from_process_budget(self):
        import agy_runner
        import codex_runner as runner
        args = SimpleNamespace(engine="gemini", agy_pool="pool.json", model="Neon", agy_account_ids=["test-account"],
                               agy_home=None, agy_proxy=None, timeout=20)
        lease = mock.Mock(account={"id": "test-account"}, env={})
        lease.acquire.return_value = ("test-home", None)
        done = {**runner.attempt_state(None), "completed": True}
        with tempfile.TemporaryDirectory() as directory, \
                mock.patch.object(agy_runner, "AccountLease", return_value=lease), \
                mock.patch.object(runner.time, "monotonic", side_effect=[100, 106]), \
                mock.patch.object(runner, "model_ran_recently", return_value=False), \
                mock.patch.object(runner, "note_model_ran"), \
                mock.patch.object(runner, "run_process", return_value=done) as process:
            runner.run_attempt(args, "test", Path(directory), None)
            events = (Path(directory) / "events.jsonl").read_text("utf-8").splitlines()
            self.assertEqual(json.loads(events[-1])["lease_wait_s"], 6)
        self.assertEqual(lease.acquire.call_args.kwargs["timeout"], 20)
        self.assertEqual(process.call_args.args[0].timeout, 14)
        lease.release.assert_called_once_with(True, None)

    def run_case(self, failure, *, sandbox="workspace-write", retries=2, budget=100, elapsed=0, resume=None):
        import codex_runner as runner
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            cwd = root / "work"
            cwd.mkdir()
            parser = runner.Parser()
            runner.add_task_arguments(parser)
            argv = ["--cwd", str(cwd), "--engine", "gemini", "--agy-command", "agy.exe",
                    "--sandbox", sandbox, "--no-diff", "--retries", str(retries), "--timeout", str(budget), "--backoff", "5"]
            if resume:
                argv += ["--resume", resume]
            args = parser.parse_args(argv)
            calls, sleeps, clock = [], [], [1000.0]

            def attempt(options, prompt, run_dir, thread_id, repeat_guard=None):
                calls.append(options.timeout)
                state = {**runner.attempt_state(thread_id), "engine": "gemini"}
                if len(calls) == 1:
                    clock[0] += elapsed
                    return {**state, "failed": True, "gemini_quota_kind": "transient", **failure}
                return {**state, "completed": True, "last_text": "done"}

            def sleep(seconds):
                sleeps.append(seconds)
                clock[0] += seconds

            run_dir = root / "job"
            with mock.patch.object(runner, "HOME", root / "home"), \
                    mock.patch.object(runner, "run_attempt", side_effect=attempt), \
                    mock.patch.object(runner, "time", wraps=time) as runner_clock, \
                    mock.patch.object(runner.random, "uniform", return_value=1):
                runner_clock.monotonic.side_effect = lambda: clock[0]
                runner_clock.sleep.side_effect = sleep
                result = runner.execute(args, "original task", run_dir)
            events = [json.loads(line) for line in (run_dir / "events.jsonl").read_text("utf-8").splitlines()]
            activity = runner.runner_activity(run_dir / "events.jsonl")
            return result, calls, sleeps, events, activity

    def test_explicit_prestart_refusal_retries_fresh_writer(self):
        result, calls, sleeps, _, _ = self.run_case({"lease_error": True, "provider_not_started": True,
                                                    "error": "slot_error", "lease_code": "slot_error"})
        self.assertEqual((result["status"], len(calls), sleeps), ("completed", 2, [5]))

    def test_read_timeout_does_not_retry_even_readonly_or_resumed(self):
        for sandbox, resume in (("read-only", None), ("workspace-write", "conversation-1")):
            with self.subTest(sandbox=sandbox):
                result, calls, sleeps, _, _ = self.run_case({"lease_error": True, "provider_not_started": False,
                                                            "error": "read timeout"}, sandbox=sandbox, resume=resume)
                self.assertEqual((result["status"], len(calls), sleeps), ("failed", 1, []))

    def test_server_retry_delay_and_local_backoff_use_larger(self):
        for delay, expected in ((12000, 12), (1000, 5)):
            with self.subTest(delay=delay):
                result, calls, sleeps, events, _ = self.run_case({"provider_not_started": True,
                    "lease_error": True, "error": "shutting_down", "retry_after_ms": delay})
                self.assertEqual((result["status"], sleeps), ("completed", [expected]))
                self.assertEqual(calls, [100, 100 - expected])
                waiting = next(event for event in events if event.get("phase") == "retry_wait")
                self.assertEqual(waiting["retry_after_ms"], delay)

    def test_server_delay_exceeding_remaining_budget_ends_without_retry(self):
        failure = {"provider_not_started": True, "lease_error": True, "error": "no_account: reserve",
                   "lease_code": "no_account", "lease_reason": {"reason": "below_reserve"},
                   "retry_after_ms": 12000, "recovery_at": "2030-01-01T00:00:00Z"}
        result, calls, sleeps, _, activity = self.run_case(failure, budget=20, elapsed=9)
        self.assertEqual((result["status"], len(calls), sleeps), ("failed", 1, []))
        self.assertTrue(result["retry_budget_exhausted"])
        for key in ("lease_code", "lease_reason", "retry_after_ms", "recovery_at", "provider_not_started"):
            self.assertEqual(result[key], failure[key])
            self.assertEqual(activity[key], failure[key])

    def test_refusal_metadata_survives_zero_retries(self):
        failure = {"provider_not_started": True, "lease_error": True, "error": "no_account: model unsupported",
                   "lease_code": "no_account", "lease_reason": {"reason": "model_unsupported"},
                   "retry_after_ms": 15000, "recovery_at": "2030-01-01T00:00:00Z"}
        result, calls, sleeps, _, _ = self.run_case(failure, retries=0)
        self.assertEqual((len(calls), sleeps), (1, []))
        for key in ("lease_code", "lease_reason", "retry_after_ms", "recovery_at", "provider_not_started"):
            self.assertEqual(result[key], failure[key])

    def test_no_account_queues_in_engine_wait_until_available_or_timeout(self):
        import agy_runner
        import codex_runner as runner

        requests = []

        def run_with_replies(replies, *, lock_timeout=10, budget=60):
            with tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                cwd = root / "work"
                cwd.mkdir()
                pool = root / "pool.json"
                pool.write_text(json.dumps({"accounts": [{"id": "acc1", "dir": str(root / "h1"), "enabled": True}]}), "utf-8")
                parser = runner.Parser()
                runner.add_task_arguments(parser)
                args = parser.parse_args([
                    "--cwd", str(cwd), "--engine", "gemini", "--agy-command", "agy.exe",
                    "--agy-pool", str(pool), "--no-diff", "--retries", "0",
                    "--timeout", str(budget), "--lock-timeout", str(lock_timeout),
                ])
                clock = [1000.0]
                sleeps = []
                reply_iter = iter(replies)

                def fake_post(_self, route, body, timeout=5):
                    if route == "release":
                        return 200, {"ok": True}
                    requests.append((clock[0] - 1000, body["waitMs"], timeout))
                    try:
                        return next(reply_iter)
                    except StopIteration:
                        return replies[-1]

                def fake_sleep(seconds):
                    sleeps.append(seconds)
                    clock[0] += seconds

                done = {**runner.attempt_state(None), "engine": "gemini", "completed": True, "last_text": "ok"}
                run_dir = root / "job"
                with mock.patch.object(runner, "HOME", root / "home"), \
                        mock.patch.object(agy_runner.AccountLease, "_post", fake_post), \
                        mock.patch.object(runner, "run_process", return_value=done) as process, \
                        mock.patch.object(runner, "model_ran_recently", return_value=False), \
                        mock.patch.object(runner, "note_model_ran"), \
                        mock.patch.object(runner.time, "monotonic", side_effect=lambda: clock[0]), \
                        mock.patch.object(runner.time, "sleep", side_effect=fake_sleep), \
                        mock.patch.object(agy_runner.time, "monotonic", side_effect=lambda: clock[0]):
                    result = runner.execute(args, "original task", run_dir)
                events = [json.loads(line) for line in (run_dir / "events.jsonl").read_text("utf-8").splitlines()]
                return result, sleeps, events, process.call_count

        # 1. Temporary no_account enters engine_wait and completes once an account becomes selectable.
        no_acct = (503, {"ok": False, "code": "no_account", "error": "every account is cooling down", "retryAfterMs": 2000})
        leased = (200, {"ok": True, "leaseId": "L1", "ttlMs": 60000, "account": {"id": "acc1", "home": "/h1"}})
        ok_res, ok_sleeps, ok_events, ok_procs = run_with_replies([no_acct, no_acct, leased], lock_timeout=20)
        self.assertEqual((ok_res["status"], ok_procs), ("completed", 1))
        for elapsed, wait_ms, timeout in requests:
            self.assertLessEqual(wait_ms / 1000, 20 - elapsed)
            self.assertLessEqual(timeout, 20 - elapsed)
        self.assertEqual(len(ok_sleeps), 2)
        self.assertTrue(any(e.get("phase") == "engine_wait" and e.get("reason") == "no_account" for e in ok_events))

        # 2. Persistent temporary no_account waits until lock_timeout, then fails with lock_timeout.
        to_res, to_sleeps, to_events, to_procs = run_with_replies([no_acct], lock_timeout=7)
        self.assertEqual((to_res["status"], to_res["error_kind"], to_procs), ("failed", "lock_timeout", 0))
        self.assertEqual(to_res["lease_code"], "no_account")
        self.assertTrue(to_res["retry_budget_exhausted"])
        self.assertTrue(len(to_sleeps) >= 1)
        self.assertTrue(any(e.get("phase") == "engine_wait" for e in to_events))

        requests.clear()
        short, _, _, starts = run_with_replies([leased], lock_timeout=5)
        self.assertEqual((short["error_kind"], starts, requests), ("lock_timeout", 0, []))

        # 3. Terminal no_account (model_unsupported / auth_required) fails immediately without waiting.
        term = (503, {"ok": False, "code": "no_account", "error": "model_unsupported", "reason": "model_unsupported"})
        term_res, term_sleeps, term_events, term_procs = run_with_replies([term], lock_timeout=20)
        self.assertEqual((term_res["status"], term_res["error_kind"], term_procs), ("failed", "provider_permanent", 0))
        self.assertEqual(term_sleeps, [])
        self.assertFalse(any(e.get("phase") == "engine_wait" for e in term_events))


class ProviderReworkTests(unittest.TestCase):
    def execute_scenario(self, action, queue=None):
        import codex_runner as runner
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            cwd = root / "work"
            cwd.mkdir()
            parser = runner.Parser()
            runner.add_task_arguments(parser)
            args = parser.parse_args(["--cwd", str(cwd), "--engine", "gemini", "--agy-command", "agy.exe",
                                      "--agy-pool", str(root / "pool.json"), "--sandbox", "workspace-write",
                                      "--no-diff", "--timeout", "60", "--retries", "2", "--backoff", "0"])
            if queue == "slot":
                args.max_engine_running = 1
            calls, clock = [], [1000.0]
            acquire = runner.acquire_write_lock
            queued = False
            def lock(path):
                nonlocal queued
                if queue == "lock" and not queued:
                    queued = True
                    clock[0] += 61
                return acquire(path)
            def slot(*unused):
                clock[0] += 61
                return mock.Mock()
            def attempt(options, prompt, run_dir, thread_id, repeat_guard=None):
                calls.append({"timeout": options.timeout, "thread": thread_id, "home": options.agy_home})
                return action(options, runner.attempt_state(thread_id), calls, clock, run_dir)
            run_dir = root / "job"
            with mock.patch.object(runner, "HOME", root / "home"), \
                    mock.patch.object(runner, "acquire_write_lock", side_effect=lock), \
                    mock.patch.object(runner, "wait_for_engine_slot", side_effect=slot), \
                    mock.patch.object(runner, "run_attempt", side_effect=attempt), \
                    mock.patch.object(runner, "time", wraps=time) as runner_clock:
                runner_clock.monotonic.side_effect = lambda: clock[0]
                runner_clock.sleep.side_effect = lambda seconds: clock.__setitem__(0, clock[0] + seconds)
                result = runner.execute(args, "original task", run_dir)
            return result, calls

    def test_short_lease_budget_returns_timeout_without_provider_or_http(self):
        import agy_runner
        import codex_runner as runner
        with tempfile.TemporaryDirectory() as directory:
            options = SimpleNamespace(engine="gemini", agy_pool=str(Path(directory) / "pool.json"),
                                      model="Neon", agy_account_ids=["test-account"], agy_home=None, agy_proxy=None, timeout=2)
            with mock.patch.object(agy_runner.AccountLease, "_post", return_value=(400, {
                    "ok": False, "code": "invalid_request", "error": "waitMs must be positive"})) as post, \
                    mock.patch.object(runner, "run_process") as process:
                state = runner.run_attempt(options, "task", Path(directory), None)
            self.assertEqual(runner.classify(state, Path(directory)), ("timeout", False))
            self.assertTrue(state["provider_not_started"])
            post.assert_not_called()
            process.assert_not_called()

    def test_write_lock_and_slot_queues_do_not_consume_execution_budget(self):
        def complete(options, state, calls, clock, run_dir):
            return {**state, "completed": True, "last_text": "done"}
        for queue in ("lock", "slot"):
            with self.subTest(queue=queue):
                result, calls = self.execute_scenario(complete, queue)
                self.assertEqual(result["status"], "completed", result)
                self.assertEqual(len(calls), 1)
                self.assertEqual(calls[0]["timeout"], 60)

    def test_budget_after_account_switch_keeps_current_conversation_and_home(self):
        def quota(options, state, calls, clock, run_dir):
            account = "A" if len(calls) == 1 else "B"
            options.agy_home = "account-" + account
            with (run_dir / "events.jsonl").open("a", encoding="utf-8") as stream:
                stream.write(json.dumps({"type": "thread.started", "conversation_id": "conversation-" + account,
                                         "agy_home": options.agy_home}) + "\n")
            clock[0] += 40
            return {**state, "thread_id": "conversation-" + account, "failed": True, "engine": "gemini",
                    "gemini_quota_kind": "provider_permanent", "agy_leased": True, "prompt_delivered": True,
                    "error": "quota exhausted"}
        result, calls = self.execute_scenario(quota)
        self.assertEqual(len(calls), 2)
        self.assertEqual(result["error_kind"], "timeout")
        self.assertEqual(result.get("conversation_id"), "conversation-B")
        self.assertEqual(result["task_options"].get("agy_home"), "account-B")

    def test_metadata_recovers_last_conversation_for_selected_account(self):
        import codex_runner as runner
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            events = [
                {"type": "thread.started", "conversation_id": "conversation-A", "agy_home": "account-A"},
                {"type": "thread.started", "conversation_id": "conversation-B", "agy_home": "account-B"},
                {"type": "thread.started", "conversation_id": "conversation-A-later", "agy_home": "account-A"},
            ]
            (root / "events.jsonl").write_text("".join(json.dumps(event) + "\n" for event in events), encoding="utf-8")
            task = {"engine": "gemini", "agy_home": "account-B", "sandbox": "workspace-write"}
            meta = runner.job_metadata(root, task=task)
            self.assertEqual(meta["conversation_id"], "conversation-B")
            self.assertEqual(meta["task_options"]["agy_home"], "account-B")
            task["agy_home"] = "account-C"
            self.assertIsNone(runner.job_metadata(root, task=task)["conversation_id"])

    def test_status_recovery_uses_result_account_after_switch(self):
        import codex_runner as runner
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            task = {"engine": "gemini", "agy_home": "account-A", "sandbox": "workspace-write"}
            (root / "args.json").write_text(json.dumps(task), encoding="utf-8")
            events = [{"type": "thread.started", "conversation_id": "conversation-" + account,
                       "agy_home": "account-" + account} for account in ("A", "B")]
            (root / "events.jsonl").write_text("".join(json.dumps(event) + "\n" for event in events), encoding="utf-8")
            value = {"status": "failed", "error_kind": "timeout", "task_options": {"engine": "gemini", "agy_home": "account-B"}}
            result = runner.enriched_status("example", root, value)
            self.assertEqual((result["conversation_id"], result["task_options"]["agy_home"]),
                             ("conversation-B", "account-B"))

    def test_prestart_refusal_after_executed_round_resumes_same_conversation(self):
        def rounds(options, state, calls, clock, run_dir):
            if len(calls) == 1:
                options.agy_home = "account-A"
                return {**state, "engine": "gemini", "failed": True, "thread_id": "conversation-A",
                        "end_reason": "reconnect_timeout", "commands": 1, "tools_seen": 1,
                        "file_changes": [("output.txt", "modified")], "prompt_delivered": True}
            if len(calls) == 2:
                return {**state, "engine": "gemini", "failed": True, "lease_error": True,
                        "provider_not_started": True, "lease_code": "shutting_down",
                        "gemini_quota_kind": "transient", "error": "shutting_down"}
            return {**state, "completed": True, "last_text": "done"}
        result, calls = self.execute_scenario(rounds)
        self.assertEqual(result["status"], "completed", result)
        self.assertEqual(len(calls), 3)
        self.assertEqual([call["thread"] for call in calls], [None, "conversation-A", "conversation-A"])
        self.assertEqual([call["home"] for call in calls], [None, "account-A", "account-A"])


class RouterProbeReworkTests(unittest.TestCase):
    def execute_codex(self, env, *, timeout=3600, retries=2, backoff=5, action=None, clock=None):
        import codex_runner as runner
        clock = clock if clock is not None else [1000.0]
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            cwd = root / "work"
            cwd.mkdir()
            parser = runner.Parser()
            runner.add_task_arguments(parser)
            args = parser.parse_args(["--cwd", str(cwd), "--sandbox", "read-only",
                                      "--timeout", str(timeout), "--retries", str(retries),
                                      "--backoff", str(backoff)])
            calls = []
            def attempt(options, prompt, run_dir, thread_id, repeat_guard=None):
                calls.append({"timeout": options.timeout, "thread": thread_id})
                if action is None:
                    return {**runner.attempt_state(thread_id), "completed": True, "last_text": "done"}
                return action(options, runner.attempt_state(thread_id), calls, clock, run_dir)
            run_dir = root / "job"
            with mock.patch.dict(os.environ, {"CODEX_RUNNER_ROUTER_URL": "", "CODEX_RUNNER_ROUTE_URL": "", **env}), \
                    mock.patch.object(runner, "HOME", root / "home"), \
                    mock.patch.object(runner, "run_attempt", side_effect=attempt), \
                    mock.patch.object(runner, "time", wraps=time) as runner_clock:
                runner_clock.monotonic.side_effect = lambda: clock[0]
                runner_clock.sleep.side_effect = lambda s: clock.__setitem__(0, clock[0] + s)
                result = runner.execute(args, "original task", run_dir)
            events = [json.loads(line) for line in (run_dir / "events.jsonl").read_text("utf-8").splitlines()]
            return result, calls, events

    def test_router_probe_timeout_and_failure_stage_diagnostics(self):
        import codex_runner as runner
        clock = [500.0]
        with mock.patch.dict(os.environ, {
                "CODEX_RUNNER_ROUTER_URL": "",
                "CODEX_RUNNER_ROUTE_URL": "http://user:secret@127.0.0.1:3426/v1",
        }), mock.patch.object(runner.time, "monotonic", side_effect=lambda: clock[0]), \
                mock.patch.object(runner.http.client, "HTTPConnection") as connect:
            def slow_connect():
                clock[0] += 5.0
                raise TimeoutError("connect timed out")
            connect.return_value.connect.side_effect = slow_connect
            self.assertFalse(runner.router_reachable())
            self.assertEqual(connect.call_args.kwargs.get("timeout"), 5.0)
            probe = runner.probe_router()
            self.assertFalse(probe["ok"])
            self.assertEqual(probe["method"], "HTTP")
            self.assertEqual(probe["target"], "http://127.0.0.1:3426/")
            self.assertEqual(probe["stage"], "connect")
            self.assertEqual(probe["failure"], "connect_timeout")
            self.assertEqual(probe["elapsed_ms"], 5000.0)
            self.assertNotIn("secret", json.dumps(probe))

            connect.return_value.connect.side_effect = None
            def slow_headers():
                clock[0] += 5.0
                raise TimeoutError("timed out")
            connect.return_value.getresponse.side_effect = slow_headers
            probe = runner.probe_router()
            self.assertFalse(probe["ok"])
            self.assertEqual(probe["method"], "HTTP")
            self.assertEqual(probe["target"], "http://127.0.0.1:3426/")
            self.assertEqual(probe["stage"], "response_headers")
            self.assertEqual(probe["failure"], "response_header_timeout")
            self.assertEqual(probe["elapsed_ms"], 5000.0)

        with mock.patch.dict(os.environ, {
                "CODEX_RUNNER_ROUTER_URL": "http://user:secret@127.0.0.1:3425",
                "CODEX_RUNNER_ROUTE_URL": "",
        }), mock.patch.object(runner.time, "monotonic", side_effect=lambda: clock[0]), \
                mock.patch.object(runner.socket, "create_connection") as tcp:
            def slow_tcp(*args, **kwargs):
                clock[0] += 5.0
                raise TimeoutError("connect timed out")
            tcp.side_effect = slow_tcp
            probe = runner.probe_router()
            self.assertEqual(tcp.call_args.kwargs.get("timeout"), 5.0)
            self.assertFalse(probe["ok"])
            self.assertEqual(probe["method"], "TCP")
            self.assertEqual(probe["target"], "127.0.0.1:3425")
            self.assertEqual(probe["stage"], "connect")
            self.assertEqual(probe["failure"], "connect_timeout")
            self.assertEqual(probe["elapsed_ms"], 5000.0)
            self.assertNotIn("secret", json.dumps(probe))

    def test_router_probe_real_socket_distinguishes_response_header_timeout(self):
        import socket
        import threading
        import codex_runner as runner

        accepted = Event()
        release = Event()
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as server:
            server.bind(("127.0.0.1", 0))
            server.listen(1)
            port = server.getsockname()[1]

            def hold_open():
                try:
                    conn, _ = server.accept()
                except OSError:
                    return
                accepted.set()
                try:
                    release.wait(5)
                finally:
                    conn.close()

            worker = threading.Thread(target=hold_open, daemon=True)
            worker.start()
            try:
                with mock.patch.dict(os.environ, {
                        "CODEX_RUNNER_ROUTER_URL": "",
                        "CODEX_RUNNER_ROUTE_URL": f"http://127.0.0.1:{port}/v1",
                }):
                    probe = runner.probe_router(timeout=0.25)
            finally:
                release.set()
                worker.join(timeout=2)
        self.assertTrue(accepted.is_set())
        self.assertFalse(probe["ok"])
        self.assertEqual(probe["method"], "HTTP")
        self.assertEqual(probe["target"], f"http://127.0.0.1:{port}/")
        self.assertEqual(probe["stage"], "response_headers")
        self.assertEqual(probe["failure"], "response_header_timeout")
        self.assertGreaterEqual(probe["elapsed_ms"], 150.0)

    def test_router_down_60s_probe_budget_diagnostics_and_retry_isolation(self):
        import codex_runner as runner
        route = {"CODEX_RUNNER_ROUTE_URL": "http://127.0.0.1:3426/v1"}

        # 1) Sustained outage uses ~60s probe budget (~5s per probe + 5s interval -> 6 probes / 55s)
        #    and records target, HTTP/TCP method, timeout stage, and per-probe elapsed_ms in result & events.
        clock = [1000.0]
        timeouts_seen = []
        with mock.patch.object(runner.http.client, "HTTPConnection") as connect:
            def make_conn(host, port, timeout=None):
                timeouts_seen.append(timeout)
                conn = mock.Mock()
                def slow_headers():
                    clock[0] += timeout
                    raise TimeoutError("timed out")
                conn.getresponse.side_effect = slow_headers
                return conn
            connect.side_effect = make_conn
            result, calls, events = self.execute_codex(route, timeout=3600, retries=2, backoff=5, clock=clock)
        self.assertEqual(result["error_kind"], "router_down")
        self.assertEqual(calls, [])
        self.assertEqual(len(timeouts_seen), 6)
        self.assertTrue(all(t == 5.0 for t in timeouts_seen), timeouts_seen)
        self.assertGreaterEqual(clock[0] - 1000.0, 50.0)
        self.assertLessEqual(clock[0] - 1000.0, 60.0)
        self.assertTrue(result.get("retry_budget_exhausted"))
        self.assertEqual(result["router_probe"]["method"], "HTTP")
        self.assertEqual(result["router_probe"]["target"], "http://127.0.0.1:3426/")
        self.assertEqual(result["router_probe"]["failure"], "response_header_timeout")
        self.assertEqual(len(result["router_probes"]), 6)
        self.assertEqual([p["elapsed_ms"] for p in result["router_probes"]], [5000.0] * 6)
        retry_events = [e for e in events if e.get("type") == "runner.phase" and e.get("phase") == "retry_wait"]
        final_events = [e for e in events if e.get("type") == "runner.phase" and e.get("phase") == "finalizing"]
        self.assertEqual(len(retry_events), 5)
        self.assertEqual(retry_events[0]["router_probe"]["failure"], "response_header_timeout")
        self.assertEqual(retry_events[0]["router_probe"]["target"], "http://127.0.0.1:3426/")
        self.assertEqual(len(final_events[-1]["router_probes"]), 6)

        # 2) Router recovers after 4 failed probes (~35s), then Codex still gets its full --retries 2 budget.
        clock = [2000.0]
        probe_count = [0]
        def transient_twice(options, state, calls, clk, run_dir):
            if len(calls) <= 2:
                return {**state, "failed": True, "error": "temporary 503"}
            return {**state, "completed": True, "last_text": "recovered"}
        with mock.patch.object(runner.http.client, "HTTPConnection") as connect:
            def recover_on_5(host, port, timeout=None):
                probe_count[0] += 1
                conn = mock.Mock()
                if probe_count[0] <= 4:
                    def slow_headers():
                        clock[0] += timeout
                        raise TimeoutError("timed out")
                    conn.getresponse.side_effect = slow_headers
                return conn
            connect.side_effect = recover_on_5
            result, calls, _ = self.execute_codex(route, timeout=3600, retries=2, backoff=5,
                                                  action=transient_twice, clock=clock)
        self.assertEqual(result["status"], "completed", result)
        self.assertEqual(len(calls), 3)

        # 3) Remaining task budget (<60s) caps router probing cleanly.
        clock = [3000.0]
        with mock.patch.object(runner.http.client, "HTTPConnection") as connect:
            def always_slow(host, port, timeout=None):
                conn = mock.Mock()
                def slow_headers():
                    clock[0] += timeout
                    raise TimeoutError("timed out")
                conn.getresponse.side_effect = slow_headers
                return conn
            connect.side_effect = always_slow
            result, calls, _ = self.execute_codex(route, timeout=15, retries=2, backoff=5, clock=clock)
        self.assertEqual(result["error_kind"], "router_down")
        self.assertEqual(calls, [])
        self.assertLessEqual(clock[0] - 3000.0, 15.0)
        self.assertEqual(len(result["router_probes"]), 2)
        self.assertTrue(result.get("retry_budget_exhausted"))


class TerminalFailureTests(unittest.TestCase):
    def run_events(self, notifications, engine="codex"):
        import agy_runner
        import codex_runner

        events = codex_runner.queue.Queue()
        for event in notifications:
            events.put(((json.dumps(event) + "\n").encode(), None, time.time_ns()))
        now = [100.0]
        get = events.get

        def next_line(timeout):
            now[0] += 1
            return get(block=False)

        args = SimpleNamespace(cwd=".", sandbox="workspace-write", engine=engine,
                               agy_command="fake", timeout=20,
                               reconnect_timeout=8, idle_timeout=15, exit_grace=2)
        proc = mock.Mock(pid=123)
        brain = mock.Mock()
        brain.poll_activity.return_value = None
        brain.finished_report.return_value = None
        with tempfile.TemporaryDirectory() as directory, \
                mock.patch.object(codex_runner, "IS_WIN", False), \
                mock.patch.object(codex_runner, "build_command", return_value=(["fake"], {})), \
                mock.patch.object(agy_runner, "build_command", return_value=(["fake"], {})), \
                mock.patch.object(codex_runner, "stagger_agy_launch"), \
                mock.patch.object(codex_runner, "AgyBrainMonitor", return_value=brain), \
                mock.patch.object(codex_runner, "time", SimpleNamespace(monotonic=lambda: now[0])), \
                mock.patch.object(codex_runner, "acquire_file_lock"), \
                mock.patch.object(codex_runner, "record_pid"), \
                mock.patch.object(codex_runner.subprocess, "Popen", return_value=proc), \
                mock.patch.object(codex_runner.threading, "Thread"), \
                mock.patch.object(codex_runner.queue, "Queue", return_value=events), \
                mock.patch.object(events, "get", side_effect=next_line), \
                mock.patch.object(codex_runner, "stop_attempt") as stop:
            result = codex_runner.run_process(args, "test", Path(directory), None)
        stop.assert_called()
        return result, now[0] - 100

    def assert_terminal_failure(self, notifications):
        result, elapsed = self.run_events(notifications)
        self.assertTrue(result["failed"])
        self.assertFalse(result["completed"])
        self.assertIsNone(result["end_reason"])
        self.assertTrue(result["forced_exit"])
        self.assertEqual(result["error"], "provider unavailable")
        self.assertLess(elapsed, 8)
        self.assertNotIn("gemini_quota_kind", result)

    def test_codex_terminal_failure_uses_exit_grace(self):
        self.assert_terminal_failure([
            {"type": "turn.failed", "error": {"message": "provider unavailable"}},
        ])

    def test_codex_terminal_failure_after_reconnect_uses_exit_grace(self):
        self.assert_terminal_failure([
            {"type": "error", "message": "Reconnecting... 1/5"},
            {"type": "turn.failed", "error": {"message": "provider unavailable"}},
        ])

    def test_ordinary_errors_can_recover_after_exit_grace(self):
        result, elapsed = self.run_events([
            *({"type": "error", "message": f"Reconnecting... {i}/5"} for i in range(1, 6)),
            {"type": "turn.completed", "usage": {"input_tokens": 1}},
        ])
        self.assertTrue(result["completed"])
        self.assertFalse(result["failed"])
        self.assertIsNone(result["end_reason"])
        self.assertEqual(result["usage"], {"input_tokens": 1})
        self.assertGreater(elapsed, 5)

    def test_ordinary_error_keeps_reconnect_timeout(self):
        result, elapsed = self.run_events([
            {"type": "error", "message": "Reconnecting... 1/5"},
        ])
        self.assertEqual(result["end_reason"], "reconnect_timeout")
        self.assertFalse(result["failed"])
        self.assertFalse(result["completed"])
        self.assertFalse(result["forced_exit"])
        self.assertGreater(elapsed, 8)

    def test_gemini_terminal_failure_preserves_retry_after_ms(self):
        result, elapsed = self.run_events([
            {"type": "turn.failed", "error": {
                "message": "provider unavailable", "quota_kind": "rate_limit",
                "retry_after_ms": 12000,
            }},
        ], engine="gemini")
        self.assertTrue(result["failed"])
        self.assertFalse(result["completed"])
        self.assertIsNone(result["end_reason"])
        self.assertTrue(result["forced_exit"])
        self.assertEqual(result["error"], "provider unavailable")
        self.assertEqual(result["gemini_quota_kind"], "rate_limit")
        self.assertEqual(result["retry_after_ms"], 12000)
        self.assertLess(elapsed, 8)


class MetricsLedgerTests(unittest.TestCase):
    def setUp(self):
        sys.path.insert(0, str(RUNNER.parent))
        import codex_runner
        self.runner = codex_runner
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name) / "home"
        self.home.mkdir(parents=True, exist_ok=True)

    def tearDown(self):
        self.tmp.cleanup()

    def _make_job_dir(self, job_id, *, args_data=None, events=None, subdir="jobs"):
        job_dir = self.home / subdir / job_id
        job_dir.mkdir(parents=True, exist_ok=True)
        if args_data is not None:
            (job_dir / "args.json").write_text(json.dumps(args_data), encoding="utf-8")
        if events is not None:
            lines = "\n".join(json.dumps(ev) for ev in events) + "\n"
            (job_dir / "events.jsonl").write_text(lines, encoding="utf-8")
        return job_dir

    def _read_ledger(self, prefix):
        metrics_dir = self.home / "metrics"
        if not metrics_dir.is_dir():
            return []
        records = []
        for path in sorted(metrics_dir.glob(f"{prefix}-*.jsonl")):
            for line in path.read_text(encoding="utf-8").splitlines():
                if line.strip():
                    records.append(json.loads(line))
        return records

    def test_live_ledger_maps_codex_token_counts_without_overwriting_native_zero(self):
        job = self._make_job_dir("codex", args_data={"engine": "codex"})
        usage = {"input_tokens": 20, "output_tokens": 4, "cached_input_tokens": 8, "reasoning_output_tokens": 2}
        for fields, expected in (({}, (8, 2)), ({"cache_read_tokens": 0, "thinking_tokens": 0}, (0, 0))):
            record = self.runner.build_job_metrics_record(job, {"status": "failed", "usage": {**usage, **fields}})
            self.assertEqual((record["cache_read_tokens"], record["thinking_tokens"]), expected)
            self.assertIsNone(record["total_tokens"])

    def test_completed_failed_cancelled_and_review_write_ledger(self):
        cr = self.runner
        base_ts = time.time() - 90.0
        with mock.patch.object(cr, "HOME", self.home):
            # 1. Completed exec job with phase waits, update_steps, account_switch, and sensitive fields to omit
            completed_dir = self._make_job_dir(
                "20261205-100000-aaa111",
                args_data={
                    "cwd": "/tmp/repo",
                    "engine": "gemini",
                    "model": "gemini-4-neon-high",
                    "sandbox": "danger-full-access",
                    "max_engine_running": 18,
                    "agy_home": r"D:\software\DeepSeekHarness-ASA\data\user\.dsh\agy-accounts\acc_secret_001",
                    "context": {
                        "owner": "session-test-1",
                        "write": True,
                        "task": "very long prompt text that must not appear in metrics",
                        "acceptance": ["item 1"],
                        "dispatcher": {"version": "0.9.243", "revision": "5d7cb4732cb1", "pid": 123},
                        "continuation": {"parent_job_id": "20261205-090000-000000", "answers": [], "resolution": "retry"},
                        "routing": {"speculative_on": ["20261205-095000-111111"], "ab": True},
                    },
                },
                events=[
                    {"type": "runner.phase", "attempt": 0, "phase": "lock_wait", "time": base_ts + 0.0},
                    {"type": "runner.phase", "attempt": 0, "phase": "engine_wait", "time": base_ts + 5.0},
                    {"type": "runner.phase", "attempt": 1, "phase": "lease_wait", "time": base_ts + 12.5},
                    {"type": "runner.phase", "attempt": 1, "phase": "gemini_running", "time": base_ts + 15.0, "lease_wait_s": 2.5},
                    {"type": "agy.progress", "event": "step_update", "tool": "update_steps"},
                    {"type": "agy.progress", "event": "step_update", "tool": "update_steps"},
                    {"type": "runner.phase", "attempt": 1, "phase": "account_switch", "reason": "provider_permanent", "time": base_ts + 35.0},
                    {"type": "runner.phase", "attempt": 1, "phase": "retry_wait", "reason": "rate_limit", "time": base_ts + 36.0},
                    {"type": "runner.phase", "attempt": 2, "phase": "gemini_running", "time": base_ts + 46.0},
                    {"type": "agy.progress", "event": "step_update", "tool": "update_steps"},
                    {"type": "runner.phase", "attempt": 2, "phase": "finalizing", "time": base_ts + 86.0},
                    {"type": "runner.phase", "attempt": 2, "phase": "cleanup_wait", "time": base_ts + 87.0},
                ],
            )
            os.utime(completed_dir / "args.json", (base_ts, base_ts))
            completed_result = {
                "status": "completed",
                "cwd": "/tmp/repo",
                "duration_s": 90.0,
                "finished_at": base_ts + 90.0,
                "attempts": 2,
                "conversation_id": "conv-123",
                "report_status": "valid",
                "criteria_counts": {"met": 3, "not_met": 0, "blocked": 0},
                "commands_run": 4,
                "files_changed_total": 2,
                "final_message": "HUGE FINAL MESSAGE THAT MUST NOT BE STORED",
                "diff": "HUGE DIFF THAT MUST NOT BE STORED",
                "task_options": {
                    "engine": "gemini",
                    "model": "gemini-4-neon-high",
                    "agy_home": r"D:\software\DeepSeekHarness-ASA\data\user\.dsh\agy-accounts\acc_secret_002",
                },
                "usage": {
                    "input_tokens": 1000, "output_tokens": 200, "thinking_tokens": 50,
                    "cache_read_tokens": 5000, "total_tokens": 1200,
                },
            }
            cr.write_result(completed_dir, completed_result)
            # Align result.json mtime only after write_result; test uses wall from finished_at - started_at

            # 2. Failed verify job (with infra_failure)
            failed_dir = self._make_job_dir(
                "20261205-101000-bbb222",
                args_data={
                    "cwd": "/tmp/repo",
                    "engine": "gemini",
                    "model": "gemini-4-neon-high",
                    "sandbox": "read-only",
                    "context": {
                        "owner": "session-test-1",
                        "write": False,
                        "verification_of": "20261205-100000-aaa111",
                        "dispatcher": {"version": "0.9.243", "revision": "5d7cb4732cb1"},
                    },
                },
                events=[
                    {"type": "runner.phase", "attempt": 1, "phase": "gemini_running", "time": base_ts + 100.0},
                    {"type": "runner.phase", "attempt": 1, "phase": "finalizing", "reason": "rate_limit", "time": base_ts + 110.0},
                ],
            )
            os.utime(failed_dir / "args.json", (base_ts + 100.0, base_ts + 100.0))
            cr.write_result(failed_dir, {
                "status": "failed", "error_kind": "rate_limit", "infra_failure": True,
                "attempts": 1, "duration_s": 12.0,
            })

            # 3. Cancelled job
            cancelled_dir = self._make_job_dir(
                "20261205-102000-ccc333",
                args_data={
                    "cwd": "/tmp/repo", "engine": "codex", "model": "gpt-5.4",
                    "context": {"owner": "session-test-2", "write": True},
                },
                events=[
                    {"type": "runner.phase", "attempt": 1, "phase": "codex_running", "time": base_ts + 200.0},
                ],
            )
            os.utime(cancelled_dir / "args.json", (base_ts + 200.0, base_ts + 200.0))
            cr.write_result(cancelled_dir, {"status": "cancelled", "duration_s": 5.0})

            # 4. Windows direct-write branch in write_task_result
            win_dir = self._make_job_dir(
                "20261205-102500-ddd444",
                args_data={
                    "cwd": "/tmp/repo", "engine": "codex", "model": "gpt-5.4",
                    "context": {"owner": "session-test-2", "write": True},
                },
                events=[
                    {"type": "runner.phase", "attempt": 1, "phase": "codex_running", "time": base_ts + 250.0},
                ],
            )
            os.utime(win_dir / "args.json", (base_ts + 250.0, base_ts + 250.0))
            win_args = SimpleNamespace(windows_job=999)
            fake_winapi = SimpleNamespace(CloseHandle=mock.Mock())
            with mock.patch.object(cr, "IS_WIN", True), \
                    mock.patch.object(cr, "_winapi", fake_winapi, create=True), \
                    mock.patch.object(cr, "acquire_file_lock", return_value=nullcontext()), \
                    mock.patch.object(cr, "set_windows_job_kill_on_close"), \
                    mock.patch.object(cr, "clear_attempt_record"):
                cr.write_task_result(win_args, win_dir, {
                    "status": "completed", "report_status": "valid", "duration_s": 8.0,
                })

            # 5. Synchronous runs/ dir must NOT be recorded in jobs ledger
            run_dir = self._make_job_dir("20261205-103000-run001", events=[], subdir="runs")
            cr.write_result(run_dir, {"status": "completed", "duration_s": 3.0})

            # 6. Review job writes to reviews ledger
            review_args = SimpleNamespace(job_id="20261205-100000-aaa111", reviewer="session-test-1")
            review_payload = {"status": "needs_changes", "notes": "fix lint"}
            with mock.patch.object(cr, "validate_review"):
                cr.review_job(review_args, review_payload)
                cr.review_job(review_args, {"status": "verified", "notes": "ok"})

        jobs = self._read_ledger("jobs")
        by_id = {row["job_id"]: row for row in jobs}
        self.assertEqual(set(by_id.keys()), {
            "20261205-100000-aaa111",
            "20261205-101000-bbb222",
            "20261205-102000-ccc333",
            "20261205-102500-ddd444",
        })
        c = by_id["20261205-100000-aaa111"]
        self.assertEqual(c["source"], "live")
        self.assertEqual(c["status"], "completed")
        self.assertEqual(c["job_kind"], "exec")
        self.assertEqual(c["agy_account"], "acc_secret_002")
        self.assertNotIn("D:\\", json.dumps(c))
        self.assertNotIn("HUGE FINAL MESSAGE", json.dumps(c))
        self.assertNotIn("HUGE DIFF", json.dumps(c))
        self.assertNotIn("very long prompt text", json.dumps(c))
        self.assertAlmostEqual(c["lock_wait_s"], 5.0, places=2)
        self.assertAlmostEqual(c["engine_wait_s"], 7.5, places=2)
        self.assertAlmostEqual(c["lease_wait_s"], 2.5, places=2)
        self.assertAlmostEqual(c["retry_wait_s"], 10.0, places=2)
        self.assertAlmostEqual(c["running_s"], 60.0, places=2)
        self.assertEqual(c["account_switches"], 1)
        self.assertEqual(c["update_steps_events"], 3)
        self.assertEqual(c["dispatcher_version"], "0.9.243")
        self.assertEqual(c["dispatcher_revision"], "5d7cb4732cb1")
        self.assertEqual(c["parent_job_id"], "20261205-090000-000000")
        self.assertEqual(c["speculative_on"], ["20261205-095000-111111"])
        self.assertTrue(c["ab"])
        self.assertEqual(c["input_tokens"], 1000)
        self.assertEqual(c["total_tokens"], 1200)
        self.assertAlmostEqual(c["wall_duration_s"], 90.0, places=2)
        self.assertAlmostEqual(c["exec_duration_s"], 65.0, places=2)
        self.assertAlmostEqual(c["finalizing_s"], 1.0, places=2)
        self.assertAlmostEqual(c["cleanup_wait_s"], 3.0, places=2)

        f = by_id["20261205-101000-bbb222"]
        self.assertEqual(f["status"], "failed")
        self.assertEqual(f["job_kind"], "verify")
        self.assertEqual(f["error_kind"], "rate_limit")
        self.assertTrue(f["infra_failure"])

        x = by_id["20261205-102000-ccc333"]
        self.assertEqual(x["status"], "cancelled")

        w = by_id["20261205-102500-ddd444"]
        self.assertEqual(w["status"], "completed")

        reviews = self._read_ledger("reviews")
        self.assertEqual(len(reviews), 2)
        self.assertEqual([r["status"] for r in reviews], ["needs_changes", "verified"])
        self.assertEqual([r["review_index"] for r in reviews], [1, 2])
        self.assertTrue(all(r["job_id"] == "20261205-100000-aaa111" for r in reviews))

    def test_prune_storage_and_prune_old_preserve_metrics(self):
        cr = self.runner
        with mock.patch.object(cr, "HOME", self.home):
            job_dir = self._make_job_dir(
                "20261001-100000-old001",
                args_data={"cwd": "/tmp/repo", "engine": "codex", "context": {"owner": "s1", "write": True}},
                events=[{"type": "runner.phase", "attempt": 1, "phase": "codex_running", "time": time.time() - 40 * 86400}],
            )
            (job_dir / "big.bin").write_bytes(b"x" * (2 * 1024 * 1024))
            cr.write_result(job_dir, {"status": "completed", "duration_s": 10.0})
            old_ts = time.time() - 40 * 86400
            os.utime(job_dir / "result.json", (old_ts, old_ts))

            metrics_files_before = sorted((self.home / "metrics").glob("*.jsonl"))
            self.assertTrue(metrics_files_before)
            snapshot_before = {p.name: p.read_bytes() for p in metrics_files_before}

            cr.prune_storage(0.5)
            self.assertFalse(job_dir.exists())

            # Also verify prune_old leaves metrics untouched
            job_dir2 = self._make_job_dir(
                "20261002-100000-old002",
                args_data={"cwd": "/tmp/repo", "engine": "codex", "context": {"owner": "s1", "write": True}},
                events=[],
            )
            cr.write_result(job_dir2, {"status": "completed", "duration_s": 10.0})
            os.utime(job_dir2 / "result.json", (old_ts, old_ts))
            cr.prune_old("jobs")
            self.assertFalse(job_dir2.exists())

            metrics_after = {p.name: p.read_bytes() for p in (self.home / "metrics").glob("*.jsonl")}
            for name, content in snapshot_before.items():
                self.assertIn(name, metrics_after)
                self.assertTrue(metrics_after[name].startswith(content))

    def test_metrics_write_exception_does_not_affect_job_or_review(self):
        cr = self.runner
        with mock.patch.object(cr, "HOME", self.home):
            job_dir = self._make_job_dir(
                "20261205-110000-err001",
                args_data={
                    "cwd": "/tmp/repo", "engine": "codex",
                    "context": {"owner": "s1", "task": "t", "acceptance": ["a"], "write": True},
                },
                events=[],
            )
            with mock.patch.object(cr, "_append_metrics_line", side_effect=OSError("disk full")):
                cr.write_result(job_dir, {"status": "completed", "duration_s": 5.0})
            saved = json.loads((job_dir / "result.json").read_text(encoding="utf-8"))
            self.assertEqual(saved["status"], "completed")

            review_args = SimpleNamespace(job_id="20261205-110000-err001", reviewer="s1")
            with mock.patch.object(cr, "validate_review"), \
                    mock.patch.object(cr, "_append_metrics_line", side_effect=RuntimeError("boom")):
                status = cr.review_job(review_args, {"status": "verified"})
            self.assertEqual(status["verification_status"], "verified")

    def submit_metrics_review(self, args, status):
        mark = "met" if status == "verified" else "not_met"
        return self.runner.review_job(args, {"status": status, "notes": "", "accepted_deviations": [],
                                             "criteria": [{"index": 1, "status": mark, "evidence": "checked"}]})

    def test_metrics_lock_timeout_defers_pruning_until_job_and_reviews_are_recorded(self):
        runner = self.runner
        original_lock = runner.acquire_file_lock

        def busy_ledger(path, blocking=False):
            if path.name == "ledger.lock":
                return None
            return original_lock(path, blocking=blocking)

        for cleanup in ("age", "storage"):
            with self.subTest(cleanup=cleanup), mock.patch.object(runner, "HOME", self.home):
                directory = self._make_job_dir("pending-" + cleanup)
                args = SimpleNamespace(job_id=directory.name, reviewer="owner")
                messages = io.StringIO()
                with mock.patch.object(runner, "acquire_file_lock", side_effect=busy_ledger), \
                        mock.patch.object(runner.time, "monotonic", side_effect=[0, 2.1] * 3), \
                        mock.patch.object(sys, "stderr", messages):
                    runner.write_result(directory, {"status": "completed", "duration_s": 10, "context": {"acceptance": ["item"]}})
                    self.submit_metrics_review(args, "needs_changes")
                    reviewed = self.submit_metrics_review(args, "verified")
                self.assertEqual(reviewed["verification_status"], "verified")
                self.assertEqual(json.loads((directory / "result.json").read_text("utf-8"))["status"], "completed")
                self.assertEqual(messages.getvalue().count("TimeoutError"), 3)
                pending = directory / "metrics.pending"
                self.assertEqual(sorted(marker.name for marker in pending.iterdir()), ["job", "review-1", "review-2"])
                self.assertTrue(all("TimeoutError" in marker.read_text("utf-8") for marker in pending.iterdir()))
                old = time.time() - runner.PRUNE_TTL - 86400
                os.utime(directory / "result.json", (old, old))

                def prune():
                    if cleanup == "age":
                        runner.prune_old("jobs")
                    else:
                        runner.prune_storage(0)

                with mock.patch.object(runner, "acquire_file_lock", side_effect=busy_ledger), \
                        mock.patch.object(runner.time, "monotonic", side_effect=[0, 2.1]), \
                        mock.patch.object(sys, "stderr", io.StringIO()):
                    prune()
                self.assertTrue((directory / "reviews.json").is_file())
                prune()
                self.assertFalse(directory.exists())
                jobs = [row for row in self._read_ledger("jobs") if row["job_id"] == directory.name]
                reviews = [row for row in self._read_ledger("reviews") if row["job_id"] == directory.name]
                self.assertEqual([row["status"] for row in jobs], ["completed"])
                self.assertEqual([(row["review_index"], row["status"]) for row in reviews],
                                 [(1, "needs_changes"), (2, "verified")])

    def test_metrics_pruning_waits_for_unsettled_review(self):
        runner = self.runner
        with mock.patch.object(runner, "HOME", self.home):
            for cleanup in ("age", "storage"):
                with self.subTest(cleanup=cleanup):
                    directory = self._make_job_dir("reviewing-" + cleanup)
                    runner.write_result(directory, {"status": "completed"})
                    old = time.time() - runner.PRUNE_TTL - 86400
                    os.utime(directory / "result.json", (old, old))
                    with runner.acquire_file_lock(directory / "reviews.lock", blocking=True):
                        if cleanup == "age":
                            runner.prune_old("jobs")
                        else:
                            runner.prune_storage(0)
                        self.assertTrue((directory / "result.json").is_file())

    def test_metrics_retry_recovers_earlier_review_without_repeating_successes(self):
        runner = self.runner
        directory = self._make_job_dir("partial-review", args_data={
            "cwd": str(self.home), "context": {"owner": "owner", "task": "verify the item", "acceptance": ["item"], "write": True}})
        args = SimpleNamespace(job_id=directory.name, reviewer="owner")
        with mock.patch.object(runner, "HOME", self.home):
            runner.write_result(directory, {"status": "completed"})
            with mock.patch.object(runner, "_append_metrics_line", side_effect=TimeoutError("ledger lock")), \
                    mock.patch.object(sys, "stderr", io.StringIO()):
                self.submit_metrics_review(args, "needs_changes")
            self.submit_metrics_review(args, "verified")
            runner.prune_old("jobs")
            runner.prune_old("jobs")
        self.assertTrue(directory.is_dir())
        self.assertFalse((directory / "metrics.pending").exists())
        self.assertEqual(len(self._read_ledger("jobs")), 1)
        self.assertEqual(sorted(row["review_index"] for row in self._read_ledger("reviews")), [1, 2])

    def test_review_cannot_commit_between_metrics_check_and_removal(self):
        runner = self.runner
        acquire = runner.acquire_file_lock
        remove = shutil.rmtree
        with mock.patch.object(runner, "HOME", self.home), ThreadPoolExecutor(max_workers=1) as pool:
            for cleanup in ("age", "storage"):
                for legacy in (False, True):
                    with self.subTest(cleanup=cleanup, legacy=legacy):
                        directory = self._make_job_dir(f"race-{cleanup}-{legacy}")
                        runner.write_result(directory, {"status": "completed", "context": {"acceptance": ["item"]}})
                        os.utime(directory / "result.json", (1, 1))
                        if legacy:
                            (directory / "reviews.lock").touch()
                        args = SimpleNamespace(job_id=directory.name, reviewer="owner")
                        reached = Event()
                        inside = []
                        attempts = []

                        def observe_lock(path, blocking=False):
                            handle = acquire(path)
                            if handle is None and blocking:
                                reached.set()
                                return acquire(path, blocking=True)
                            if Path(path).parent == directory and handle is not None:
                                inside.append(handle)
                            return handle

                        def submit():
                            try:
                                self.submit_metrics_review(args, "verified")
                                return True
                            except (ValueError, FileNotFoundError):
                                return False
                            finally:
                                reached.set()

                        def race(path, **kwargs):
                            self.assertTrue(all(handle.closed for handle in inside))
                            attempts.append(pool.submit(submit))
                            self.assertTrue(reached.wait(5))
                            return remove(path, **kwargs)

                        with mock.patch.object(runner, "acquire_file_lock", observe_lock), \
                                mock.patch.object(runner, "_append_metrics_line", side_effect=TimeoutError()), \
                                mock.patch.object(shutil, "rmtree", race), mock.patch.object(sys, "stderr", io.StringIO()):
                            if cleanup == "age":
                                runner.prune_old("jobs")
                            else:
                                runner.prune_storage(0)
                            self.assertEqual(len(attempts), 1)
                            self.assertFalse(attempts[0].result(timeout=5), "review committed during removal")
                        self.assertFalse(directory.exists())

    def test_metrics_missing_markers_cannot_lose_job_or_earlier_review(self):
        runner = self.runner
        mkdir = Path.mkdir

        def full(path, *args, **kwargs):
            if path.name == "metrics.pending":
                raise OSError(errno.ENOSPC, "full")
            return mkdir(path, *args, **kwargs)

        with mock.patch.object(runner, "HOME", self.home):
            for cleanup in ("age", "storage"):
                with self.subTest(cleanup=cleanup):
                    directory = self._make_job_dir("unmarked-" + cleanup)
                    args = SimpleNamespace(job_id=directory.name, reviewer="owner")
                    errors = io.StringIO()
                    with mock.patch.object(Path, "mkdir", full), mock.patch.object(sys, "stderr", errors), \
                            mock.patch.object(runner, "_append_metrics_line", side_effect=TimeoutError()):
                        runner.write_result(directory, {"status": "completed", "context": {"acceptance": ["item"]}})
                        self.submit_metrics_review(args, "needs_changes")
                    self.assertEqual(errors.getvalue().count("pending marker failed"), 2)
                    self.submit_metrics_review(args, "verified")
                    self.assertFalse((directory / "metrics.pending").exists())
                    os.utime(directory / "result.json", (1, 1))
                    if cleanup == "age":
                        runner.prune_old("jobs")
                    else:
                        runner.prune_storage(0)
                    self.assertFalse(directory.exists())
                    jobs = [row for row in self._read_ledger("jobs") if row["job_id"] == directory.name]
                    reviews = [row for row in self._read_ledger("reviews") if row["job_id"] == directory.name]
                    self.assertEqual((len(jobs), sorted(row["review_index"] for row in reviews)), (1, [1, 2]))

    def test_metrics_legacy_prune_checks_each_ledger_once_and_only_fills_gaps(self):
        runner = self.runner
        reads = []
        original = io.open

        def count_reads(path, mode="r", *args, **kwargs):
            if "r" in mode and str(path).endswith(".jsonl") and Path(path).parent == self.home / "metrics":
                reads.append(Path(path).name)
            return original(path, mode, *args, **kwargs)

        with mock.patch.object(runner, "HOME", self.home):
            current = self._make_job_dir("current")
            runner.write_result(current, {"status": "completed", "context": {"acceptance": ["item"]}})
            self.submit_metrics_review(SimpleNamespace(job_id=current.name, reviewer="owner"), "verified")
            job, = self._read_ledger("jobs")
            review, = self._read_ledger("reviews")
            os.utime(current / "result.json", (1, 1))
            with mock.patch("builtins.open", count_reads), mock.patch.object(io, "open", count_reads), \
                    mock.patch.object(runner, "extract_phase_timings") as timings:
                runner.prune_old("jobs")
                timings.assert_not_called()
            self.assertFalse(current.exists())
            self.assertEqual(reads, [])
            for index in range(3):
                directory = self._make_job_dir(f"legacy-{index}")
                result = {"status": "completed", "context": {"acceptance": ["item"]}}
                if index:
                    result["finished_at"] = job["finished_at"]
                (directory / "result.json").write_text(json.dumps(result))
                entry = {"time": review["reviewed_at"], "reviewer": "owner", "status": "verified", "notes": "",
                         "accepted_deviations": [], "criteria": [{"index": 1, "status": "met", "evidence": "checked"}]}
                (directory / "reviews.json").write_text(json.dumps({"history": [entry], "latest": entry}))
                runner.append_metrics_rows(self.home / "metrics", next((self.home / "metrics").glob("jobs-*.jsonl")).name,
                                           [{**job, "job_id": directory.name}])
                if index != 2:
                    runner.append_metrics_rows(self.home / "metrics", next((self.home / "metrics").glob("reviews-*.jsonl")).name,
                                               [{**review, "job_id": directory.name}])
            with mock.patch("builtins.open", count_reads), mock.patch.object(io, "open", count_reads):
                runner.prune_old("jobs")
                self.assertEqual(reads, [])
                for directory in (self.home / "jobs").iterdir():
                    os.utime(directory / "result.json", (1, 1))
                runner.prune_old("jobs")
            self.assertEqual(list((self.home / "jobs").iterdir()), [])
            self.assertEqual(len(reads), len(set(reads)))
            self.assertEqual(len(self._read_ledger("jobs")), 4)
            self.assertEqual(len(self._read_ledger("reviews")), 4)

    def test_unmarked_review_survives_failed_reconciliation_before_removal(self):
        runner = self.runner
        directory = self._make_job_dir("unmarked-review")
        args = SimpleNamespace(job_id=directory.name, reviewer="owner")
        with mock.patch.object(runner, "HOME", self.home):
            runner.write_result(directory, {"status": "completed", "context": {"acceptance": ["item"]}})
            os.utime(directory / "result.json", (1, 1))
            with mock.patch.object(runner, "_append_metrics_line", side_effect=TimeoutError()), \
                    mock.patch.object(runner, "_mark_metrics_pending"):
                self.assertEqual(self.submit_metrics_review(args, "verified")["verification_status"], "verified")
                runner.prune_old("jobs")
                self.assertTrue((directory / "reviews.json").is_file())
                self.assertFalse((directory / "metrics.pending").exists())
            runner.prune_storage(0)
            self.assertFalse(directory.exists())
            self.assertEqual(len(self._read_ledger("jobs")), 1)
            self.assertEqual(len(self._read_ledger("reviews")), 1)

    def test_start_waits_once_for_busy_metrics_ledger_and_keeps_every_pending_job(self):
        runner = self.runner
        directories = [self._make_job_dir(f"pending-{index}") for index in range(61)]
        for directory in directories:
            (directory / "result.json").write_text(json.dumps({"status": "completed"}))
            updated = time.time() - 300
            os.utime(directory / "result.json", (updated, updated))
            (directory / "metrics.pending").mkdir()
            (directory / "metrics.pending" / "job").touch()
        ledger = self.home / "metrics" / "ledger.lock"
        ledger.parent.mkdir()
        acquire = runner.acquire_file_lock
        elapsed = 0

        def busy(path, blocking=False):
            nonlocal elapsed
            handle = acquire(path, blocking=blocking)
            if path == ledger:
                self.assertIsNone(handle)
                elapsed += 2.001
            return handle

        # Windows native start refuses a missing or online CODEX_HOME before reaching start_job.
        with mock.patch.object(runner, "HOME", self.home), \
                mock.patch.dict(os.environ, {"CODEX_HOME": str(Path(self.tmp.name) / "codex-home")}):
            for limit in ([], ["--max-storage-mb", "0.000001"]):
                elapsed = 0
                argv = ["codex_runner.py", "start", "--cwd", str(self.home), "--sandbox", "read-only", *limit]
                with self.subTest(limit=bool(limit)), acquire(ledger), mock.patch.object(runner, "acquire_file_lock", busy), \
                        mock.patch.object(runner.time, "monotonic", lambda: elapsed), mock.patch.object(sys, "argv", argv), \
                        mock.patch.object(sys, "stdin", io.TextIOWrapper(io.BytesIO(b"fixture"))), \
                        mock.patch.object(sys, "stderr", io.StringIO()), mock.patch.object(runner, "emit"), \
                        mock.patch.object(runner, "start_job") as start:
                    runner.main()
                    start.assert_called_once()
                    self.assertTrue(all((directory / "metrics.pending" / "job").is_file() for directory in directories))
                    self.assertEqual(round(elapsed, 3), 2.001)
            runner.prune_old("jobs")
            self.assertEqual(len(self._read_ledger("jobs")), len(directories))
            self.assertTrue(all(not (directory / "metrics.pending").exists() for directory in directories))

    def test_concurrent_metrics_append_produces_valid_lines(self):
        cr = self.runner
        count = 32
        with mock.patch.object(cr, "HOME", self.home):
            job_dirs = []
            for i in range(count):
                jid = f"20261205-1200{i:02d}-{i:06x}"
                jd = self._make_job_dir(
                    jid,
                    args_data={"cwd": "/tmp/repo", "engine": "gemini", "model": "gemini-4-neon-high",
                               "context": {"owner": f"s-{i % 4}", "write": True}},
                    events=[{"type": "runner.phase", "attempt": 1, "phase": "gemini_running", "time": 1796450000.0 + i}],
                )
                job_dirs.append((jid, jd))

            def worker(item):
                jid, jd = item
                cr.write_result(jd, {"status": "completed", "duration_s": float(10 + len(jid))})

            with ThreadPoolExecutor(max_workers=8) as pool:
                list(pool.map(worker, job_dirs))

        rows = self._read_ledger("jobs")
        self.assertEqual(len(rows), count)
        self.assertEqual({r["job_id"] for r in rows}, {jid for jid, _ in job_dirs})

    def test_dispatch_stats_selftest_including_cross_day_active_hours(self):
        tools_dir = RUNNER.parent.parent / "tools"
        sys.path.insert(0, str(tools_dir))
        import dispatch_stats
        dispatch_stats.run_selftest()

    def test_risk_tier_sampled_metrics_and_dispatch_stats_pass_rate(self):
        cr = self.runner
        tools_dir = RUNNER.parent.parent / "tools"
        if str(tools_dir) not in sys.path:
            sys.path.insert(0, str(tools_dir))
        import dispatch_stats

        t0 = 1765000000.0
        # 1. Sampled verify job that PASSED (not_met=0, blocked=0)
        jd_pass = self.home / "jobs" / "20261206-010000-samp01"
        jd_pass.mkdir(parents=True, exist_ok=True)
        (jd_pass / "args.json").write_text(json.dumps({
            "cwd": str(self.tmp),
            "engine": "gemini",
            "context": {
                "owner": "sess-s",
                "write": False,
                "verification_of": "20261206-005900-exec01",
                "routing": {"risk_tier_sampled": True},
            },
        }), encoding="utf-8")
        res_pass = {
            "status": "completed",
            "started_at": t0,
            "finished_at": t0 + 30.0,
            "duration_s": 30.0,
            "report_status": "valid",
            "criteria_counts": {"met": 3, "not_met": 0, "blocked": 0},
        }
        rec_pass = cr.build_job_metrics_record(jd_pass, res_pass)
        self.assertIs(rec_pass.get("risk_tier_sampled"), True)

        # 2. Sampled verify job that FAILED (not_met=1)
        jd_fail = self.home / "jobs" / "20261206-010100-samp02"
        jd_fail.mkdir(parents=True, exist_ok=True)
        (jd_fail / "args.json").write_text(json.dumps({
            "cwd": str(self.tmp),
            "engine": "gemini",
            "context": {
                "owner": "sess-s",
                "write": False,
                "verification_of": "20261206-010030-exec02",
                "routing": {"risk_tier_sampled": True},
            },
        }), encoding="utf-8")
        res_fail = {
            "status": "completed",
            "started_at": t0 + 60.0,
            "finished_at": t0 + 90.0,
            "duration_s": 30.0,
            "report_status": "valid",
            "criteria_counts": {"met": 2, "not_met": 1, "blocked": 0},
        }
        rec_fail = cr.build_job_metrics_record(jd_fail, res_fail)
        self.assertIs(rec_fail.get("risk_tier_sampled"), True)

        # 3. Normal (non-sampled) verify job: must not be counted in risk_tier_sample stats
        jd_norm = self.home / "jobs" / "20261206-010200-norm01"
        jd_norm.mkdir(parents=True, exist_ok=True)
        (jd_norm / "args.json").write_text(json.dumps({
            "cwd": str(self.tmp),
            "engine": "gemini",
            "context": {
                "owner": "sess-s",
                "write": False,
                "verification_of": "20261206-010130-exec03",
            },
        }), encoding="utf-8")
        res_norm = {
            "status": "completed",
            "started_at": t0 + 120.0,
            "finished_at": t0 + 150.0,
            "duration_s": 30.0,
            "report_status": "valid",
            "criteria_counts": {"met": 3, "not_met": 0, "blocked": 0},
        }
        rec_norm = cr.build_job_metrics_record(jd_norm, res_norm)
        self.assertIs(rec_norm.get("risk_tier_sampled"), False)

        # Backfill also preserves risk_tier_sampled
        (jd_pass / "result.json").write_text(json.dumps(res_pass), encoding="utf-8")
        bf_rec, _ = dispatch_stats._build_record_from_job_dir(jd_pass)
        self.assertIs(bf_rec.get("risk_tier_sampled"), True)

        # Report computes riskTier sample verify pass rate = 1/2 = 0.5 and renders it
        rep = dispatch_stats.build_report(
            [rec_pass, rec_fail, rec_norm],
            [],
            {},
            now_ts=t0 + 600.0,
            since_ts=t0 - 10.0,
            until_ts=t0 + 600.0,
            by="hour",
        )
        rw = rep["rework"]
        self.assertEqual(rw["risk_tier_sample_verified"], 2)
        self.assertEqual(rw["risk_tier_sample_passed"], 1)
        self.assertAlmostEqual(rw["risk_tier_sample_pass_rate"], 0.5, places=6)
        import contextlib
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            dispatch_stats.render_report(rep, plain=True)
        rendered = buf.getvalue()
        self.assertIn("riskTier", rendered)
        self.assertIn("50.0%", rendered)

    def test_risk_tier_skip_metrics_and_dispatch_stats_columns(self):
        cr = self.runner
        tools_dir = RUNNER.parent.parent / "tools"
        if str(tools_dir) not in sys.path:
            sys.path.insert(0, str(tools_dir))
        import dispatch_stats

        t0 = 1765001000.0
        codex_home = Path(self.tmp.name) / "isolated-codex-home"
        codex_home.mkdir(parents=True, exist_ok=True)
        env = {
            **os.environ,
            "CODEX_RUNNER_HOME": str(self.home),
            "CODEX_HOME": str(codex_home),
            "PYTHONIOENCODING": "utf-8",
        }

        def run_runner_cli(*argv):
            proc = subprocess.run(
                [sys.executable, str(RUNNER), *argv],
                env=env,
                capture_output=True,
                text=True,
                encoding="utf-8",
            )
            self.assertEqual(proc.returncode, 0, f"runner CLI failed: {proc.stderr or proc.stdout}")
            return json.loads(proc.stdout)

        # 1. Completed exec job recorded as risk-tier skipped via runner CLI subcommand
        jd_skip = self.home / "jobs" / "20261206-020000-skip01"
        jd_skip.mkdir(parents=True, exist_ok=True)
        (jd_skip / "args.json").write_text(json.dumps({
            "cwd": str(self.tmp.name),
            "engine": "gemini",
            "context": {"owner": "sess-s", "write": True},
        }), encoding="utf-8")
        res_skip = {
            "status": "completed",
            "started_at": t0,
            "finished_at": t0 + 20.0,
            "duration_s": 20.0,
            "report_status": "valid",
            "criteria_counts": {"met": 2, "not_met": 0, "blocked": 0},
        }
        (jd_skip / "result.json").write_text(json.dumps(res_skip), encoding="utf-8")
        cr.append_job_metrics(jd_skip, res_skip)

        out1 = run_runner_cli("record-risk-skip", "20261206-020000-skip01", "--reason", "改动文件全部为非测试目录下的低风险文档或数据产物")
        self.assertEqual(out1.get("status"), "recorded")
        self.assertIs(out1.get("risk_tier_skipped"), True)
        # Idempotent second call does not duplicate metrics lines
        out2 = run_runner_cli("record-risk-skip", "20261206-020000-skip01", "--reason", "改动文件全部为非测试目录下的低风险文档或数据产物")
        self.assertEqual(out2.get("status"), "already_recorded")

        # 2. Normal (non-skipped) completed exec job
        jd_exec = self.home / "jobs" / "20261206-020100-exec01"
        jd_exec.mkdir(parents=True, exist_ok=True)
        (jd_exec / "args.json").write_text(json.dumps({
            "cwd": str(self.tmp.name),
            "engine": "gemini",
            "context": {"owner": "sess-s", "write": True},
        }), encoding="utf-8")
        res_exec = {
            "status": "completed",
            "started_at": t0 + 30.0,
            "finished_at": t0 + 60.0,
            "duration_s": 30.0,
            "report_status": "valid",
            "criteria_counts": {"met": 2, "not_met": 0, "blocked": 0},
        }
        (jd_exec / "result.json").write_text(json.dumps(res_exec), encoding="utf-8")
        cr.append_job_metrics(jd_exec, res_exec)

        # 3. Sampled verify job that PASSED and one that FAILED (not_met=1)
        for jid, not_met, offset in [("20261206-020200-sv01", 0, 70.0), ("20261206-020300-sv02", 1, 110.0)]:
            jd = self.home / "jobs" / jid
            jd.mkdir(parents=True, exist_ok=True)
            (jd / "args.json").write_text(json.dumps({
                "cwd": str(self.tmp.name),
                "engine": "gemini",
                "context": {
                    "owner": "sess-s",
                    "write": False,
                    "verification_of": "20261206-020100-exec01",
                    "routing": {"risk_tier_sampled": True},
                },
            }), encoding="utf-8")
            res = {
                "status": "completed",
                "started_at": t0 + offset,
                "finished_at": t0 + offset + 25.0,
                "duration_s": 25.0,
                "report_status": "valid",
                "criteria_counts": {"met": 2 - not_met, "not_met": not_met, "blocked": 0},
            }
            (jd / "result.json").write_text(json.dumps(res), encoding="utf-8")
            cr.append_job_metrics(jd, res)

        # Backfill preserves risk_tier_skipped
        bf_skip, _ = dispatch_stats._build_record_from_job_dir(jd_skip)
        self.assertIs(bf_skip.get("risk_tier_skipped"), True)
        self.assertIn("低风险文档", bf_skip.get("risk_tier_skip_reason") or "")

        # Live metrics ledger loads deduplicated records with risk_tier_skipped=True
        loaded_jobs, loaded_reviews, _ = dispatch_stats.load_metrics(self.home / "metrics")
        by_id = {j["job_id"]: j for j in loaded_jobs}
        self.assertIs(by_id["20261206-020000-skip01"].get("risk_tier_skipped"), True)
        self.assertIs(by_id["20261206-020100-exec01"].get("risk_tier_skipped"), False)

        rep = dispatch_stats.build_report(
            loaded_jobs,
            loaded_reviews,
            {},
            now_ts=t0 + 600.0,
            since_ts=t0 - 10.0,
            until_ts=t0 + 600.0,
            by="hour",
        )
        rw = rep["rework"]
        self.assertEqual(rw["risk_tier_skipped"], 1)
        self.assertAlmostEqual(rw["risk_tier_skip_rate"], 0.5, places=6)
        self.assertEqual(rw["risk_tier_sample_verified"], 2)
        self.assertEqual(rw["risk_tier_sample_failed"], 1)
        self.assertAlmostEqual(rw["risk_tier_sample_fail_rate"], 0.5, places=6)
        # Overview window summary exposes both columns
        ov24 = [o for o in rep["overviews"] if o["label"] == "24h"][0]
        self.assertEqual(ov24["risk_tier_skipped"], 1)
        self.assertAlmostEqual(ov24["risk_tier_sample_fail_rate"], 0.5, places=6)

        import contextlib
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            dispatch_stats.render_report(rep, plain=True)
        rendered = buf.getvalue()
        self.assertIn("Skip", rendered)
        self.assertIn("SmpFail%", rendered)
        self.assertIn("riskTier skipped verifications", rendered)
        self.assertIn("riskTier sample verify fail rate", rendered)

    def test_dispatch_stats_true_rework_continuation_and_self_blocked(self):
        tools_dir = RUNNER.parent.parent / "tools"
        if str(tools_dir) not in sys.path:
            sys.path.insert(0, str(tools_dir))
        import dispatch_stats

        t0 = 1765000000.0
        # Version A (0.9.242): 4 completed exec jobs
        # - a1 (self blocked=0, reviewed needs_changes then accepted_deviations) -> a2 (true_rework)
        # - a3 (self blocked=1, reviewed verified) -> a4 (continuation)
        # => true_rework = 1/4 = 0.25, continuation = 1/4 = 0.25, self_blocked = 1/4 = 0.25
        # Version B (0.9.247): 5 completed exec jobs + 2 verify jobs + 1 failed exec job (non-infra)
        # - b1 (no review, verify v1 has not_met=1) -> b2 (true_rework via verify not_met)
        # - b3 (self blocked=2, reviewed accepted_deviations even though verify v2 had not_met=1) -> b4 (continuation)
        # - b5 (self blocked=3, reviewed needs_changes) -> b6 (unreviewed, self blocked=3) -> b7 (true_rework via unresolved needs_changes chain)
        # Let's keep counts crisp:
        jobs = [
            {"schema_v": 1, "job_id": "20261205-010000-a00001", "source": "live", "owner": "s1", "job_kind": "exec",
             "status": "completed", "infra_failure": False, "dispatcher_version": "0.9.242", "dispatcher_revision": "1111aaaa",
             "started_at": t0, "finished_at": t0 + 10.0, "wall_duration_s": 10.0,
             "criteria_counts": {"met": 3, "not_met": 0, "blocked": 0}},
            {"schema_v": 1, "job_id": "20261205-010020-a00002", "source": "live", "owner": "s1", "job_kind": "exec",
             "parent_job_id": "20261205-010000-a00001", "status": "completed", "infra_failure": False,
             "dispatcher_version": "0.9.242", "dispatcher_revision": "1111aaaa",
             "started_at": t0 + 20.0, "finished_at": t0 + 30.0, "wall_duration_s": 10.0,
             "criteria_counts": {"met": 3, "not_met": 0, "blocked": 0}},
            {"schema_v": 1, "job_id": "20261205-010100-a00003", "source": "live", "owner": "s1", "job_kind": "exec",
             "status": "completed", "infra_failure": False, "dispatcher_version": "0.9.242", "dispatcher_revision": "1111aaaa",
             "started_at": t0 + 60.0, "finished_at": t0 + 70.0, "wall_duration_s": 10.0,
             "criteria_counts": {"met": 2, "not_met": 0, "blocked": 1}},
            {"schema_v": 1, "job_id": "20261205-010120-a00004", "source": "live", "owner": "s1", "job_kind": "exec",
             "parent_job_id": "20261205-010100-a00003", "status": "completed", "infra_failure": False,
             "dispatcher_version": "0.9.242", "dispatcher_revision": "1111aaaa",
             "started_at": t0 + 80.0, "finished_at": t0 + 90.0, "wall_duration_s": 10.0,
             "criteria_counts": {"met": 3, "not_met": 0, "blocked": 0}},
            # Version B (0.9.247)
            {"schema_v": 1, "job_id": "20261206-010000-b00001", "source": "live", "owner": "s2", "job_kind": "exec",
             "status": "completed", "infra_failure": False, "dispatcher_version": "0.9.247", "dispatcher_revision": "2222bbbb",
             "started_at": t0 + 200.0, "finished_at": t0 + 210.0, "wall_duration_s": 10.0,
             "criteria_counts": {"met": 3, "not_met": 0, "blocked": 0}},
            {"schema_v": 1, "job_id": "20261206-010011-b000v1", "source": "live", "owner": "s2", "job_kind": "verify",
             "write": False, "verification_of": "20261206-010000-b00001", "status": "completed", "infra_failure": False,
             "dispatcher_version": "0.9.247", "dispatcher_revision": "2222bbbb",
             "started_at": t0 + 211.0, "finished_at": t0 + 215.0, "wall_duration_s": 4.0,
             "criteria_counts": {"met": 2, "not_met": 1, "blocked": 0}},
            {"schema_v": 1, "job_id": "20261206-010020-b00002", "source": "live", "owner": "s2", "job_kind": "exec",
             "parent_job_id": "20261206-010000-b00001", "status": "completed", "infra_failure": False,
             "dispatcher_version": "0.9.247", "dispatcher_revision": "2222bbbb",
             "started_at": t0 + 220.0, "finished_at": t0 + 230.0, "wall_duration_s": 10.0,
             "criteria_counts": {"met": 3, "not_met": 0, "blocked": 0}},
            {"schema_v": 1, "job_id": "20261206-010100-b00003", "source": "live", "owner": "s2", "job_kind": "exec",
             "status": "completed", "infra_failure": False, "dispatcher_version": "0.9.247", "dispatcher_revision": "2222bbbb",
             "started_at": t0 + 240.0, "finished_at": t0 + 250.0, "wall_duration_s": 10.0,
             "criteria_counts": {"met": 2, "not_met": 0, "blocked": 2}},
            {"schema_v": 1, "job_id": "20261206-010111-b000v2", "source": "live", "owner": "s2", "job_kind": "verify",
             "write": False, "verification_of": "20261206-010100-b00003", "status": "completed", "infra_failure": False,
             "dispatcher_version": "0.9.247", "dispatcher_revision": "2222bbbb",
             "started_at": t0 + 251.0, "finished_at": t0 + 255.0, "wall_duration_s": 4.0,
             "criteria_counts": {"met": 2, "not_met": 1, "blocked": 1}},
            {"schema_v": 1, "job_id": "20261206-010120-b00004", "source": "live", "owner": "s2", "job_kind": "exec",
             "parent_job_id": "20261206-010100-b00003", "status": "completed", "infra_failure": False,
             "dispatcher_version": "0.9.247", "dispatcher_revision": "2222bbbb",
             "started_at": t0 + 260.0, "finished_at": t0 + 270.0, "wall_duration_s": 10.0,
             "criteria_counts": {"met": 3, "not_met": 0, "blocked": 0}},
            {"schema_v": 1, "job_id": "20261206-010200-b00005", "source": "live", "owner": "s2", "job_kind": "exec",
             "status": "completed", "infra_failure": False, "dispatcher_version": "0.9.247", "dispatcher_revision": "2222bbbb",
             "started_at": t0 + 280.0, "finished_at": t0 + 290.0, "wall_duration_s": 10.0,
             "criteria_counts": {"met": 0, "not_met": 0, "blocked": 3}},
            {"schema_v": 1, "job_id": "20261206-010220-b00006", "source": "live", "owner": "s2", "job_kind": "exec",
             "parent_job_id": "20261206-010200-b00005", "status": "completed", "infra_failure": False,
             "dispatcher_version": "0.9.247", "dispatcher_revision": "2222bbbb",
             "started_at": t0 + 300.0, "finished_at": t0 + 310.0, "wall_duration_s": 10.0,
             "criteria_counts": {"met": 0, "not_met": 0, "blocked": 3}},
            {"schema_v": 1, "job_id": "20261206-010240-b00007", "source": "live", "owner": "s2", "job_kind": "exec",
             "parent_job_id": "20261206-010220-b00006", "status": "completed", "infra_failure": False,
             "dispatcher_version": "0.9.247", "dispatcher_revision": "2222bbbb",
             "started_at": t0 + 320.0, "finished_at": t0 + 330.0, "wall_duration_s": 10.0,
             "criteria_counts": {"met": 3, "not_met": 0, "blocked": 0}},
            # Verify job with blocked > 0 must NOT count toward self_blocked%
            {"schema_v": 1, "job_id": "20261206-010250-b000v3", "source": "live", "owner": "s2", "job_kind": "verify",
             "write": False, "verification_of": "20261206-010240-b00007", "status": "completed", "infra_failure": False,
             "dispatcher_version": "0.9.247", "dispatcher_revision": "2222bbbb",
             "started_at": t0 + 331.0, "finished_at": t0 + 335.0, "wall_duration_s": 4.0,
             "criteria_counts": {"met": 0, "not_met": 0, "blocked": 2}},
        ]
        reviews = [
            {"schema_v": 1, "job_id": "20261205-010000-a00001", "source": "live",
             "reviewed_at": t0 + 15.0, "reviewer": "s1", "status": "needs_changes", "review_index": 1},
            {"schema_v": 1, "job_id": "20261205-010000-a00001", "source": "live",
             "reviewed_at": t0 + 35.0, "reviewer": "s1", "status": "accepted_deviations", "review_index": 2},
            {"schema_v": 1, "job_id": "20261205-010100-a00003", "source": "live",
             "reviewed_at": t0 + 75.0, "reviewer": "s1", "status": "verified", "review_index": 1},
            # b00003 accepted by planner despite verify v2 not_met=1 -> b00004 is continuation
            {"schema_v": 1, "job_id": "20261206-010100-b00003", "source": "live",
             "reviewed_at": t0 + 256.0, "reviewer": "s2", "status": "accepted_deviations", "review_index": 1},
            # b00005 needs_changes -> b00006 (true_rework) -> b00007 (true_rework via unresolved needs_changes chain)
            {"schema_v": 1, "job_id": "20261206-010200-b00005", "source": "live",
             "reviewed_at": t0 + 295.0, "reviewer": "s2", "status": "needs_changes", "review_index": 1},
        ]

        rep = dispatch_stats.build_report(
            jobs, reviews, {}, now_ts=t0 + 600.0, since_ts=t0 - 10.0, until_ts=t0 + 600.0,
            by="day", compare_args=["version"],
        )
        # Overall window: 11 completed exec jobs
        # Chained: a2 (true), a4 (cont), b2 (true via verify not_met), b4 (cont via accepted_deviations),
        #          b6 (true via needs_changes), b7 (true via unresolved chain needs_changes)
        # => true_rework = 4/11, continuation = 2/11, self_blocked = 4/11 (a3, b3, b5, b6; verify v3 excluded)
        rw = rep["rework"]
        self.assertEqual(rw["exec_non_infra_jobs"], 11)
        self.assertEqual(rw["rework_jobs"], 6)
        self.assertEqual(rw["true_rework_jobs"], 4)
        self.assertEqual(rw["continuation_jobs"], 2)
        self.assertEqual(rw["unclassified_rework_jobs"], 0)
        self.assertAlmostEqual(rw["true_rework_rate"], 4 / 11, places=6)
        self.assertAlmostEqual(rw["continuation_rate"], 2 / 11, places=6)
        self.assertEqual(rw["self_blocked_jobs"], 4)
        self.assertAlmostEqual(rw["self_blocked_rate"], 4 / 11, places=6)

        # Version compare: 0.9.242 (true=1/4, cont=1/4, self_blocked=1/4) vs 0.9.247 (true=3/7, cont=1/7, self_blocked=3/7)
        cmp_rows = {r["metric"]: r for r in rep["compare"]["rows"]}
        self.assertAlmostEqual(cmp_rows["true_rework_rate"]["baseline"], 1 / 4, places=6)
        self.assertAlmostEqual(cmp_rows["true_rework_rate"]["target"], 3 / 7, places=6)
        self.assertAlmostEqual(cmp_rows["continuation_rate"]["baseline"], 1 / 4, places=6)
        self.assertAlmostEqual(cmp_rows["continuation_rate"]["target"], 1 / 7, places=6)
        self.assertAlmostEqual(cmp_rows["self_blocked_rate"]["baseline"], 1 / 4, places=6)
        self.assertAlmostEqual(cmp_rows["self_blocked_rate"]["target"], 3 / 7, places=6)

        # Overview JSON & plain render include TrueRw%, Cont%, SelfBlk%
        ov_1h = rep["overviews"][0]
        self.assertAlmostEqual(ov_1h["true_rework_rate"], 4 / 11, places=6)
        self.assertAlmostEqual(ov_1h["continuation_rate"], 2 / 11, places=6)
        self.assertAlmostEqual(ov_1h["self_blocked_rate"], 4 / 11, places=6)
        import contextlib
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            dispatch_stats.render_report(rep, plain=True)
        rendered = buf.getvalue()
        self.assertIn("TrueRw%", rendered)
        self.assertIn("Cont%", rendered)
        self.assertIn("SelfBlk%", rendered)
        self.assertIn("True rework rate", rendered)
        self.assertIn("Continuation rate", rendered)
        self.assertIn("Self-blocked rate", rendered)


class PerJobWorktreeTests(unittest.TestCase):
    def setUp(self):
        import codex_runner
        self.runner = codex_runner
        self.tmp = Path(os.path.realpath(tempfile.mkdtemp(prefix="codex-runner-perjob-")))
        self.old_home = self.runner.HOME
        self.runner.HOME = self.tmp / "home"
        self.runner.HOME.mkdir(parents=True, exist_ok=True)

    def tearDown(self):
        self.runner.HOME = self.old_home
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _make_job(self, job_id, *, cwd, sandbox="danger-full-access", scope=None, context=None, result=None, pid=None):
        job_dir = self.runner.HOME / "jobs" / job_id
        job_dir.mkdir(parents=True, exist_ok=True)
        ctx = {"owner": "session-1", "task": "test", "acceptance": ["done item"], "write": True, **(context or {})}
        args = {
            "cwd": str(cwd),
            "sandbox": sandbox,
            "writable_roots": [],
            "scope": scope or [],
            "context": ctx,
        }
        (job_dir / "args.json").write_text(json.dumps(args), "utf-8")
        if pid is not None:
            (job_dir / "codex.pid").write_text(str(pid), "utf-8")
        if result is not None:
            (job_dir / "result.json").write_text(json.dumps(result), "utf-8")
        return job_dir

    def test_t2_logical_write_locks_serialize_overlap_and_allow_disjoint(self):
        conv_a = self.tmp / "wt" / "repo" / "conv-a"
        conv_b = self.tmp / "wt" / "repo" / "conv-b"
        slot1 = self.tmp / "wt" / "repo" / "_j" / "1"
        slot2 = self.tmp / "wt" / "repo" / "_j" / "2"
        slot3 = self.tmp / "wt" / "repo" / "_j" / "3"
        for d in (conv_a, conv_b, slot1, slot2, slot3):
            (d / "src").mkdir(parents=True, exist_ok=True)

        ctx1 = {"owner": "session-a", "task": "A", "write": True,
                "routing": {"worktree_path": str(slot1), "worktree_lock_base": str(conv_a)}}
        ctx2 = {"owner": "session-a", "task": "B", "write": True,
                "routing": {"worktree_path": str(slot2), "worktree_lock_base": str(conv_a)}}
        ctx_other = {"owner": "session-b", "task": "C", "write": True,
                     "routing": {"worktree_path": str(slot3), "worktree_lock_base": str(conv_b)}}

        # Running writer on slot1 editing src/a.txt
        self._make_job("job-1", cwd=slot1, sandbox="workspace-write", scope=["src/a.txt"], context=ctx1, pid=os.getpid())

        # 1. Disjoint scope in same conversation (workspace-write) -> maps to conv_a/src/b.txt, runs in parallel.
        j_disjoint = self._make_job("job-2", cwd=slot2, sandbox="workspace-write", scope=["src/b.txt"], context=ctx2)
        roots_disjoint = self.runner.write_lock_roots(str(slot2), "workspace-write", [], ctx2, ["src/b.txt"])
        self.assertEqual(
            [self.runner.tree_key(p) for p in roots_disjoint.values()],
            [self.runner.tree_key(str(conv_a / "src" / "b.txt"))],
        )
        self.assertFalse(self.runner.earlier_writer_waiting(j_disjoint, roots_disjoint))
        shutil.rmtree(j_disjoint)

        # 2. Overlapping scope (parent dir src) in different physical slot2 vs slot1 -> serializes!
        j_overlap = self._make_job("job-3", cwd=slot2, sandbox="danger-full-access", scope=["src"], context=ctx2)
        roots_overlap = self.runner.write_lock_roots(str(slot2), "danger-full-access", [], ctx2, ["src"])
        self.assertTrue(self.runner.earlier_writer_waiting(j_overlap, roots_overlap))
        shutil.rmtree(j_overlap)

        # 3. Empty scope in same conversation -> locks logical conv_a, serializes!
        j_empty = self._make_job("job-4", cwd=slot2, sandbox="danger-full-access", scope=[], context=ctx2)
        roots_empty = self.runner.write_lock_roots(str(slot2), "danger-full-access", [], ctx2, [])
        self.assertTrue(self.runner.earlier_writer_waiting(j_empty, roots_empty))
        shutil.rmtree(j_empty)

        # 4. Different conversation editing the same relative path src/a.txt -> independent logical base, parallel!
        j_other = self._make_job("job-5", cwd=slot3, sandbox="workspace-write", scope=["src/a.txt"], context=ctx_other)
        roots_other = self.runner.write_lock_roots(str(slot3), "workspace-write", [], ctx_other, ["src/a.txt"])
        self.assertFalse(self.runner.earlier_writer_waiting(j_other, roots_other))
        shutil.rmtree(j_other)

        # 5. Shared ignored dir (worktree_lock_all=True) serializes with ALL other writers in same conversation!
        ctx_shared = {"owner": "session-a", "task": "D", "write": True,
                      "routing": {"worktree_path": str(slot2), "worktree_lock_base": str(conv_a),
                                  "worktree_lock_all": True}}
        j_shared = self._make_job("job-6", cwd=slot2, sandbox="danger-full-access", scope=["vm/out.log"], context=ctx_shared)
        roots_shared = self.runner.write_lock_roots(str(slot2), "danger-full-access", [], ctx_shared, ["vm/out.log"])
        self.assertTrue(self.runner.earlier_writer_waiting(j_shared, roots_shared))
        shutil.rmtree(j_shared)

        # 6. Without worktree_lock_base (perJob=false), workspace-write still locks whole cwd as before.
        roots_legacy = self.runner.write_lock_roots(str(slot2), "workspace-write", [], {"write": True}, ["src/b.txt"])
        self.assertEqual(list(roots_legacy.values()), [str(slot2)])

    def test_t4_verification_version_immutable_after_slot_recycled_and_paths_remapped(self):
        repo = self.tmp / "repo"
        (repo / "src").mkdir(parents=True)
        (repo / "src" / "a.txt").write_text("base\n", "utf-8")
        git_env = {**os.environ, "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@t",
                   "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@t"}
        subprocess.run(["git", "-C", str(repo), "init", "-q", "-b", "main"], check=True, env=git_env)
        subprocess.run(["git", "-C", str(repo), "add", "-A"], check=True, env=git_env)
        subprocess.run(["git", "-C", str(repo), "commit", "-q", "-m", "base"], check=True, env=git_env)

        slot1 = self.tmp / "wt" / "_j" / "1"
        slot2 = self.tmp / "wt" / "_j" / "2"
        subprocess.run(["git", "-C", str(repo), "worktree", "add", "-b", "job/t/1", str(slot1), "HEAD"], check=True, env=git_env)
        (slot1 / "src" / "a.txt").write_text("commit-A\n", "utf-8")
        subprocess.run(["git", "-C", str(slot1), "add", "-A"], check=True, env=git_env)
        subprocess.run(["git", "-C", str(slot1), "commit", "-q", "-m", "A"], check=True, env=git_env)
        commit_a = subprocess.check_output(["git", "-C", str(slot1), "rev-parse", "HEAD"], text=True).strip()

        source = {
            "job_id": "J-A",
            "cwd": str(slot1),
            "scope_paths": [str(slot1 / "src" / "a.txt")],
            "files_changed": [{"path": "src/a.txt", "change": "modified"}],
            "worktree_commit": commit_a,
            "context": {
                "owner": "session-1", "task": "edit a", "write": True,
                "routing": {"worktree_path": str(slot1), "worktree_repo": str(repo), "worktree_conv_branch": "conv/t", "worktree_job_id": "j-t4aaa1"},
            },
        }
        v_before = self.runner.verification_version(source)
        self.assertIsNotNone(v_before)

        # Mutate and move slot1 to a brand-new commit (simulating slot recycled to another job).
        (slot1 / "src" / "a.txt").write_text("commit-B-overwrote-slot1\n", "utf-8")
        subprocess.run(["git", "-C", str(slot1), "add", "-A"], check=True, env=git_env)
        subprocess.run(["git", "-C", str(slot1), "commit", "-q", "-m", "B"], check=True, env=git_env)
        v_after = self.runner.verification_version(source)
        self.assertEqual(v_before, v_after, "commit-based verification_version stays identical after slot recycling")

        # Slow-path verification checked out commit_a in slot2: verification_paths remaps slot1 paths into slot2.
        subprocess.run(["git", "-C", str(repo), "worktree", "add", "--detach", str(slot2), commit_a], check=True, env=git_env)
        self._make_job("J-A", cwd=slot1, scope=["src/a.txt"], context=source["context"], result={
            "job_id": "J-A", "status": "completed", "cwd": str(slot1),
            "scope_paths": [str(slot1 / "src" / "a.txt")],
            "files_changed": [{"path": "src/a.txt", "change": "modified"}],
            "worktree_commit": commit_a,
        })
        v_ctx = {
            "verification_of": "J-A",
            "routing": {"worktree_verify_commit": commit_a, "worktree_repo": str(repo), "worktree_path": str(slot2)},
        }
        paths = self.runner.verification_paths(v_ctx, str(slot2))
        self.assertTrue(paths)
        self.assertTrue(all(Path(p).is_relative_to(Path(os.path.realpath(slot2))) for p in paths))

    def test_list_jobs_projects_per_job_worktree_fields(self):
        slot1 = self.tmp / "slot1"
        conv = self.tmp / "conv"
        slot1.mkdir()
        conv.mkdir()
        self._make_job("J-PROJ", cwd=slot1, scope=["src/a.txt"], context={
            "owner": "session-p", "task": "proj", "write": True,
            "routing": {
                "worktree_path": str(slot1),
                "worktree_branch": "job/p/1",
                "worktree_repo": str(self.tmp),
                "worktree_conv_branch": "conv/p",
                "worktree_lock_base": str(conv),
                "worktree_job_id": "j-111111",
                "worktree_verify_owner": "v-222222",
                "worktree_verify_slot": "_j/1",
            },
        }, result={
            "job_id": "J-PROJ", "status": "completed", "cwd": str(slot1),
            "worktree_commit": "deadbeef1234", "started_at": 100.0, "finished_at": 105.0,
        })
        args = argparse.Namespace(
            cwd=None, owner="session-p", also_owners=None, status=None, job_id=None, thread_id=None,
            parent_job=None, needs_attention=False, scope_conflicts=False, started_between=None,
            verification_of=None, task_key=None, offset=0, limit=20,
        )
        listed = self.runner.list_jobs(args)
        self.assertEqual(len(listed["jobs"]), 1)
        row = listed["jobs"][0]
        self.assertEqual(row.get("worktree_commit"), "deadbeef1234")
        self.assertEqual(row["context"].get("worktree_conv_branch"), "conv/p")
        self.assertEqual(row["context"].get("worktree_lock_base"), str(conv))
        self.assertEqual(row["context"].get("worktree_job_id"), "j-111111")
        self.assertEqual(row["context"].get("worktree_verify_owner"), "v-222222")
        self.assertEqual(row["context"].get("worktree_verify_slot"), "_j/1")

    def test_list_jobs_projects_intent_id(self):
        slot1 = self.tmp / "slot_intent"
        slot1.mkdir()
        self._make_job("J-INTENT", cwd=slot1, scope=["src/b.txt"], context={
            "owner": "session-intent", "task": "intent task", "write": True,
            "routing": {"intent_id": "I3"},
        }, result={
            "job_id": "J-INTENT", "status": "completed", "cwd": str(slot1),
            "started_at": 100.0, "finished_at": 105.0,
        })
        args = argparse.Namespace(
            cwd=None, owner="session-intent", also_owners=None, status=None, job_id=None, thread_id=None,
            parent_job=None, needs_attention=False, scope_conflicts=False, started_between=None,
            verification_of=None, task_key=None, offset=0, limit=20,
        )
        listed = self.runner.list_jobs(args)
        self.assertEqual(len(listed["jobs"]), 1)
        self.assertEqual(listed["jobs"][0]["context"].get("intent_id"), "I3")

    def test_list_jobs_projects_dag_dispatch_fields(self):
        slot1 = self.tmp / "slot_dag"
        slot1.mkdir()
        self._make_job("J-DAG-1", cwd=slot1, scope=["src/a.txt"], context={
            "owner": "session-dag", "task": "dag node task", "write": True,
            "routing": {
                "dag_id": "dag-m1",
                "dag_node_id": "A",
                "dag_dispatch_token": "tok-abc12345",
            },
        }, result={
            "job_id": "J-DAG-1", "status": "running", "cwd": str(slot1),
            "started_at": 100.0,
        })
        args = argparse.Namespace(
            cwd=None, owner="session-dag", also_owners=None, status=None, job_id=None, thread_id=None,
            parent_job=None, needs_attention=False, scope_conflicts=False, started_between=None,
            verification_of=None, task_key=None, offset=0, limit=20,
        )
        listed = self.runner.list_jobs(args)
        self.assertEqual(len(listed["jobs"]), 1)
        ctx = listed["jobs"][0]["context"]
        self.assertEqual(ctx.get("dag_id"), "dag-m1")
        self.assertEqual(ctx.get("dag_node_id"), "A")
        self.assertEqual(ctx.get("dag_dispatch_token"), "tok-abc12345")

    def test_review_6_perjob_false_verification_version_matches_origin_main_and_detects_conv_changes(self):
        repo = self.tmp / "repo_r6"
        (repo / "src").mkdir(parents=True)
        (repo / "src" / "a.txt").write_text("base\n", "utf-8")
        git_env = {**os.environ, "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@t",
                   "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@t"}
        subprocess.run(["git", "-C", str(repo), "init", "-q", "-b", "main"], check=True, env=git_env)
        subprocess.run(["git", "-C", str(repo), "add", "-A"], check=True, env=git_env)
        subprocess.run(["git", "-C", str(repo), "commit", "-q", "-m", "base"], check=True, env=git_env)

        conv_wt = self.tmp / "wt" / "conv-r6"
        subprocess.run(["git", "-C", str(repo), "worktree", "add", "-b", "conv/r6", str(conv_wt), "HEAD"], check=True, env=git_env)
        (conv_wt / "src" / "a.txt").write_text("edit-1\n", "utf-8")
        subprocess.run(["git", "-C", str(conv_wt), "add", "-A"], check=True, env=git_env)
        subprocess.run(["git", "-C", str(conv_wt), "commit", "-q", "-m", "A"], check=True, env=git_env)
        commit_a = subprocess.check_output(["git", "-C", str(conv_wt), "rev-parse", "HEAD"], text=True).strip()

        # perJob=false routing has worktree_path/worktree_branch/worktree_repo, NO worktree_job_id.
        source_legacy = {
            "job_id": "J-LEGACY",
            "cwd": str(conv_wt),
            "scope_paths": [str(conv_wt / "src" / "a.txt")],
            "files_changed": [{"path": "src/a.txt", "change": "modified"}],
            "worktree_commit": commit_a,
            "context": {
                "owner": "session-r6", "task": "edit a", "write": True,
                "routing": {"worktree_path": str(conv_wt), "worktree_branch": "conv/r6", "worktree_repo": str(repo)},
            },
        }
        # Compare directly against origin/main's exact verification_git_digest algorithm.
        _, digest, unchecked = self.runner.verification_git_digest(str(conv_wt), [str(conv_wt)], budget=3, strict=True)
        self.assertIsNotNone(digest)
        self.assertFalse(unchecked)
        tree, changes = digest
        import hashlib
        expected_main_version = hashlib.sha256(repr((tree, sorted(changes.items()))).encode("utf-8")).hexdigest()

        v1 = self.runner.verification_version(source_legacy)
        self.assertEqual(v1, expected_main_version, "perJob=false verification_version must match origin/main digest")

        # Subsequent commit or dirty edit in conv_wt MUST change verification_version (no stale reuse).
        (conv_wt / "src" / "a.txt").write_text("edit-2-later-in-conv\n", "utf-8")
        subprocess.run(["git", "-C", str(conv_wt), "add", "-A"], check=True, env=git_env)
        subprocess.run(["git", "-C", str(conv_wt), "commit", "-q", "-m", "B"], check=True, env=git_env)
        v2 = self.runner.verification_version(source_legacy)
        self.assertNotEqual(v1, v2, "perJob=false verification_version must change when conv_wt advances")

    def test_review_7_write_lock_roots_never_drops_writable_roots_or_external_scope(self):
        conv = self.tmp / "wt" / "repo" / "conv-r7"
        slot1 = self.tmp / "wt" / "repo" / "_j" / "1"
        slot2 = self.tmp / "wt" / "repo" / "_j" / "2"
        shared_out = self.tmp / "shared_out"
        ext_dir = self.tmp / "obsidian"
        repo_dist = self.tmp / "repo" / "dist"
        for d in (conv / "src", slot1 / "src", slot2 / "src", shared_out, ext_dir, repo_dist):
            d.mkdir(parents=True, exist_ok=True)
        ext_note = ext_dir / "note.md"
        ext_note.write_text("note\n", "utf-8")

        # Path A: two workspace-write per-job writers with disjoint in-repo scopes but identical writable_roots.
        ctx1 = {"owner": "s7", "task": "A", "write": True,
                "routing": {"worktree_path": str(slot1), "worktree_lock_base": str(conv), "worktree_job_id": "j-r7a"}}
        ctx2 = {"owner": "s7", "task": "B", "write": True,
                "routing": {"worktree_path": str(slot2), "worktree_lock_base": str(conv), "worktree_job_id": "j-r7b"}}
        j1 = self._make_job("R7-A1", cwd=slot1, sandbox="workspace-write", scope=["src/a.txt"], context=ctx1, pid=os.getpid())
        args1 = json.loads((j1 / "args.json").read_text("utf-8"))
        args1["writable_roots"] = [str(shared_out)]
        (j1 / "args.json").write_text(json.dumps(args1), "utf-8")

        roots1 = self.runner.write_lock_roots(str(slot1), "workspace-write", [str(shared_out)], ctx1, ["src/a.txt"])
        roots2 = self.runner.write_lock_roots(str(slot2), "workspace-write", [str(shared_out)], ctx2, ["src/b.txt"])
        self.assertIn(self.runner.tree_key(str(shared_out)), [self.runner.tree_key(p) for p in roots1.values()],
                      "Path A: workspace-write scope branch must include writable_roots")
        self.assertIn(self.runner.tree_key(str(shared_out)), [self.runner.tree_key(p) for p in roots2.values()])
        j2 = self._make_job("R7-A2", cwd=slot2, sandbox="workspace-write", scope=["src/b.txt"], context=ctx2)
        self.assertTrue(self.runner.earlier_writer_waiting(j2, roots2),
                        "Path A: disjoint in-repo scopes sharing writable_roots must serialize")
        shutil.rmtree(j1)
        shutil.rmtree(j2)

        # Path B: danger-full-access writer with worktree_lock_all=True AND out-of-repo scope must still lock external scope.
        ctx_all = {"owner": "s7", "task": "lock-all+ext", "write": True,
                   "routing": {"worktree_path": str(slot1), "worktree_lock_base": str(conv),
                               "worktree_job_id": "j-r7c", "worktree_lock_all": True,
                               "worktree_shared_ignored_roots": [str(repo_dist)]}}
        roots_all = self.runner.write_lock_roots(
            str(slot1), "danger-full-access", [], ctx_all, ["dist/out.js", str(ext_note)])
        root_keys_all = [self.runner.tree_key(p) for p in roots_all.values()]
        self.assertIn(self.runner.tree_key(str(ext_note)), root_keys_all,
                      "Path B: worktree_lock_all must not drop out-of-repo scope paths")
        j_all = self._make_job("R7-B1", cwd=slot1, sandbox="danger-full-access",
                               scope=["dist/out.js", str(ext_note)], context=ctx_all, pid=os.getpid())
        j_ext = self._make_job("R7-B2", cwd=ext_dir, sandbox="danger-full-access",
                               scope=[str(ext_note)], context={"owner": "s-other", "write": True})
        roots_ext = self.runner.write_lock_roots(str(ext_dir), "danger-full-access", [], {"write": True}, [str(ext_note)])
        self.assertTrue(self.runner.earlier_writer_waiting(j_ext, roots_ext),
                        "Path B: external writer on same out-of-repo file must serialize against worktree_lock_all writer")
        shutil.rmtree(j_all)
        shutil.rmtree(j_ext)

    def test_review_8_realpath_crossing_junction_triggers_worktree_lock_all_and_physical_lock(self):
        repo = self.tmp / "repo_r8"
        conv = self.tmp / "wt" / "repo_r8" / "conv-r8"
        slot1 = self.tmp / "wt" / "repo_r8" / "_j" / "1"
        slot2 = self.tmp / "wt" / "repo_r8" / "_j" / "2"
        for d in (repo / "data", conv, slot1, slot2):
            d.mkdir(parents=True, exist_ok=True)
        # Create symlink / Windows junction: slot1/data -> repo/data (NOT in worktree_shared_ignored_roots)
        link_path = slot1 / "data"
        if os.name == "nt":
            subprocess.run(["cmd", "/c", "mklink", "/J", str(link_path), str(repo / "data")],
                           check=True, capture_output=True)
        else:
            os.symlink(str(repo / "data"), str(link_path))

        # Job A has scope data/out.json (file doesn't even exist yet!) and routing has NO worktree_lock_all.
        ctx_a = {"owner": "s8", "task": "A", "write": True,
                 "routing": {"worktree_path": str(slot1), "worktree_lock_base": str(conv), "worktree_job_id": "j-r8a"}}
        ctx_b = {"owner": "s8", "task": "B", "write": True,
                 "routing": {"worktree_path": str(slot2), "worktree_lock_base": str(conv), "worktree_job_id": "j-r8b"}}

        roots_a = self.runner.write_lock_roots(str(slot1), "danger-full-access", [], ctx_a, ["data/out.json"])
        keys_a = [self.runner.tree_key(p) for p in roots_a.values()]
        self.assertIn(self.runner.tree_key(str(conv)), keys_a,
                      "scope crossing junction out of slot must escalate to worktree_lock_all (lock conv_wt)")
        self.assertIn(self.runner.tree_key(str(repo / "data" / "out.json")), keys_a,
                      "scope crossing junction must also lock physical target path")

        # Same-conversation empty-scope writer B (locks conv_wt) must serialize with A!
        j_a = self._make_job("R8-A", cwd=slot1, sandbox="danger-full-access",
                             scope=["data/out.json"], context=ctx_a, pid=os.getpid())
        j_b = self._make_job("R8-B", cwd=slot2, sandbox="danger-full-access", scope=[], context=ctx_b)
        roots_b = self.runner.write_lock_roots(str(slot2), "danger-full-access", [], ctx_b, [])
        self.assertTrue(self.runner.earlier_writer_waiting(j_b, roots_b),
                        "unscoped same-conversation writer B must serialize with junction-crossing writer A")
        shutil.rmtree(j_a)
        shutil.rmtree(j_b)

    def test_external_alias_through_slot_keeps_junction_lock(self):
        repo, _src, own, conv, slot, ctx = self._setup_review_counterexample_dirs("external-alias")
        alias = self.tmp / "alias"
        shared = self.tmp / "shared"
        shared.mkdir()
        for dest, target in ((alias, slot), (slot / "shared", shared)):
            if os.name == "nt":
                subprocess.run(["cmd", "/c", "mklink", "/J", str(dest), str(target)], check=True, capture_output=True)
            else:
                os.symlink(target, dest)
        scope = [str(alias / "shared" / "a.txt")]
        roots = self.runner.write_lock_roots(str(own), "danger-full-access", [], ctx, scope)
        self.assertIn(self.runner.write_lock_key(str(conv)), roots)
        self.assertIn(self.runner.write_lock_key(str(shared / "a.txt")), roots)
        self._make_job("alias-writer", cwd=own, scope=scope, context=ctx, pid=os.getpid())
        waiter = self._make_job("unscoped-waiter", cwd=slot, scope=[], context=ctx)
        roots = self.runner.write_lock_roots(str(slot), "workspace-write", [], ctx, [])
        self.assertTrue(self.runner.earlier_writer_waiting(waiter, roots))

    def test_review_external_windows_aliases_keep_conversation_lock(self):
        _repo, _src, own, conv, _slot, ctx = self._setup_review_counterexample_dirs("windows-alias")
        external = self.tmp / "external"
        external.mkdir()
        target = external / "new.txt"
        self.assertFalse(target.exists())
        canonical = str(target)
        if os.name != "nt":
            canonical = "C:\\external\\" + self.tmp.name + "\\new.txt"
        self._make_job("alias-first", cwd=own, scope=[canonical], context=ctx, pid=os.getpid())
        first_roots = self.runner.write_lock_roots(str(own), "danger-full-access", [], ctx, [canonical])
        waiter = self._make_job("alias-waiter", cwd=own, scope=[canonical + "."], context=ctx)
        for alias in (canonical + ".", canonical + " ", canonical.rsplit("\\", 1)[0] + ".\\new.txt",
                      "\\\\?\\" + canonical, "\\\\.\\" + canonical):
            with self.subTest(alias=alias):
                roots = self.runner.write_lock_roots(str(own), "danger-full-access", [], ctx, [alias])
                self.assertIn(self.runner.write_lock_key(str(conv)), roots)
                self.assertTrue(self.runner.earlier_writer_waiting(waiter, roots))
        locks = [self.runner.acquire_write_lock(p) for p in first_roots.values()]
        self.assertTrue(all(lock is not None for lock in locks))
        try:
            alias_roots = self.runner.write_lock_roots(str(own), "danger-full-access", [], ctx, [canonical + "."])
            # The scheduler blocks before locking; the literal aliases need not share an OS lock.
            self.assertTrue(self.runner.earlier_writer_waiting(waiter, alias_roots))
        finally:
            for lock in locks:
                if lock is not None:
                    lock.close()
        if os.name == "nt":
            target.write_text("first", encoding="utf-8")
            Path(canonical + ".").write_text("second", encoding="utf-8")
            self.assertTrue(os.path.samefile(target, canonical + "."))

    @unittest.skipUnless(os.name == "nt", "Windows native runner maps /mnt drive paths")
    def test_review_external_mnt_path_shares_windows_lock(self):
        _repo, _src, own, _conv, _slot, ctx = self._setup_review_counterexample_dirs("mnt-alias")
        target = self.tmp / "external" / "shared.txt"
        target.parent.mkdir()
        canonical = str(target)
        mounted = "/mnt/" + canonical[0].lower() + canonical[2:].replace("\\", "/")
        self._make_job("mnt-first", cwd=own, scope=[canonical], context=ctx, pid=os.getpid())
        waiter = self._make_job("mnt-waiter", cwd=own, scope=[mounted], context=ctx)
        roots_a = self.runner.write_lock_roots(str(own), "danger-full-access", [], ctx, [canonical])
        roots_b = self.runner.write_lock_roots(str(own), "danger-full-access", [], ctx, [mounted])
        self.assertTrue(self.runner.earlier_writer_waiting(waiter, roots_b))
        self.assertEqual(roots_a, roots_b)
        lock_a = self.runner.acquire_write_lock(next(iter(roots_a.values())))
        self.assertIsNotNone(lock_a)
        lock_b = None
        try:
            lock_b = self.runner.acquire_write_lock(next(iter(roots_b.values())))
            self.assertIsNone(lock_b)
        finally:
            lock_a.close()
            if lock_b is not None:
                lock_b.close()

    def test_ambiguous_ancestor_keeps_full_junction_and_dotdot_checks(self):
        _repo, _src, own, conv, _slot, ctx = self._setup_review_counterexample_dirs("ambiguous-junction")
        external = self.tmp / "external-target"
        external.mkdir()
        link = own / ("shared" if os.name == "nt" else "shared.")
        if os.name == "nt":
            subprocess.run(["cmd", "/c", "mklink", "/J", str(link), str(external)], check=True, capture_output=True)
        else:
            os.symlink(external, link)
        victim = str(self.tmp / "victim.txt")
        alias = str(own / "shared." / ".." / "victim.txt")
        self._make_job("junction-first", cwd=own, scope=[victim], context=ctx, pid=os.getpid())
        waiter = self._make_job("junction-waiter", cwd=own, scope=[alias], context=ctx)
        roots = self.runner.write_lock_roots(str(own), "danger-full-access", [], ctx, [alias])
        self.assertIn(self.runner.write_lock_key(str(conv)), roots)
        self.assertIn(self.runner.write_lock_key(victim), roots)
        self.assertTrue(self.runner.earlier_writer_waiting(waiter, roots))

    def test_extended_unc_scope_keeps_absolute_ancestor_lock(self):
        _repo, _src, own, conv, _slot, ctx = self._setup_review_counterexample_dirs("unc-alias")
        canonical, alias = r"\\server\share\new.txt", r"\\?\UNC\server\share\new.txt"
        self.assertEqual(self.runner._ambiguous_external_lock_root(alias), "//server/share")
        realpath = os.path.realpath
        def resolve_without_network(p, *args, **kwargs):
            if str(p).startswith(("\\\\", "//")):
                return os.path.normpath(str(p).replace("\\", "/"))
            return realpath(p, *args, **kwargs)
        with mock.patch.object(os.path, "realpath", side_effect=resolve_without_network):
            self._make_job("unc-first", cwd=own, scope=[canonical], context=ctx, pid=os.getpid())
            waiter = self._make_job("unc-waiter", cwd=own, scope=[alias], context=ctx)
            roots = self.runner.write_lock_roots(str(own), "danger-full-access", [], ctx, [alias])
            self.assertIn(self.runner.write_lock_key(str(conv)), roots)
            self.assertIn(self.runner.write_lock_key("//server/share"), roots)
            self.assertTrue(self.runner.earlier_writer_waiting(waiter, roots))

    def test_external_scope_locks_paths_without_serializing_own_ignored_worktree(self):
        repo, _src, own, conv, slot, ctx = self._setup_review_counterexample_dirs("external")
        for external in ("/opt/x/y.md", "F:\\some\\dir\\"):
            with self.subTest(external=external):
                scope = [external, "src/a.js"]
                roots = self.runner.write_lock_roots(str(own), "danger-full-access", [], ctx, scope)
                keys = set(roots)
                self.assertNotIn(self.runner.write_lock_key(str(conv)), keys)
                self.assertIn(self.runner.write_lock_key(self.runner.local_path(external)), keys)
                self.assertIn(self.runner.write_lock_key(str(own / "src/a.js")), keys)
                expected_path = "/opt/x/y.md" if external.startswith("/") else (r"F:\some\dir" if os.name == "nt" else "/mnt/f/some/dir")
                self.assertIn(expected_path, roots.values())

        external = str(self.tmp / "external" / "shared")
        first = self._make_job("external-first", cwd=own, scope=[external, "src/a.js"], context=ctx, pid=os.getpid())
        for name, other_scope, blocked in (
            ("same", [external, "src/b.js"], True),
            ("child", [external + "/child.txt", "src/b.js"], True),
            ("parent", [str(self.tmp / "external"), "src/b.js"], True),
            ("disjoint", [external + "-other", "src/b.js"], False),
        ):
            with self.subTest(name=name):
                waiter = self._make_job("external-" + name, cwd=own, scope=other_scope, context=ctx)
                roots = self.runner.write_lock_roots(str(own), "danger-full-access", [], ctx, other_scope)
                self.assertEqual(self.runner.earlier_writer_waiting(waiter, roots), blocked)
                (waiter / "result.json").write_text('{"status":"completed"}', "utf-8")

        for scope in ([str(repo)], ["../other/tools"], ["../../../src/app.js"]):
            with self.subTest(protected_scope=scope):
                roots = self.runner.write_lock_roots(str(own), "danger-full-access", [], ctx, scope)
                self.assertIn(self.runner.write_lock_key(str(conv)), roots)
        for scope in (None, [], [None], [str(slot)]):
            roots = self.runner.write_lock_roots(str(slot), "danger-full-access", [], ctx, scope)
            self.assertIn(self.runner.write_lock_key(str(conv)), roots)
        roots = self.runner.write_lock_roots(str(own), "danger-full-access", [external], ctx, ["src/b.js"])
        self.assertNotIn(self.runner.write_lock_key(str(conv)), roots)
        self.assertIn(self.runner.write_lock_key(external), roots)

    def test_own_cwd_under_ignored_agents_worktree_does_not_escalate_junction_escape(self):
        repo = self.tmp / "repo_own_wt"
        own_wt = repo / ".agents" / "worktrees" / "dsh-own"
        other_wt = repo / ".agents" / "worktrees" / "dsh-other"
        conv = self.tmp / "wt" / "repo_own_wt" / "conv-own"
        slot1 = self.tmp / "wt" / "repo_own_wt" / "_j" / "1"
        for d in (own_wt / "tools" / "a", other_wt / "tools" / "b", conv, slot1):
            d.mkdir(parents=True, exist_ok=True)
        link_path = slot1 / ".agents"
        if os.name == "nt":
            subprocess.run(["cmd", "/c", "mklink", "/J", str(link_path), str(repo / ".agents")],
                           check=True, capture_output=True)
        else:
            os.symlink(str(repo / ".agents"), str(link_path))

        ctx = {"owner": "s-own", "task": "own", "write": True,
               "routing": {"worktree_path": str(slot1), "worktree_lock_base": str(conv),
                           "worktree_repo": str(repo), "worktree_job_id": "j-own"}}
        relocated_own = str(slot1 / ".agents" / "worktrees" / "dsh-own" / "tools" / "a")
        roots_own = self.runner.write_lock_roots(str(own_wt), "danger-full-access", [], ctx, [relocated_own])
        keys_own = [self.runner.tree_key(p) for p in roots_own.values()]
        self.assertNotIn(self.runner.tree_key(str(conv)), keys_own,
                         "scope staying inside own cwd realpath must not escalate to worktree_lock_all")
        self.assertIn(self.runner.tree_key(str(own_wt / "tools" / "a")), keys_own)

        relocated_other = str(slot1 / ".agents" / "worktrees" / "dsh-other" / "tools" / "b")
        roots_other = self.runner.write_lock_roots(str(own_wt), "danger-full-access", [], ctx, [relocated_other])
        keys_other = [self.runner.tree_key(p) for p in roots_other.values()]
        self.assertIn(self.runner.tree_key(str(conv)), keys_other,
                      "scope escaping own cwd into sibling worktree through slot junction must still lock conv_wt")
        self.assertIn(self.runner.tree_key(str(other_wt / "tools" / "b")), keys_other)

    def _setup_review_counterexample_dirs(self, suffix):
        repo = self.tmp / f"repo_ce_py_{suffix}"
        src = repo / "src"
        own_wt = repo / ".agents" / "worktrees" / "dsh-own"
        other_wt = repo / ".agents" / "worktrees" / "dsh-other"
        conv = self.tmp / "wt" / f"repo_ce_py_{suffix}" / "conv-ce"
        slot1 = self.tmp / "wt" / f"repo_ce_py_{suffix}" / "_j" / "1"
        for d in (src, own_wt / "tools", other_wt / "tools", conv, slot1):
            d.mkdir(parents=True, exist_ok=True)
        (src / "app.js").write_text("console.log(1)\n", encoding="utf-8")

        def make_link(dst, target):
            if os.name == "nt":
                subprocess.run(["cmd", "/c", "mklink", "/J", str(dst), str(target)],
                               check=True, capture_output=True)
            else:
                os.symlink(str(target), str(dst))

        make_link(repo / "sub_link", src)
        make_link(slot1 / "sub_link", repo / "sub_link")
        make_link(slot1 / ".agents", repo / ".agents")
        ctx = {"owner": f"s-ce-{suffix}", "task": "ce", "write": True,
               "routing": {"worktree_path": str(slot1), "worktree_lock_base": str(conv),
                           "worktree_repo": str(repo), "worktree_job_id": f"j-ce-{suffix}"}}
        return repo, src, own_wt, conv, slot1, ctx

    def test_review_counterexample_1a_junction_to_tracked_still_locks_all_in_runner(self):
        repo, src, _own_wt, conv, slot1, ctx = self._setup_review_counterexample_dirs("1a")
        roots_1a = self.runner.write_lock_roots(str(slot1 / "sub_link"), "danger-full-access", [], ctx, ["app.js"])
        keys_1a = [self.runner.tree_key(p) for p in roots_1a.values()]
        self.assertIn(self.runner.tree_key(str(conv)), keys_1a,
                      "1a: junction-to-tracked-dir cwd must NOT be exempt and must lock conv_wt")
        self.assertIn(self.runner.tree_key(str(src / "app.js")), keys_1a)

    def test_review_counterexample_1c_exact_ignored_root_still_locks_all_in_runner(self):
        repo, _src, _own_wt, conv, _slot1, ctx = self._setup_review_counterexample_dirs("1c")
        roots_1c = self.runner.write_lock_roots(str(repo / ".agents"), "danger-full-access", [], ctx, ["worktrees/dsh-other/tools"])
        keys_1c = [self.runner.tree_key(p) for p in roots_1c.values()]
        self.assertIn(self.runner.tree_key(str(conv)), keys_1c,
                      "1c: cwd equal to shared ignored root T must NOT be exempt and must lock conv_wt")

    def test_review_counterexample_2_dotdot_escape_still_locks_all_in_runner(self):
        _repo, src, own_wt, conv, slot1, ctx = self._setup_review_counterexample_dirs("2")
        roots_2_rel = self.runner.write_lock_roots(str(own_wt), "danger-full-access", [], ctx, ["../../../src/app.js"])
        keys_2_rel = [self.runner.tree_key(p) for p in roots_2_rel.values()]
        self.assertIn(self.runner.tree_key(str(conv)), keys_2_rel,
                      "2: relative ../../../src/app.js escaping own cwd must lock conv_wt")
        self.assertIn(self.runner.tree_key(str(src / "app.js")), keys_2_rel)

        abs_dotdot = str(slot1 / ".agents" / "worktrees" / "dsh-own" / ".." / ".." / ".." / "src" / "app.js")
        roots_2_abs = self.runner.write_lock_roots(str(own_wt), "danger-full-access", [], ctx, [abs_dotdot])
        keys_2_abs = [self.runner.tree_key(p) for p in roots_2_abs.values()]
        self.assertIn(self.runner.tree_key(str(conv)), keys_2_abs,
                      "2: absolute path with .. after junction must resolve .. after realpath and lock conv_wt")
        self.assertIn(self.runner.tree_key(str(src / "app.js")), keys_2_abs)

    @unittest.skipIf(os.name == "nt", "WSL /mnt/<drive>/ case-folding only applies on POSIX")
    def test_wsl_mnt_uppercase_ignored_dir_exempt_matches_js(self):
        # Mirror WSL (IS_WIN=False) with /mnt/<drive>/... paths and uppercase dir name in conversation-links.exclude.
        real_repo = self.tmp / "wsl_repo"
        real_own = real_repo / "MyIgnored" / "worktrees" / "dsh-own"
        real_tool = real_own / "tools" / "a"
        real_conv = self.tmp / "wsl_conv"
        real_slot = self.tmp / "wsl_slot"
        slot_gitdir = self.tmp / "wsl_slot_gitdir"
        for d in (real_tool, real_conv, real_slot, slot_gitdir):
            d.mkdir(parents=True, exist_ok=True)
        (real_slot / ".git").write_text(f"gitdir: {slot_gitdir}\n", encoding="utf-8")
        (slot_gitdir / "conversation-links.exclude").write_text("/MyIgnored\n", encoding="utf-8")

        wsl_repo = "/mnt/f/Project"
        wsl_own = "/mnt/f/Project/MyIgnored/worktrees/dsh-own"
        wsl_tool = "/mnt/f/Project/MyIgnored/worktrees/dsh-own/tools/a"
        wsl_conv = "/mnt/f/conversation-worktrees/Project/conv-1"
        wsl_slot = "/mnt/f/conversation-worktrees/Project/_j/1"

        def to_real(p):
            s = os.path.normpath(str(p))
            for prefix, target in (
                (wsl_repo, str(real_repo)),
                (wsl_slot, str(real_slot)),
                (wsl_conv, str(real_conv)),
            ):
                if s.lower() == prefix.lower():
                    return target
                if s.lower().startswith(prefix.lower() + "/"):
                    return target + s[len(prefix):]
            return s

        orig_realpath = os.path.realpath
        orig_is_real_dir = self.runner._is_real_directory
        orig_read_exclude = self.runner._read_exclude_links

        def fake_realpath(p):
            s = os.path.normpath(str(p))
            if s.lower().startswith("/mnt/f/"):
                return s
            return orig_realpath(p)

        def fake_is_real_dir(p):
            return orig_is_real_dir(to_real(p))

        def fake_read_exclude(slot_path, *args, **kwargs):
            return orig_read_exclude(to_real(slot_path), *args, **kwargs)

        ctx = {
            "owner": "s-wsl-upper",
            "task": "wsl uppercase ignored dir",
            "write": True,
            "routing": {
                "worktree_path": wsl_slot,
                "worktree_lock_base": wsl_conv,
                "worktree_repo": wsl_repo,
                "worktree_job_id": "j-wsl-upper",
            },
        }
        with mock.patch.object(os.path, "realpath", side_effect=fake_realpath), \
             mock.patch.object(self.runner, "_is_real_directory", side_effect=fake_is_real_dir), \
             mock.patch.object(self.runner, "_read_exclude_links", side_effect=fake_read_exclude):
            roots = self.runner.write_lock_roots(wsl_own, "danger-full-access", [], ctx, [wsl_tool])
            wsl_sibling = "/mnt/f/Project/MyIgnored/worktrees/dsh-other/tools/b"
            roots_sibling = self.runner.write_lock_roots(wsl_own, "danger-full-access", [], ctx, [wsl_sibling])
        keys = [self.runner.tree_key(p) for p in roots.values()]
        self.assertNotIn(self.runner.tree_key(wsl_conv), keys,
                         "WSL /mnt/<drive>/ uppercase ignored dir (MyIgnored) must be exempt like JS")
        self.assertIn(self.runner.tree_key(wsl_tool), keys)
        keys_sibling = [self.runner.tree_key(p) for p in roots_sibling.values()]
        self.assertIn(self.runner.tree_key(wsl_conv), keys_sibling,
                      "WSL /mnt/<drive>/ scope escaping into sibling worktree under MyIgnored must still lock conv_wt")

    @unittest.skipUnless(os.name == "nt", "Windows 8.3 short path test")
    def test_r2_4a_windows_83_short_worktree_path_vs_long_cwd_detects_junction_escape(self):
        import ctypes
        long_root = self.tmp / "longdirectoryname-perjob-r2-4a"
        repo = long_root / "repo_r2_4a"
        conv = long_root / "wt" / "repo_r2_4a" / "conv-r2-4a"
        slot1 = long_root / "wt" / "repo_r2_4a" / "_j" / "1"
        for d in (repo / "data", conv, slot1):
            d.mkdir(parents=True, exist_ok=True)
        link_path = slot1 / "data"
        subprocess.run(["cmd", "/c", "mklink", "/J", str(link_path), str(repo / "data")],
                       check=True, capture_output=True)

        def to_short(p):
            buf = ctypes.create_unicode_buffer(1024)
            n = ctypes.windll.kernel32.GetShortPathNameW(str(p), buf, len(buf))
            return buf.value if n else str(p)

        short_slot1 = to_short(slot1)
        short_conv = to_short(conv)
        long_cwd = os.path.realpath(short_slot1)
        if short_slot1.lower() == long_cwd.lower():
            self.skipTest("Windows volume does not have 8.3 short names enabled")

        # routing.worktree_path is 8.3 short path while execute() expands args.cwd to long realpath!
        ctx = {
            "owner": "s-r2-4a",
            "task": "A",
            "write": True,
            "routing": {
                "worktree_path": short_slot1,
                "worktree_lock_base": short_conv,
                "worktree_job_id": "j-r24a",
            },
        }
        roots = self.runner.write_lock_roots(long_cwd, "danger-full-access", [], ctx, ["data/out.json"])
        keys = [self.runner.tree_key(p) for p in roots.values()]
        self.assertIn(self.runner.tree_key(str(conv)), keys,
                      "short routing.worktree_path vs long cwd must still detect junction escape and lock conv_wt")
        self.assertIn(self.runner.tree_key(str(repo / "data" / "out.json")), keys,
                      "short routing.worktree_path vs long cwd must also lock physical junction target")

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_unexpected_deletions_blocks_auto_commit_and_marks_manual_review(self):
        repo = self.tmp / "del-guard-repo"
        (repo / "src").mkdir(parents=True)
        (repo / "keepdir").mkdir(parents=True)
        (repo / "extra").mkdir(parents=True)
        (repo / "src" / "a.txt").write_text("a\n", "utf-8")
        (repo / "keepdir" / "important.txt").write_text("keep\n", "utf-8")
        (repo / "extra" / "temp.txt").write_text("temp\n", "utf-8")

        def git_in(cwd, *argv):
            return subprocess.run(
                ["git", "-C", str(cwd), "-c", "user.name=t", "-c", "user.email=t@t", *argv],
                check=True, capture_output=True, text=True,
            ).stdout

        git_in(repo, "init", "-q", "-b", "main")
        git_in(repo, "add", "-A")
        git_in(repo, "commit", "-q", "-m", "base")

        wt = self.tmp / "del-guard-wt"
        git_in(repo, "worktree", "add", "-q", "-b", "conv/delguard", str(wt))
        base_head = git_in(wt, "rev-parse", "HEAD").strip()

        # 1. With declared scope: deleting a tracked file outside scope MUST be rejected and marked for manual review.
        (wt / "src" / "a.txt").write_text("edited\n", "utf-8")
        (wt / "keepdir" / "important.txt").unlink()
        run_dir = self.tmp / "run-1"
        run_dir.mkdir(parents=True, exist_ok=True)
        ctx = {
            "owner": "s-del",
            "task": "Edit src/a.txt",
            "write": True,
            "routing": {"worktree_path": str(wt), "worktree_branch": "conv/delguard"},
        }
        result = {
            "status": "completed",
            "cwd": str(wt),
            "scope": ["src/a.txt"],
            "scope_paths": [str((wt / "src" / "a.txt").resolve())],
            "structured": {"summary": "Edited src/a.txt", "criteria": [{"criterion": "c1", "status": "met", "evidence": "ok"}]},
        }
        self.runner.commit_worktree(ctx, run_dir, result, baseline=(base_head, {}))
        self.assertNotIn("worktree_commit", result, f"must refuse auto-commit, got: {result}")
        self.assertEqual(git_in(wt, "rev-parse", "HEAD").strip(), base_head, "HEAD must not advance")
        self.assertEqual(result.get("needs_manual_review"), True)
        self.assertEqual(result.get("unexpected_deletions"), ["keepdir/important.txt"])
        self.assertIn("keepdir/important.txt", result.get("worktree_commit_error", ""))
        summary = self.runner.review_summary(result)
        self.assertEqual(summary["review_status"], "needs_attention")

        # Restore keepdir/important.txt for next subtest.
        git_in(wt, "checkout", "--", "keepdir/important.txt")

        # 2. Without scope: deleting a tracked file NOT mentioned in task or report MUST also be rejected.
        (wt / "keepdir" / "important.txt").unlink()
        result_no_scope = {
            "status": "completed",
            "cwd": str(wt),
            "structured": {"summary": "Edited src/a.txt only", "criteria": [{"criterion": "c1", "status": "met", "evidence": "ok"}]},
        }
        self.runner.commit_worktree(ctx, run_dir, result_no_scope, baseline=(base_head, {}))
        self.assertNotIn("worktree_commit", result_no_scope, "unmentioned deletion without scope must be refused")
        self.assertEqual(result_no_scope.get("needs_manual_review"), True)
        self.assertEqual(result_no_scope.get("unexpected_deletions"), ["keepdir/important.txt"])

        # 3. Without scope, even if task/report explicitly mention the deleted path -> STILL refused (no text matching)!
        ctx_mentioned = {**ctx, "task": "删除 keepdir/important.txt 并更新 src/a.txt"}
        result_mentioned = {
            "status": "completed",
            "cwd": str(wt),
            "structured": {"summary": "Deleted keepdir/important.txt; git status is clean", "criteria": [{"criterion": "c1", "status": "met", "evidence": "ok"}]},
        }
        self.runner.commit_worktree(ctx_mentioned, run_dir, result_mentioned, baseline=(base_head, {}))
        self.assertNotIn("worktree_commit", result_mentioned, f"no-scope deletion must be refused even when mentioned, got: {result_mentioned}")
        self.assertEqual(result_mentioned.get("needs_manual_review"), True)
        self.assertEqual(result_mentioned.get("unexpected_deletions"), ["keepdir/important.txt"])

        git_in(wt, "checkout", "--", "keepdir/important.txt")

        (wt / "extra" / "temp.txt").unlink()
        result_wr = {
            "status": "completed",
            "cwd": str(wt),
            "scope": ["src/a.txt"],
            "scope_paths": [str((wt / "src" / "a.txt").resolve())],
            "task_options": {"writable_roots": [str((wt / "extra").resolve())]},
            "files_changed": [{"path": "extra/temp.txt", "change": "deleted"}],
            "structured": {"summary": "Cleaned extra/temp.txt", "criteria": [{"criterion": "c1", "status": "met", "evidence": "ok"}]},
        }
        self.runner.commit_worktree(ctx, run_dir, result_wr, baseline=(base_head, {}))
        self.assertEqual(result_wr.get("unexpected_deletions"), ["extra/temp.txt"])
        self.assertEqual(git_in(wt, "rev-parse", "HEAD").strip(), base_head)
        authorized = {"cwd": str(wt), "scope": ["src/a.txt", "extra/temp.txt"],
                      "structured": RunnerTests().sample_report(files_changed=["src/a.txt", "extra/temp.txt"]),
                      "files_changed": [*result_wr["files_changed"], {"path": "src/a.txt", "change": "modified"}]}
        self.runner.commit_worktree(ctx, run_dir, authorized, baseline=(base_head, {}))
        self.assertIn("worktree_commit", authorized)
        self.assertNotEqual(git_in(wt, "rev-parse", "HEAD").strip(), base_head)

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_review195_ba679ec4_root_scope_and_subdir_cwd_relative_scope(self):
        repo = self.tmp / "ba679ec4-repo"
        (repo / "T172-work").mkdir(parents=True)
        (repo / "subdir").mkdir(parents=True)
        for i in range(1, 12):
            (repo / "T172-work" / f"f{i:02d}.txt").write_text(f"file-{i}\n", "utf-8")
        (repo / "a.txt").write_text("root-a\n", "utf-8")
        (repo / "subdir" / "a.txt").write_text("subdir-a\n", "utf-8")

        def git_in(cwd, *argv):
            return subprocess.run(
                ["git", "-C", str(cwd), "-c", "user.name=t", "-c", "user.email=t@t", *argv],
                check=True, capture_output=True, text=True,
            ).stdout

        git_in(repo, "init", "-q", "-b", "main")
        git_in(repo, "add", "-A")
        git_in(repo, "commit", "-q", "-m", "base")

        conv = self.tmp / "ba679ec4-wt" / "d70d85ff"
        slot = self.tmp / "ba679ec4-wt" / "_j" / "7"
        git_in(repo, "worktree", "add", "-q", "-b", "conv/d70d85ff", str(conv))
        git_in(repo, "worktree", "add", "-q", "-b", "job/d70d85ff/4beb7530", str(slot))
        base_head = git_in(slot, "rev-parse", "HEAD").strip()
        run_dir = self.tmp / "run-ba679ec4"
        run_dir.mkdir(parents=True, exist_ok=True)
        ctx = {
            "owner": "session-d70d85ff",
            "task": "Check status and clean up",
            "write": True,
            "routing": {
                "worktree_path": str(slot),
                "worktree_lock_base": str(conv),
                "worktree_repo": str(repo),
                "worktree_branch": "job/d70d85ff/4beb7530",
            },
        }

        # 1. Real incident ba679ec4 shape: 11 files in T172-work/ deleted while scope is slot root (or '.', conv root, repo root).
        for i in range(1, 12):
            (slot / "T172-work" / f"f{i:02d}.txt").unlink()

        for bad_scope in ([str(slot)], ["."], [str(conv)], [str(repo)]):
            res = {
                "status": "completed",
                "cwd": str(slot),
                "scope": bad_scope,
                "structured": {"summary": "git status is clean", "criteria": [{"criterion": "c1", "status": "met", "evidence": "ok"}]},
            }
            self.runner.commit_worktree(ctx, run_dir, res, baseline=(base_head, {}))
            self.assertNotIn("worktree_commit", res, f"root scope {bad_scope} MUST NOT authorize 11 deletions: {res}")
            self.assertEqual(git_in(slot, "rev-parse", "HEAD").strip(), base_head)
            self.assertEqual(res.get("needs_manual_review"), True)
            self.assertEqual(len(res.get("unexpected_deletions") or []), 11)
            self.assertEqual(self.runner.review_summary(res)["review_status"], "needs_attention")

        git_in(slot, "checkout", "--", "T172-work")

        # 2. Subdirectory cwd with relative scope ['a.txt']: deleting root a.txt is refused, deleting subdir/a.txt is allowed.
        (slot / "a.txt").unlink()
        (slot / "subdir" / "a.txt").unlink()
        res_sub = {
            "status": "completed",
            "cwd": str(slot / "subdir"),
            "scope": ["a.txt"],
            "structured": {"summary": "updated", "criteria": [{"criterion": "c1", "status": "met", "evidence": "ok"}]},
        }
        self.runner.commit_worktree(ctx, run_dir, res_sub, baseline=(base_head, {}))
        self.assertNotIn("worktree_commit", res_sub, "deleting root a.txt must be blocked when cwd=slot/subdir and scope=['a.txt']")
        self.assertEqual(res_sub.get("unexpected_deletions"), ["a.txt"])

        git_in(slot, "checkout", "--", "a.txt")
        res_sub_ok = {
            "status": "completed",
            "cwd": str(slot / "subdir"),
            "scope": ["a.txt"],
            "files_changed": [{"path": "a.txt", "change": "deleted"}],
            "structured": RunnerTests().sample_report(files_changed=["a.txt"]),
        }
        self.runner.commit_worktree(ctx, run_dir, res_sub_ok, baseline=(base_head, {}))
        self.assertNotEqual(git_in(slot, "rev-parse", "HEAD").strip(), base_head)
        self.assertIn("worktree_commit", res_sub_ok, f"deleting subdir/a.txt under cwd=slot/subdir scope=['a.txt'] should commit: {res_sub_ok}")

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_intent_merge_commit_worktree_merging_prefix_and_list_jobs_intent_branch(self):
        repo = self.tmp / "merge-prefix-repo"
        repo.mkdir(parents=True)
        (repo / "a.txt").write_text("base\n", "utf-8")

        def git_in(cwd, *argv):
            return subprocess.run(
                ["git", "-C", str(cwd), "-c", "user.name=t", "-c", "user.email=t@t", *argv],
                check=True, capture_output=True, text=True,
            ).stdout

        git_in(repo, "init", "-q", "-b", "main")
        git_in(repo, "add", "-A")
        git_in(repo, "commit", "-q", "-m", "base")

        # Create conflicting side branch and start a merge in progress
        git_in(repo, "checkout", "-q", "-b", "side")
        (repo / "a.txt").write_text("from-side\n", "utf-8")
        git_in(repo, "add", "-A")
        git_in(repo, "commit", "-q", "-m", "side-job: side edit")

        git_in(repo, "checkout", "-q", "main")
        (repo / "a.txt").write_text("from-main\n", "utf-8")
        git_in(repo, "add", "-A")
        git_in(repo, "commit", "-q", "-m", "main-job: main edit")
        git_in(repo, "switch", "-qc", "job/intent1/res123")

        merge_proc = subprocess.run(
            ["git", "-C", str(repo), "-c", "user.name=t", "-c", "user.email=t@t", "merge", "--no-ff", "--no-commit", "side"],
            capture_output=True, text=True,
        )
        self.assertNotEqual(merge_proc.returncode, 0, "expected conflict to create MERGE_HEAD")
        baseline = self.runner.worktree_commit_baseline(str(repo))
        # Resolve conflict cleanly
        (repo / "a.txt").write_text("merged-both\n", "utf-8")

        run_dir = self.tmp / "20261206-181000-res123"
        run_dir.mkdir(parents=True, exist_ok=True)
        ctx = {
            "owner": "session-intent1",
            "task": "Resolve conflict in a.txt",
            "acceptance": ["a.txt conflict resolved cleanly"],
            "write": True,
            "routing": {
                "worktree_path": str(repo),
                "worktree_branch": "job/intent1/res123",
                "worktree_intent_branch": "intent/intent1/I1",
                "intent_id": "I1",
            },
        }
        res = {"status": "completed", "cwd": str(repo), "scope": ["a.txt"]}
        self.runner.commit_worktree(ctx, run_dir, res, baseline=baseline)
        self.assertIn("worktree_commit", res, f"conflict resolution commit must succeed: {res}")
        subject = git_in(repo, "show", "-s", "--format=%s", res["worktree_commit"]).strip()
        self.assertTrue(
            subject.startswith("20261206-181000-res123:"),
            f"conflict-resolution merge commit must carry job_id prefix, got: {subject!r}",
        )
        parents = git_in(repo, "rev-list", "--parents", "-n", "1", res["worktree_commit"]).strip().split()[1:]
        self.assertEqual(len(parents), 2, "must still be a real 2-parent merge commit")

        # Verify list_jobs exposes worktree_intent_branch from context.routing
        fake_home = self.tmp / "runner-home-intent"
        job_dir = fake_home / "jobs" / "20261206-181000-res123"
        job_dir.mkdir(parents=True, exist_ok=True)
        (job_dir / "args.json").write_text(json.dumps({
            "cwd": str(repo),
            "sandbox": "workspace-write",
            "context": ctx,
        }), "utf-8")
        (job_dir / "result.json").write_text(json.dumps({
            "job_id": "20261206-181000-res123",
            "cwd": str(repo),
            "status": "completed",
            "started_at": 1700000000,
        }), "utf-8")
        list_args = SimpleNamespace(
            command="list", owner="session-intent1", also_owner=[], cwd=None, job_id=[],
            status=None, needs_attention=False, offset=0, limit=20,
            thread_id=None, parent_job=None, task_key=None, verification_of=None,
        )
        with mock.patch.object(self.runner, "HOME", fake_home):
            listed = self.runner.list_jobs(list_args)
        matched = [j for j in listed["jobs"] if j["job_id"] == "20261206-181000-res123"]
        self.assertEqual(len(matched), 1)
        self.assertEqual(matched[0]["context"].get("worktree_intent_branch"), "intent/intent1/I1")
        self.assertEqual(matched[0]["context"].get("intent_id"), "I1")

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_must_fix_4_commit_worktree_handles_self_commit_and_rejects_bad_base_or_deletions(self):
        def git_in(cwd, *argv):
            return subprocess.run(
                ["git", "-C", str(cwd), "-c", "user.name=t", "-c", "user.email=t@t", *argv],
                check=True, capture_output=True, text=True,
            ).stdout.strip()

        def init_repo(name):
            repo = self.tmp / name
            repo.mkdir(parents=True)
            (repo / "a.txt").write_text("a-base\n", "utf-8")
            (repo / "protected.txt").write_text("keep-me\n", "utf-8")
            git_in(repo, "init", "-q", "-b", "main")
            git_in(repo, "add", "-A")
            git_in(repo, "commit", "-q", "-m", "base")
            (repo / "a.txt").write_text("a-v1\n", "utf-8")
            git_in(repo, "add", "-A")
            git_in(repo, "commit", "-q", "-m", "base2")
            base_sha = git_in(repo, "rev-parse", "HEAD")
            return repo, base_sha

        # 4a: Executor self-committed an in-scope edit leaving a clean working tree -> must record worktree_commit == HEAD
        repo_ok, base_ok = init_repo("mf4-self-commit-ok")
        git_in(repo_ok, "switch", "-qc", "job/mf4/ok")
        (repo_ok / "a.txt").write_text("a-self-committed\n", "utf-8")
        git_in(repo_ok, "add", "-A")
        git_in(repo_ok, "commit", "-q", "-m", "executor manual commit")
        head_ok = git_in(repo_ok, "rev-parse", "HEAD")
        run_dir_ok = self.tmp / "20261206-182001-mf4ok"
        run_dir_ok.mkdir(parents=True, exist_ok=True)
        ctx_ok = {
            "owner": "session-mf4",
            "task": "Update a.txt",
            "write": True,
            "routing": {
                "worktree_path": str(repo_ok),
                "worktree_base": base_ok,
                "worktree_branch": "job/mf4/ok",
            },
        }
        res_ok = {"status": "completed", "cwd": str(repo_ok), "scope": ["a.txt"],
                  "files_changed_source": "codex_events", "files_changed": [{"path": "a.txt", "change": "update"}]}
        self.runner.commit_worktree(ctx_ok, run_dir_ok, res_ok, baseline=(base_ok, {}))
        self.assertEqual(res_ok.get("worktree_commit"), head_ok, f"clean self-commit must record worktree_commit=HEAD: {res_ok}")
        self.assertNotIn("worktree_commit_error", res_ok)

        # 4b: Executor self-committed an out-of-scope deletion leaving a clean working tree -> must reject with unexpected_deletions
        repo_del, base_del = init_repo("mf4-self-commit-del")
        git_in(repo_del, "switch", "-qc", "job/mf4/del")
        (repo_del / "protected.txt").unlink()
        git_in(repo_del, "add", "-A")
        git_in(repo_del, "commit", "-q", "-m", "executor self-commit deleting protected")
        run_dir_del = self.tmp / "20261206-182002-mf4del"
        run_dir_del.mkdir(parents=True, exist_ok=True)
        ctx_del = {
            "owner": "session-mf4",
            "task": "Update a.txt only",
            "write": True,
            "routing": {
                "worktree_path": str(repo_del),
                "worktree_base": base_del,
                "worktree_branch": "job/mf4/del",
            },
        }
        res_del = {"status": "completed", "cwd": str(repo_del), "scope": ["a.txt"]}
        self.runner.commit_worktree(ctx_del, run_dir_del, res_del, baseline=(base_del, {}))
        self.assertIn("worktree_commit_error", res_del, f"out-of-scope self-commit deletion must fail: {res_del}")
        self.assertEqual(res_del.get("unexpected_deletions"), ["protected.txt"])
        self.assertTrue(res_del.get("needs_manual_review"))
        self.assertNotIn("worktree_commit", res_del)

        # 4c: Executor rewrote history (git reset --hard HEAD~1 + new commit) so HEAD is NOT descendant of worktree_base -> must error
        repo_rst, base_rst = init_repo("mf4-self-commit-reset")
        git_in(repo_rst, "switch", "-qc", "job/mf4/rst")
        git_in(repo_rst, "reset", "--hard", "HEAD~1")
        (repo_rst / "a.txt").write_text("a-rewritten\n", "utf-8")
        git_in(repo_rst, "add", "-A")
        git_in(repo_rst, "commit", "-q", "-m", "rewritten commit")
        run_dir_rst = self.tmp / "20261206-182003-mf4rst"
        run_dir_rst.mkdir(parents=True, exist_ok=True)
        ctx_rst = {
            "owner": "session-mf4",
            "task": "Update a.txt",
            "write": True,
            "routing": {
                "worktree_path": str(repo_rst),
                "worktree_base": base_rst,
                "worktree_branch": "job/mf4/rst",
            },
        }
        res_rst = {"status": "completed", "cwd": str(repo_rst), "scope": ["a.txt"]}
        self.runner.commit_worktree(ctx_rst, run_dir_rst, res_rst, baseline=(base_rst, {}))
        self.assertIn("worktree_commit_error", res_rst, f"HEAD not descending from worktree_base must be rejected: {res_rst}")
        self.assertNotIn("worktree_commit", res_rst)

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_autoresolve_self_committed_merge_allows_main_deletions_and_blocks_new_deletions(self):
        def git_in(cwd, *argv):
            return subprocess.run(
                ["git", "-C", str(cwd), "-c", "user.name=t", "-c", "user.email=t@t", *argv],
                check=True, capture_output=True, text=True,
            ).stdout.strip()

        def setup_conflict_merge_repo(name):
            repo = self.tmp / name
            repo.mkdir(parents=True)
            (repo / "shared.txt").write_text("base\n", "utf-8")
            (repo / "obsolete_on_main.txt").write_text("old\n", "utf-8")
            (repo / "protected.txt").write_text("keep\n", "utf-8")
            git_in(repo, "init", "-q", "-b", "main")
            git_in(repo, "add", "-A")
            git_in(repo, "commit", "-q", "-m", "base")
            git_in(repo, "checkout", "-q", "-b", "job/ar/res1")
            (repo / "shared.txt").write_text("from-intent\n", "utf-8")
            git_in(repo, "add", "-A")
            git_in(repo, "commit", "-q", "-m", "intent edit")
            base_sha = git_in(repo, "rev-parse", "HEAD")
            git_in(repo, "checkout", "-q", "main")
            (repo / "shared.txt").write_text("from-main\n", "utf-8")
            (repo / "obsolete_on_main.txt").unlink()
            git_in(repo, "add", "-A")
            git_in(repo, "commit", "-q", "-m", "main edit and delete obsolete")
            git_in(repo, "checkout", "-q", "job/ar/res1")
            subprocess.run(
                ["git", "-C", str(repo), "-c", "user.name=t", "-c", "user.email=t@t", "merge", "--no-edit", "main"],
                capture_output=True, text=True,
            )
            return repo, base_sha

        repo_ok, base_ok = setup_conflict_merge_repo("ar-merge-main-del-ok")
        (repo_ok / "shared.txt").write_text("from-main\nfrom-intent\n", "utf-8")
        git_in(repo_ok, "add", "-A")
        git_in(repo_ok, "commit", "-q", "-m", "resolve conflict with main")
        head_ok = git_in(repo_ok, "rev-parse", "HEAD")
        run_dir_ok = self.tmp / "20261206-193001-arok"
        run_dir_ok.mkdir(parents=True, exist_ok=True)
        ctx_ok = {
            "owner": "session-ar",
            "task": "Resolve conflict with main",
            "write": True,
            "routing": {
                "worktree_path": str(repo_ok),
                "worktree_base": base_ok,
                "worktree_branch": "job/ar/res1",
                "worktree_trusted_merge_refs": ["refs/heads/main"],
                "auto_resolve": True,
            },
        }
        res_ok = {"status": "completed", "cwd": str(repo_ok), "scope": ["shared.txt"],
                  "files_changed_source": "codex_events", "files_changed": [{"path": "shared.txt", "change": "update"}]}
        self.runner.commit_worktree(ctx_ok, run_dir_ok, res_ok, baseline=(base_ok, {}))
        self.assertEqual(res_ok.get("worktree_commit"), head_ok, f"merge commit carrying main's deletion must succeed: {res_ok}")
        self.assertNotIn("worktree_commit_error", res_ok)

        repo_bad, base_bad = setup_conflict_merge_repo("ar-merge-main-del-bad")
        (repo_bad / "shared.txt").write_text("from-main\nfrom-intent\n", "utf-8")
        (repo_bad / "protected.txt").unlink()
        git_in(repo_bad, "add", "-A")
        git_in(repo_bad, "commit", "-q", "-m", "resolve conflict but accidentally delete protected")
        run_dir_bad = self.tmp / "20261206-193002-arbad"
        run_dir_bad.mkdir(parents=True, exist_ok=True)
        ctx_bad = {
            "owner": "session-ar",
            "task": "Resolve conflict with main",
            "write": True,
            "routing": {
                "worktree_path": str(repo_bad),
                "worktree_base": base_bad,
                "worktree_branch": "job/ar/res1",
                "worktree_trusted_merge_refs": ["refs/heads/main"],
                "auto_resolve": True,
            },
        }
        res_bad = {"status": "completed", "cwd": str(repo_bad), "scope": ["shared.txt"]}
        self.runner.commit_worktree(ctx_bad, run_dir_bad, res_bad, baseline=(base_bad, {}))
        self.assertIn("worktree_commit_error", res_bad, f"deleting protected.txt during merge must be blocked: {res_bad}")
        self.assertEqual(res_bad.get("unexpected_deletions"), ["protected.txt"])
        self.assertNotIn("worktree_commit", res_bad)

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_review_1_merge_deletions_block_A_B_C_and_staged_merge_and_keep_legacy_conv_strict(self):
        def git_in(cwd, *argv, check=True):
            return subprocess.run(
                ["git", "-C", str(cwd), "-c", "user.name=t", "-c", "user.email=t@t", *argv],
                check=check, capture_output=True, text=True,
            )

        def setup_repo(name):
            repo = self.tmp / name
            repo.mkdir(parents=True)
            (repo / "shared.txt").write_text("base\n", "utf-8")
            (repo / "protected.txt").write_text("keep\n", "utf-8")
            (repo / "obsolete_on_main.txt").write_text("old\n", "utf-8")
            git_in(repo, "init", "-q", "-b", "main")
            git_in(repo, "add", "-A")
            git_in(repo, "commit", "-q", "-m", "base")
            c0 = git_in(repo, "rev-parse", "HEAD").stdout.strip()
            git_in(repo, "checkout", "-q", "-b", "job/ar/work")
            (repo / "shared.txt").write_text("from-intent\n", "utf-8")
            git_in(repo, "add", "-A")
            git_in(repo, "commit", "-q", "-m", "intent edit")
            base_sha = git_in(repo, "rev-parse", "HEAD").stdout.strip()
            git_in(repo, "checkout", "-q", "main")
            (repo / "shared.txt").write_text("from-main\n", "utf-8")
            (repo / "other_on_main.txt").write_text("main-added\n", "utf-8")
            (repo / "obsolete_on_main.txt").unlink()
            git_in(repo, "add", "-A")
            git_in(repo, "commit", "-q", "-m", "main edit + add other + delete obsolete")
            git_in(repo, "checkout", "-q", "job/ar/work")
            return repo, c0, base_sha

        def run_commit(repo, base_sha, run_name, trusted_refs=None, *, resolved=False):
            run_dir = self.tmp / run_name
            run_dir.mkdir(parents=True, exist_ok=True)
            routing = {
                "worktree_path": str(repo),
                "worktree_base": base_sha,
                "worktree_branch": "job/ar/work",
            }
            if trusted_refs is not None:
                routing["worktree_trusted_merge_refs"] = list(trusted_refs)
                routing["auto_resolve"] = True
            ctx = {"owner": "session-r1", "task": "Resolve conflict", "write": True, "routing": routing}
            res = {"status": "completed", "cwd": str(repo), "scope": ["shared.txt"]}
            if resolved:
                res.update(files_changed_source="codex_events", files_changed=[{"path": "shared.txt", "change": "update"}])
            self.runner.commit_worktree(ctx, run_dir, res, baseline=(base_sha, {}))
            return res

        # Counterexample A1: git merge main + delete out-of-scope file added on main (self-committed)
        repo_a1, _, base_a1 = setup_repo("r1-a1-rm-main-added")
        git_in(repo_a1, "merge", "--no-edit", "main", check=False)
        (repo_a1 / "shared.txt").write_text("from-main\nfrom-intent\n", "utf-8")
        (repo_a1 / "other_on_main.txt").unlink()
        git_in(repo_a1, "add", "-A")
        git_in(repo_a1, "commit", "-q", "-m", "merge main and drop other_on_main")
        res_a1 = run_commit(repo_a1, base_a1, "20261206-200101-r1a1", trusted_refs=["refs/heads/main"])
        self.assertIn("worktree_commit_error", res_a1, f"A1 must be blocked: {res_a1}")
        self.assertIn("other_on_main.txt", res_a1.get("unexpected_deletions") or [])
        self.assertNotIn("worktree_commit", res_a1)

        # Counterexample A2: git merge -s ours main (silently drops other_on_main.txt)
        repo_a2, _, base_a2 = setup_repo("r1-a2-merge-ours")
        git_in(repo_a2, "merge", "-s", "ours", "--no-edit", "main")
        res_a2 = run_commit(repo_a2, base_a2, "20261206-200102-r1a2", trusted_refs=["refs/heads/main"])
        self.assertIn("worktree_commit_error", res_a2, f"A2 (merge -s ours) must be blocked: {res_a2}")
        self.assertIn("other_on_main.txt", res_a2.get("unexpected_deletions") or [])
        self.assertNotIn("worktree_commit", res_a2)

        # Counterexample A3: MERGE_HEAD active (staged merge) while deleting other_on_main.txt added on main
        repo_a3, _, base_a3 = setup_repo("r1-a3-staged-merge")
        git_in(repo_a3, "merge", "--no-commit", "main", check=False)
        (repo_a3 / "shared.txt").write_text("from-main\nfrom-intent\n", "utf-8")
        (repo_a3 / "other_on_main.txt").unlink()
        res_a3 = run_commit(repo_a3, base_a3, "20261206-200103-r1a3", trusted_refs=["refs/heads/main"])
        self.assertIn("worktree_commit_error", res_a3, f"A3 (staged MERGE_HEAD drop) must be blocked: {res_a3}")
        self.assertIn("other_on_main.txt", res_a3.get("unexpected_deletions") or [])
        self.assertNotIn("worktree_commit", res_a3)

        # Counterexample B1: forged orphan commit merged to drop protected.txt
        repo_b1, _, base_b1 = setup_repo("r1-b1-orphan")
        git_in(repo_b1, "checkout", "--orphan", "forged-orphan")
        git_in(repo_b1, "rm", "-rf", "-q", ".")
        (repo_b1 / "shared.txt").write_text("orphan\n", "utf-8")
        git_in(repo_b1, "add", "-A")
        git_in(repo_b1, "commit", "-q", "-m", "orphan commit")
        git_in(repo_b1, "checkout", "-q", "job/ar/work")
        git_in(repo_b1, "merge", "--allow-unrelated-histories", "--no-edit", "forged-orphan", check=False)
        (repo_b1 / "shared.txt").write_text("resolved\n", "utf-8")
        if (repo_b1 / "protected.txt").exists():
            (repo_b1 / "protected.txt").unlink()
        git_in(repo_b1, "add", "-A")
        git_in(repo_b1, "commit", "-q", "-m", "merge orphan and drop protected")
        res_b1 = run_commit(repo_b1, base_b1, "20261206-200104-r1b1", trusted_refs=["refs/heads/main"])
        self.assertIn("worktree_commit_error", res_b1, f"B1 (orphan merge) must be blocked: {res_b1}")
        self.assertIn("protected.txt", res_b1.get("unexpected_deletions") or [])
        self.assertNotIn("worktree_commit", res_b1)

        # Counterexample B2: forged side branch from earlier ancestor deleting protected.txt (both staged MERGE_HEAD and committed)
        repo_b2, c0_b2, base_b2 = setup_repo("r1-b2-forged-branch")
        git_in(repo_b2, "checkout", "-q", "-b", "forged-side", c0_b2)
        (repo_b2 / "protected.txt").unlink()
        (repo_b2 / "shared.txt").write_text("from-forged\n", "utf-8")
        git_in(repo_b2, "add", "-A")
        git_in(repo_b2, "commit", "-q", "-m", "forged side deletes protected")
        git_in(repo_b2, "checkout", "-q", "job/ar/work")
        git_in(repo_b2, "merge", "--no-commit", "forged-side", check=False)
        (repo_b2 / "shared.txt").write_text("resolved\n", "utf-8")
        res_b2_staged = run_commit(repo_b2, base_b2, "20261206-200105-r1b2s", trusted_refs=["refs/heads/main"])
        self.assertIn("worktree_commit_error", res_b2_staged, f"B2 staged untrusted MERGE_HEAD must be blocked: {res_b2_staged}")
        self.assertIn("protected.txt", res_b2_staged.get("unexpected_deletions") or [])
        git_in(repo_b2, "add", "-A")
        git_in(repo_b2, "commit", "-q", "-m", "merge forged side")
        res_b2_committed = run_commit(repo_b2, base_b2, "20261206-200106-r1b2c", trusted_refs=["refs/heads/main"])
        self.assertIn("worktree_commit_error", res_b2_committed, f"B2 committed forged merge must be blocked: {res_b2_committed}")
        self.assertIn("protected.txt", res_b2_committed.get("unexpected_deletions") or [])

        # Counterexample C: side-branch deletion merged in (must be caught in BOTH trusted-ref mode AND legacy conv mode without trusted refs!)
        repo_c, _, base_c = setup_repo("r1-c-side-branch")
        git_in(repo_c, "checkout", "-q", "-b", "sneaky-side")
        (repo_c / "protected.txt").unlink()
        git_in(repo_c, "add", "-A")
        git_in(repo_c, "commit", "-q", "-m", "sneaky side deletes protected")
        git_in(repo_c, "checkout", "-q", "job/ar/work")
        git_in(repo_c, "merge", "--no-ff", "--no-edit", "sneaky-side")
        res_c_legacy = run_commit(repo_c, base_c, "20261206-200107-r1cl", trusted_refs=None)
        self.assertIn("worktree_commit_error", res_c_legacy, f"C legacy conv path must block side-branch deletion: {res_c_legacy}")
        self.assertIn("protected.txt", res_c_legacy.get("unexpected_deletions") or [])
        res_c_intent = run_commit(repo_c, base_c, "20261206-200108-r1ci", trusted_refs=["refs/heads/main"])
        self.assertIn("worktree_commit_error", res_c_intent, f"C intent path must block untrusted side-branch deletion: {res_c_intent}")
        self.assertIn("protected.txt", res_c_intent.get("unexpected_deletions") or [])

        # Positive control: legitimate git merge main keeping other_on_main.txt and carrying main's obsolete deletion
        repo_ok, _, base_ok = setup_repo("r1-positive-ok")
        git_in(repo_ok, "merge", "--no-edit", "main", check=False)
        (repo_ok / "shared.txt").write_text("from-main\nfrom-intent\n", "utf-8")
        git_in(repo_ok, "add", "-A")
        git_in(repo_ok, "commit", "-q", "-m", "clean merge main")
        head_ok = git_in(repo_ok, "rev-parse", "HEAD").stdout.strip()
        res_ok = run_commit(repo_ok, base_ok, "20261206-200109-r1ok", trusted_refs=["refs/heads/main"], resolved=True)
        self.assertEqual(res_ok.get("worktree_commit"), head_ok, f"normal main merge must pass: {res_ok}")
        self.assertNotIn("worktree_commit_error", res_ok)

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_review_2_diff_begin_uses_verification_base_for_cumulative_patch(self):
        def git_in(cwd, *argv):
            return subprocess.run(
                ["git", "-C", str(cwd), "-c", "user.name=t", "-c", "user.email=t@t", *argv],
                check=True, capture_output=True, text=True,
            ).stdout.strip()

        repo = self.tmp / "r2-ver-base-diff"
        repo.mkdir(parents=True)
        (repo / "shared.txt").write_text("v0\n", "utf-8")
        (repo / "sneaky.txt").write_text("original\n", "utf-8")
        git_in(repo, "init", "-q", "-b", "main")
        git_in(repo, "add", "-A")
        git_in(repo, "commit", "-q", "-m", "base0")
        base0 = git_in(repo, "rev-parse", "HEAD")

        # Attempt 1 modifies shared.txt AND out-of-scope sneaky.txt
        (repo / "shared.txt").write_text("ar1\n", "utf-8")
        (repo / "sneaky.txt").write_text("ar1-sneaky-change\n", "utf-8")
        git_in(repo, "add", "-A")
        git_in(repo, "commit", "-q", "-m", "ar1 with sneaky edit")

        # Attempt 2 starts from ar1 with verification_base=base0 and only edits shared.txt
        job_dir = self.tmp / "20261206-200201-ar2diff"
        job_dir.mkdir(parents=True, exist_ok=True)
        self.runner.diff_begin(job_dir, str(repo), True, None, verification_base=base0)
        (repo / "shared.txt").write_text("ar2-fixed\n", "utf-8")
        info = self.runner.diff_end(job_dir)
        self.assertEqual(info.get("diff_status"), "captured")
        patch_text = (job_dir / "diff.patch").read_text("utf-8", errors="replace")
        self.assertIn("sneaky.txt", patch_text, "cumulative diff.patch must expose attempt-1 out-of-scope edit")
        self.assertIn("ar1-sneaky-change", patch_text)
        self.assertIn("shared.txt", patch_text)


class GeminiFinishDeadline268Tests(unittest.TestCase):
    def setUp(self):
        import codex_runner
        self.r = codex_runner
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.logs = self.root / "brain" / ".system_generated" / "logs"
        self.logs.mkdir(parents=True)
        self.transcript = self.logs / "transcript_full.jsonl"
        self.transcript.write_text("")
        self.args = argparse.Namespace(cwd=str(self.root), sandbox="read-only", engine="gemini",
                                       agy_command="fake-agy", timeout=1.0, idle_timeout=1.0,
                                       reconnect_timeout=1.0, exit_grace=10.0, agy_home=None)
        with mock.patch.object(self.r, "agy_brain_dir", return_value=self.root / "brain"):
            self.monitor = self.r.AgyBrainMonitor(self.args)
            self.monitor.attach("test-conversation")
        self.append({"type": "PLANNER_RESPONSE", "status": "DONE", "step_index": 1,
                     "tool_calls": [{"name": "finish", "id": "finish1", "args": {"summary": "finished"}}]},
                    {"type": "GENERIC", "status": "DONE", "step_index": 2,
                     "tool_call_id": "finish1", "content": "Task is complete."})

    def append(self, *steps):
        with self.transcript.open("a") as output:
            for step in steps:
                output.write(json.dumps(step) + "\n")

    def test_finish_grace_is_not_extended_by_background_transcript_growth(self):
        self.assertIsNotNone(self.monitor.finished_report(100.0))
        for now in (100.5, 101.0, 101.5):
            self.append({"type": "GENERIC", "status": "RUNNING", "step_index": 50,
                         "content": "Tool is running as a background task"})
            self.monitor.finished_report(now)
        self.assertTrue(self.monitor.ready_for_forced_finish(101.5, 1.0))

    def test_total_timeout_still_applies_after_finish_with_growing_transcript(self):
        import agy_runner
        import queue
        clock = [100.0]
        queued = queue.Queue()
        testcase = self

        class TimedQueue:
            def put(self, item):
                queued.put(item)

            def get(self, timeout):
                clock[0] += 0.5
                if clock[0] > 104.0:
                    testcase.fail("finish disabled the 1s total timeout for over 4s")
                return queued.get_nowait()

        real_poll = self.monitor.poll_activity

        def poll(now):
            self.append({"type": "GENERIC", "status": "RUNNING", "step_index": 50,
                         "content": "Tool is running as a background task"})
            return real_poll(now)

        proc = mock.Mock(pid=987654321, stdin=io.BytesIO(), stdout=io.BytesIO())
        run = self.root / "run"
        run.mkdir()
        with mock.patch.object(self.r, "IS_WIN", False), \
                mock.patch.object(self.r, "acquire_file_lock", return_value=mock.MagicMock()), \
                mock.patch.object(self.r, "time", SimpleNamespace(monotonic=lambda: clock[0], time=lambda: clock[0])), \
                mock.patch.object(self.r, "stagger_agy_launch"), \
                mock.patch.object(self.r, "AgyBrainMonitor", return_value=self.monitor), \
                mock.patch.object(self.monitor, "poll_activity", side_effect=poll), \
                mock.patch.object(agy_runner, "build_command", return_value=(["never-executed"], {})), \
                mock.patch.object(self.r.subprocess, "Popen", return_value=proc), \
                mock.patch.object(self.r.threading, "Thread"), \
                mock.patch.object(self.r.queue, "Queue", return_value=TimedQueue()), \
                mock.patch.object(self.r, "record_pid"), \
                mock.patch.object(self.r, "stop_attempt"), \
                mock.patch.object(self.r, "clear_attempt_record"):
            result = self.r.run_process(self.args, "test", run, "test-conversation")
        self.assertEqual(result["end_reason"], "timeout")
        self.assertFalse(result["completed"])


class StuckCleanupTests(unittest.TestCase):
    def setUp(self):
        import codex_runner
        import agy_runner
        self.runner = codex_runner
        self.agy = agy_runner
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.home = Path(self.temp.name).resolve()
        self.job = self.home / "jobs" / "20261210-120000-abc123"
        self.job.mkdir(parents=True)
        self.patch = mock.patch.object(codex_runner, "HOME", self.home)
        self.patch.start()
        self.addCleanup(self.patch.stop)
        (self.job / "args.json").write_text(json.dumps({"engine": "gemini", "agy_command": "agy.exe",
            "sandbox": "workspace-write", "context": {"owner": "test", "task": "test", "acceptance": ["done"], "write": True}}))
        self.original = {"status": "failed", "execution_status": "failed", "error_kind": "process_cleanup_failed",
                         "error": "original cleanup timeout", "retryable": False}
        (self.job / "result.json").write_text(json.dumps(self.original))
        (self.job / self.agy.JOB_RECORD).write_text("a" * 32)
        (self.job / self.agy.GO_RECORD).write_text("a" * 32)

    def test_status_rechecks_job_object_preserves_failure_and_is_idempotent(self):
        completed = subprocess.CompletedProcess([], 0, b"AGY_JOB_STOPPED\n", b"")
        with mock.patch.object(self.agy.subprocess, "run", return_value=completed) as ps, \
                mock.patch.object(self.runner, "same_boot", return_value=True), \
                mock.patch.object(self.runner, "stop_windows_task", return_value=False) as stop, \
                mock.patch.object(self.runner, "acquire_file_lock", side_effect=lambda file: file.open("a+b")), \
                mock.patch.object(self.runner, "IS_WIN", True):
            value = self.runner.job_status(self.job.name)
            again = self.runner.job_status(self.job.name)
        self.assertEqual((value["execution_status"], value["error_kind"], value["error"]),
                         ("failed", "process_cleanup_failed", self.original["error"]))
        self.assertGreater(value["cleanup_confirmed_at"], 0)
        self.assertFalse(value["cleanup_pending"])
        self.assertEqual(value["cleanup_method"], "agy_job_object_and_process_tree")
        self.assertEqual(again["cleanup_confirmed_at"], value["cleanup_confirmed_at"])
        ps.assert_called_once()
        stop.assert_called_once_with(self.job)
        self.assertEqual(json.loads((self.job / "result.json").read_text()), self.original)

    def test_failed_confirmation_has_diagnostic_and_persistent_throttle(self):
        with mock.patch.object(self.agy.subprocess, "run", side_effect=PermissionError("access denied")) as ps:
            value = self.runner.job_status(self.job.name)
            again = self.runner.job_status(self.job.name)
        self.assertNotIn("cleanup_confirmed_at", value)
        self.assertTrue(value["cleanup_pending"])
        self.assertIn("PermissionError", value["cleanup_diagnostic"])
        self.assertIn("access denied", value["cleanup_diagnostic"])
        self.assertEqual(again["cleanup_checked_at"], value["cleanup_checked_at"])
        ps.assert_called_once()
        with mock.patch.object(self.agy.subprocess, "run", return_value=subprocess.CompletedProcess([], 1, b"", b"job access denied")) as ps, \
                mock.patch.object(self.runner.time, "time", return_value=value["cleanup_checked_at"] + 1801):
            retried = self.runner.job_status(self.job.name)
        ps.assert_called_once()
        self.assertIn("job access denied", retried["cleanup_diagnostic"])
        self.assertNotIn("cleanup_confirmed_at", retried)

    def test_missing_job_record_does_not_use_absent_pid_as_confirmation(self):
        (self.job / self.agy.JOB_RECORD).unlink()
        with mock.patch.object(self.agy.subprocess, "run") as ps:
            value = self.runner.job_status(self.job.name)
        self.assertNotIn("cleanup_confirmed_at", value)
        self.assertIn("Job", value["cleanup_diagnostic"])
        ps.assert_not_called()

    def test_normal_confirmation_records_swallowed_exception_in_stderr(self):
        with mock.patch.object(self.agy, "cancel", side_effect=RuntimeError("broken supervisor")), \
                mock.patch.object(sys, "stderr", io.StringIO()) as stderr:
            self.assertFalse(self.runner.confirm_agy_stopped(self.job))
        self.assertIn("RuntimeError: broken supervisor", stderr.getvalue())

    def test_busy_process_lock_defers_without_powershell_or_deadlock(self):
        with mock.patch.object(self.runner, "acquire_file_lock", return_value=None), \
                mock.patch.object(self.agy.subprocess, "run") as ps:
            value = self.runner.job_status(self.job.name)
        self.assertTrue(value["cleanup_pending"])
        self.assertIn("process.lock", value["cleanup_diagnostic"])
        ps.assert_not_called()

    def test_recheck_io_error_preserves_original_failure(self):
        with mock.patch.object(self.runner, "acquire_file_lock", side_effect=PermissionError("process.lock denied")):
            value = self.runner.job_status(self.job.name)
        self.assertEqual(value["error_kind"], "process_cleanup_failed")
        self.assertEqual(value["error"], self.original["error"])
        self.assertTrue(value["cleanup_pending"])
        self.assertIn("PermissionError: process.lock denied", value["cleanup_diagnostic"])

    def test_list_exposes_cleanup_state_and_does_not_cache_failed_recheck_forever(self):
        args = argparse.Namespace(cwd=None, owner=None, also_owners=None, status=None, job_id=None, thread_id=None,
            parent_job=None, needs_attention=False, scope_conflicts=False, started_between=None,
            verification_of=None, task_key=None, offset=0, limit=20)
        with mock.patch.object(self.agy.subprocess, "run", side_effect=PermissionError("denied")) as ps:
            first = self.runner.list_jobs(args)["jobs"][0]
            self.runner.list_jobs(args)
            self.runner.list_jobs(args)
        self.assertTrue(first["cleanup_pending"])
        self.assertIn("PermissionError", first["cleanup_diagnostic"])
        ps.assert_called_once()
        with mock.patch.object(self.agy.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, b"AGY_JOB_STOPPED", b"")), \
                mock.patch.object(self.runner, "same_boot", return_value=False), \
                mock.patch.object(self.runner.time, "time", return_value=first["cleanup_checked_at"] + 1801):
            recovered = self.runner.list_jobs(args)["jobs"][0]
        self.assertFalse(recovered["cleanup_pending"])
        self.assertGreater(recovered["cleanup_confirmed_at"], first["cleanup_checked_at"])
        self.assertEqual(recovered["execution_status"], "failed")

    def test_worker_stop_failure_does_not_release_cleanup_pending(self):
        with mock.patch.object(self.agy.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, b"AGY_JOB_STOPPED", b"")), \
                mock.patch.object(self.runner, "same_boot", return_value=True), \
                mock.patch.object(self.runner, "stop_windows_task", side_effect=PermissionError("worker still owns write lock")), \
                mock.patch.object(self.runner, "acquire_file_lock", side_effect=lambda file: file.open("a+b")), \
                mock.patch.object(self.runner, "IS_WIN", True):
            value = self.runner.job_status(self.job.name)
        self.assertTrue(value["cleanup_pending"])
        self.assertNotIn("cleanup_confirmed_at", value)
        self.assertIn("worker still owns write lock", value["cleanup_diagnostic"])

    @unittest.skipUnless(os.name == "nt", "requires Windows Antigravity Job Object")
    def test_real_job_object_confirmation_releases_child_file_lock(self):
        task_file = self.job / "args.json"
        task = json.loads(task_file.read_text())
        task["windows_job_containment"] = True
        task_file.write_text(json.dumps(task))
        lock_file = self.home / "writer.lock"
        ready = self.home / "ready"
        script = ("import msvcrt,os,time; from pathlib import Path; "
                  f"f=open({str(lock_file)!r}, 'a+b'); f.write(b'0'); f.flush(); f.seek(0); "
                  "msvcrt.locking(f.fileno(), msvcrt.LK_NBLCK, 1); "
                  f"Path({str(ready)!r}).write_text(str(os.getpid())); time.sleep(60)")
        process, finished = self.agy._windows_launch(self.job, "a" * 32, str(self.home),
                                                    sys.executable, ["-c", script], b"")
        try:
            deadline = time.monotonic() + 10
            while not ready.exists() and time.monotonic() < deadline:
                time.sleep(.05)
            self.assertTrue(ready.exists(), "contained child must acquire its lock")
            self.assertIsNone(self.runner.acquire_file_lock(lock_file))
            value = self.runner.job_status(self.job.name)
            self.assertFalse(value["cleanup_pending"], value)
            self.assertEqual(value["cleanup_method"], "agy_job_object_and_process_tree")
            lock = self.runner.acquire_file_lock(lock_file)
            self.assertIsNotNone(lock, "confirmed empty Job Object must release child-owned locks")
            lock.close()
        finally:
            finished.set()
            try:
                process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait(timeout=5)
            for stream in (process.stdout, process.stderr):
                stream.close()


if __name__ == "__main__":
    unittest.main(verbosity=2)
