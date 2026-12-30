#!/usr/bin/env python3
"""Safe non-blocking auto-backup sync for TGArtex main branch.

Triggered by `.githooks/reference-transaction` whenever `refs/heads/main` advances
(including Paseo auto-worktree `git update-ref`, `git merge`, `git-wt merge`, or `git commit`).

Safety guarantees:
  1. Never uses `--force`, `--force-with-lease`, or `--no-verify`.
     Every push runs `.githooks/pre-push` (`secret_guard.py --mode push`, fail-closed).
  2. Never mutates local working tree or `refs/heads/main`.
  3. Runs detached from the main repo root (zero open file handles in temporary worktrees).
  4. Single-flight lock with stale-PID recovery + trailing re-check so rapid merges coalesce cleanly.
  5. Opt-out via `TGARTEX_DISABLE_AUTO_BACKUP=1`.
"""
from __future__ import annotations

import argparse
import datetime as _dt
import json
import os
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import Dict, List, Optional, Tuple

ZERO_OID = "0" * 40
LOCK_STALE_SECONDS = 300
PUSH_TIMEOUT_SECONDS = 120
MAX_TRAILING_PASSES = 3

GIT_ENV_STRIP_KEYS = {
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_COMMON_DIR",
    "GIT_PREFIX",
    "GIT_SUPER_PREFIX",
}


def _clean_env(extra: Optional[Dict[str, str]] = None) -> Dict[str, str]:
    env = {k: v for k, v in os.environ.items() if k not in GIT_ENV_STRIP_KEYS}
    if extra:
        env.update(extra)
    return env


def _resolve_main_repo_and_common_dir(cwd: Optional[str] = None) -> Tuple[Path, Path]:
    p = subprocess.run(
        ["git", "rev-parse", "--git-common-dir"],
        cwd=cwd,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    if p.returncode != 0:
        raise RuntimeError(f"git rev-parse --git-common-dir failed: {p.stderr.strip()}")
    raw = p.stdout.strip()
    common_dir = Path(raw)
    if not common_dir.is_absolute():
        base = Path(cwd) if cwd else Path.cwd()
        common_dir = (base / common_dir).resolve()
    else:
        common_dir = common_dir.resolve()
    main_repo = common_dir.parent
    return main_repo, common_dir


def _log_path(main_repo: Path) -> Path:
    override = os.environ.get("TGARTEX_AUTO_BACKUP_LOG", "").strip()
    if override:
        return Path(override)
    return main_repo.parent / "dsh-codex-conductor-backup-sync.log"


def _append_log(log_file: Path, level: str, msg: str) -> None:
    ts = _dt.datetime.now(_dt.timezone(_dt.timedelta(hours=8))).strftime("%Y-%m-%d %H:%M:%S+08:00")
    line = f"[{ts}] [{level}] {msg}\n"
    try:
        log_file.parent.mkdir(parents=True, exist_ok=True)
        with open(log_file, "a", encoding="utf-8") as fh:
            fh.write(line)
    except OSError:
        pass


def _pid_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    if os.name == "nt":
        try:
            import ctypes

            PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
            STILL_ACTIVE = 259
            handle = ctypes.windll.kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
            if not handle:
                return False
            try:
                exit_code = ctypes.c_ulong()
                if ctypes.windll.kernel32.GetExitCodeProcess(handle, ctypes.byref(exit_code)):
                    return exit_code.value == STILL_ACTIVE
                return False
            finally:
                ctypes.windll.kernel32.CloseHandle(handle)
        except Exception:
            return False
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


def _acquire_lock(lock_file: Path) -> Optional[str]:
    token = f"{os.getpid()}-{time.time_ns()}"
    payload = json.dumps({"pid": os.getpid(), "token": token, "createdAt": time.time()}).encode("utf-8")
    for _ in range(2):
        try:
            fd = os.open(str(lock_file), os.O_CREAT | os.O_EXCL | os.O_WRONLY)
            try:
                os.write(fd, payload)
            finally:
                os.close(fd)
            return token
        except FileExistsError:
            try:
                raw = lock_file.read_text(encoding="utf-8", errors="replace")
                meta = json.loads(raw) if raw.strip() else {}
                pid = int(meta.get("pid", 0))
                created = float(meta.get("createdAt", 0))
                age = time.time() - created if created > 0 else LOCK_STALE_SECONDS + 1
                if age > LOCK_STALE_SECONDS or (pid > 0 and not _pid_alive(pid)):
                    lock_file.unlink(missing_ok=True)
                    continue
            except OSError:
                continue
            except Exception:
                # Corrupt lock file older than 30s
                try:
                    if time.time() - lock_file.stat().st_mtime > 30:
                        lock_file.unlink(missing_ok=True)
                        continue
                except OSError:
                    pass
            return None
    return None


def _release_lock(lock_file: Path, token: str) -> None:
    try:
        raw = lock_file.read_text(encoding="utf-8", errors="replace")
        meta = json.loads(raw) if raw.strip() else {}
        if meta.get("token") == token:
            lock_file.unlink(missing_ok=True)
    except OSError:
        pass
    except Exception:
        pass


def _git_rev_parse(main_repo: Path, ref: str, env: Dict[str, str]) -> Optional[str]:
    p = subprocess.run(
        ["git", "-C", str(main_repo), "rev-parse", "--verify", ref],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        env=env,
    )
    if p.returncode != 0:
        return None
    return p.stdout.strip()


def _list_remotes(main_repo: Path, env: Dict[str, str]) -> List[str]:
    p = subprocess.run(
        ["git", "-C", str(main_repo), "remote"],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        env=env,
    )
    if p.returncode != 0:
        return []
    return [line.strip() for line in p.stdout.splitlines() if line.strip()]


def _push_remote(main_repo: Path, remote: str, head_oid: str, env: Dict[str, str], log_file: Path) -> bool:
    remote_ref = f"refs/remotes/{remote}/main"
    remote_oid = _git_rev_parse(main_repo, remote_ref, env)
    if remote_oid == head_oid:
        return True
    try:
        p = subprocess.run(
            ["git", "-C", str(main_repo), "push", remote, "refs/heads/main:refs/heads/main"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            env=env,
            timeout=PUSH_TIMEOUT_SECONDS,
        )
    except subprocess.TimeoutExpired:
        _append_log(log_file, "ERROR", f"push {remote} main@{head_oid[:8]} timed out after {PUSH_TIMEOUT_SECONDS}s")
        return False
    if p.returncode == 0:
        _append_log(log_file, "OK", f"pushed main@{head_oid[:8]} -> {remote}/main")
        return True
    err_tail = (p.stderr or p.stdout or "").strip().splitlines()
    summary = " | ".join(err_tail[-4:]) if err_tail else f"exit={p.returncode}"
    _append_log(log_file, "WARN", f"push {remote} main@{head_oid[:8]} blocked/failed: {summary}")
    return False


def run_sync(main_repo: Path, common_dir: Path) -> int:
    if os.environ.get("TGARTEX_DISABLE_AUTO_BACKUP", "").strip() == "1":
        return 0

    log_file = _log_path(main_repo)
    lock_file = common_dir / "auto-backup-sync.lock"
    token = _acquire_lock(lock_file)
    if token is None:
        # Another sync worker is active; touch a pending marker so it runs a trailing pass.
        try:
            (common_dir / "auto-backup-sync.pending").write_text(str(time.time()), encoding="utf-8")
        except OSError:
            pass
        return 0

    env = _clean_env({"TGARTEX_IN_AUTO_BACKUP": "1"})
    all_ok = True
    try:
        target_remotes_raw = os.environ.get("TGARTEX_AUTO_BACKUP_REMOTES", "origin,github-backup")
        wanted = [r.strip() for r in target_remotes_raw.split(",") if r.strip()]

        for _ in range(MAX_TRAILING_PASSES):
            pending_marker = common_dir / "auto-backup-sync.pending"
            pending_marker.unlink(missing_ok=True)

            head_oid = _git_rev_parse(main_repo, "refs/heads/main", env)
            if not head_oid:
                break

            existing_remotes = set(_list_remotes(main_repo, env))
            pass_ok = True
            for remote in wanted:
                if remote not in existing_remotes:
                    continue
                if not _push_remote(main_repo, remote, head_oid, env, log_file):
                    pass_ok = False
            all_ok = pass_ok

            new_head = _git_rev_parse(main_repo, "refs/heads/main", env)
            if new_head == head_oid and not pending_marker.exists():
                break
    finally:
        _release_lock(lock_file, token)
    return 0 if all_ok else 1


def spawn_detached(main_repo: Path, common_dir: Path) -> int:
    if os.environ.get("TGARTEX_DISABLE_AUTO_BACKUP", "").strip() == "1":
        return 0
    if os.environ.get("TGARTEX_IN_AUTO_BACKUP", "").strip() == "1":
        return 0

    script_path = Path(__file__).resolve()
    cmd = [sys.executable, str(script_path), "--run", "--repo", str(main_repo), "--common-dir", str(common_dir)]
    env = _clean_env({"TGARTEX_IN_AUTO_BACKUP": "1"})

    kwargs: Dict[str, object] = {
        "cwd": tempfile.gettempdir(),
        "env": env,
        "stdin": subprocess.DEVNULL,
        "stdout": subprocess.DEVNULL,
        "stderr": subprocess.DEVNULL,
        "close_fds": True,
    }
    if os.name == "nt":
        DETACHED_PROCESS = 0x00000008
        CREATE_NEW_PROCESS_GROUP = 0x00000200
        CREATE_NO_WINDOW = 0x08000000
        kwargs["creationflags"] = DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW
    else:
        kwargs["start_new_session"] = True

    subprocess.Popen(cmd, **kwargs)
    return 0


def should_trigger_from_stdin(stdin_text: str) -> bool:
    for line in stdin_text.splitlines():
        parts = line.strip().split()
        if len(parts) < 3:
            continue
        old_oid, new_oid, refname = parts[0], parts[1], parts[2]
        if refname == "refs/heads/main" and old_oid != new_oid and new_oid != ZERO_OID:
            return True
    return False


def main() -> int:
    ap = argparse.ArgumentParser(description="Safe auto-backup sync for TGArtex main branch")
    ap.add_argument("--hook-stdin", action="store_true", help="Read Git reference-transaction stdin and spawn if main moved")
    ap.add_argument("--spawn", action="store_true", help="Spawn detached sync worker immediately")
    ap.add_argument("--run", action="store_true", help="Run sync synchronously")
    ap.add_argument("--repo", default="", help="Main repo root directory")
    ap.add_argument("--common-dir", default="", help="Git common dir")
    args = ap.parse_args()

    if os.environ.get("TGARTEX_DISABLE_AUTO_BACKUP", "").strip() == "1":
        return 0

    if args.hook_stdin:
        if os.environ.get("TGARTEX_IN_AUTO_BACKUP", "").strip() == "1":
            return 0
        stdin_text = sys.stdin.read()
        if not should_trigger_from_stdin(stdin_text):
            return 0
        try:
            main_repo, common_dir = _resolve_main_repo_and_common_dir()
            return spawn_detached(main_repo, common_dir)
        except Exception as exc:
            sys.stderr.write(f"[tgartex-auto-backup] WARN: spawn skipped: {exc}\n")
            return 0

    if args.repo and args.common_dir:
        main_repo = Path(args.repo).resolve()
        common_dir = Path(args.common_dir).resolve()
    else:
        main_repo, common_dir = _resolve_main_repo_and_common_dir()

    if args.spawn:
        return spawn_detached(main_repo, common_dir)
    return run_sync(main_repo, common_dir)


if __name__ == "__main__":
    raise SystemExit(main())
