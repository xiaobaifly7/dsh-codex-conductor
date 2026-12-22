"""Launch a single Antigravity turn and adapt its stream to runner events."""

import base64
from contextlib import suppress
import json
import math
import ntpath
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import threading
import http.client
import time
import urllib.parse
import uuid


WINDOWS_DRIVE = re.compile(r"^[A-Za-z]:[\\/]")
WSL_DRIVE = re.compile(r"^/mnt/([a-zA-Z])(?:/(.*))?$")
POWERSHELL = r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe"
JOB_RECORD = "agy.windows-job"
CANCEL_RECORD = "agy.windows-cancel"
# "" until the launch is about to send GO, then the job id. Without GO the supervisor never starts agy and exits by
# itself, so cancel() needs no Windows call: a WSL interop failure at launch (UtilAcceptVsock) otherwise left the
# runner retrying that call for two hours in cleanup_wait (2026-12-02, jobs 27d0ea and f2db1b).
GO_RECORD = "agy.windows-go"
FINISH_STOP_RECORD = "agy.finish-stop"
EXPLICIT_TOOL_DENIAL = re.compile(
    r"\b(?:soft[-_ ]den(?:y|ied|ial)|(?:tool call|command) (?:was )?denied|permissions\.allow"
    r"|not pre-?approved|without pre-?approval"
    r"|approval (?:is )?required\b[^\n]*(?:headless|non.interactive))\b", re.IGNORECASE
)
DENIAL = re.compile(
    r"\b(?:permission[-_ ]denied|(?:denied|blocked) (?:by|due to) permissions?"
    r"|(?:permission|approval) (?:is )?required|requires (?:\w+ )?(?:approval|permission)"
    r"|not approved|without approval|permission (?:request )?was denied"
    r"|(?:approval|permission) [^\n]*(?:headless|non.interactive))\b", re.IGNORECASE
)
INVALID_FLAG = re.compile(r"flag provided but not defined|unknown (?:flag|option)|invalid value .+ for flag", re.IGNORECASE)
HTTP_FORBIDDEN = re.compile(r"\b403\b")
# agy prints this for every read-only job. As the only stderr line it became the error of two failed jobs on 2026-11-22,
# hiding that agy had exited without a result, so it never becomes the diagnostics tail.
PLAN_MODE_NOTICE = "--mode plan has no effect while slash command expansion is disabled"
HTTP_STATUS = re.compile(r"(?:^|HTTP\s+|status code\s+)([1-5][0-9]{2})(?=[:\s]|$)", re.I)
MAX_RETRYABLE_DELAY_SECONDS = 300
QUOTA_STATUS_CODES = (429, 499, 503)
GOOGLE_RPC = "type.googleapis.com/google.rpc."
CLOUD_CODE_DOMAINS = {
    "cloudcode-pa.googleapis.com",
    "staging-cloudcode-pa.googleapis.com",
    "autopush-cloudcode-pa.googleapis.com",
}
CAPACITY_EXHAUSTION = re.compile(r"exhausted your capacity|capacity exceeded|MODEL_CAPACITY_EXHAUSTED", re.I)
TERMINAL_QUOTA_REASONS = ("MODEL_CAPACITY_EXHAUSTED", "MODEL_CAPACITY_EXCEEDED", "INSUFFICIENT_G1_CREDITS_BALANCE")


def _reject_unc(path):
    if path.startswith(("//", "\\\\")):
        raise ValueError(f"agy does not support UNC or Windows device paths: {path}")


def _windows_path(path):
    path = os.fspath(path)
    _reject_unc(path)
    if WINDOWS_DRIVE.match(path):
        return ntpath.normpath(path)
    match = WSL_DRIVE.fullmatch(os.path.realpath(path)) if os.path.isabs(path) else None
    if match:
        return ntpath.normpath(f"{match[1].upper()}:\\{match[2] or ''}")
    raise ValueError(f"agy requires a local Windows drive path: {path}")


def evidence_path(path, windows):
    if windows and os.name != "nt":
        try:
            return subprocess.check_output(["wslpath", "-w", os.fspath(path)], text=True, timeout=10).strip() or None
        except (OSError, subprocess.SubprocessError):
            return None
    return os.fspath(path)


def _path_from_cwd(path, cwd, windows):
    path = os.fspath(path)
    _reject_unc(path)
    if windows:
        if not (WINDOWS_DRIVE.match(path) or path.startswith("/")):
            if ntpath.splitdrive(path)[0] or ntpath.isabs(path):
                raise ValueError(f"agy requires an unambiguous path: {path}")
            path = ntpath.join(cwd, path)
        return _windows_path(path)
    return os.path.realpath(os.path.join(cwd, path))


HOST_COMMANDS = ["command(*)", "unsandboxed(*)"]
# Headless agy defaults MCP tools to Ask and auto-denies them without an allow rule.
# Allow only the 11 read/search tools across the 5 Magpie-managed search MCP servers on
# host execution jobs; never use mcp(*) or mcp(<server>/*), which would also open
# dsh-tools bridges, the magpie hub, or billing/mutating tools on firecrawl and parallel.
HOST_SEARCH_MCP_ALLOW = [
    "mcp(magpie-web-search/web_search)",
    "mcp(magpie-web-search/web_fetch)",
    "mcp(exa/web_search_exa)",
    "mcp(exa/web_fetch_exa)",
    "mcp(parallel/web_search)",
    "mcp(parallel/web_fetch)",
    "mcp(deepseek-web/search)",
    "mcp(deepseek-web/fetch)",
    "mcp(firecrawl/firecrawl_search)",
    "mcp(firecrawl/firecrawl_scrape)",
    "mcp(firecrawl/firecrawl_map)",
]


def build_command(args, run_dir, conversation_id, scratch=None):
    """Return argv and env for a process that accepts the runner's raw UTF-8 prompt.

    Serialize build/spawn and cancel with the runner's process lock.
    """
    command = os.fspath(args.agy_command) if args.agy_command else ""
    if not command:
        raise ValueError("agy_command is required")
    _reject_unc(command)
    windows = os.name == "nt" or command.lower().endswith(".exe")
    cwd = _windows_path(args.cwd) if windows else os.path.realpath(args.cwd)
    _reject_unc(os.fspath(args.cwd))
    if windows:
        command = _windows_path(command)
    elif "/" in command:
        command = str(Path(args.cwd, command).resolve())

    settings = {"modelProvider": "", "useG1Credits": False, "toolPermission": "request-review"}
    readonly = args.sandbox == "read-only" or (getattr(args, "context", None) or {}).get("write") is False
    flags = ["--input-format", "stream-json", "--output-format", "stream-json",
             "--disable-slash-commands"]
    if args.sandbox != "danger-full-access":
        if args.sandbox not in ("read-only", "workspace-write"):
            raise ValueError(f"Unsupported agy sandbox: {args.sandbox}")
        scopes = [_path_from_cwd(path, cwd, windows) for path in args.scope or []]
        roots = [_path_from_cwd(path, cwd, windows) for path in args.writable_roots or []]
        normalize = ntpath.normcase if windows else os.path.normcase
        if roots or any(normalize(scope) != normalize(cwd) for scope in scopes):
            raise ValueError("agy cannot enforce extra writable roots or a restricted path scope")
        if args.sandbox == "workspace-write":
            raise ValueError("agy cannot enforce workspace-write against inherited permission grants")
        if scratch is not None:
            raise ValueError("agy read-only cannot provide writable verification scratch")
        flags.append("--sandbox")
    # Host access means the task runs unsandboxed with the machine's full permissions, as it does for Codex. Headless
    # agy cannot prompt, so without an allow rule every shell command is denied and the task fails.
    # The file tools need their own rules: a read_file outside the workspace otherwise asks, headless agy auto-denies it
    # and the whole job fails (3 of the first 10 host jobs on 2026-11-22). They grant nothing command(*) does not.
    host = args.sandbox == "danger-full-access"
    home = None
    if getattr(args, "agy_home", None):
        home = _windows_path(args.agy_home) if windows else os.path.realpath(args.agy_home)
    if readonly:
        # Keep it despite agy's "no effect" warning: without it a headless read-only job wrote a project file and one
        # outside the project; with it both were auto-denied (agy 1.5.14, 2026-11-22).
        flags += ["--mode", "plan"]
        # Plan mode keeps its plan and scratch scripts in agy's own data directory under the account home. A deny rule
        # beats any allow rule, so the blanket write_file(*) deny failed a host verification that wrote
        # brain/<conversation>/scratch/verify.py there (2026-11-22). With the home known, allow only that directory and
        # drop the blanket deny: every other write, the project's included, still asks, which headless agy auto-denies
        # ("auto-denied", measured on agy 1.5.14) and the runner reports as permission_denied, as before.
        own = f"write_file({home.replace(chr(92), '/')}/.gemini/antigravity-cli)" if host and home else None
        settings.update(allowNonWorkspaceAccess=host, enableTerminalSandbox=not host, permissions={
            "allow": [*HOST_COMMANDS, "read_file(*)", *([own] if own else [])] if host else [], "ask": [],
            "deny": [*([] if own else ["write_file(*)"]), *([] if host else ["command(*)", "unsandboxed(*)"]),
                     "mcp(*)", "read_url(*)", "execute_url(*)"],
        })
    else:
        flags += ["--mode", "accept-edits"]
        if host:
            settings.update(allowNonWorkspaceAccess=True,
                            permissions={"allow": [*HOST_COMMANDS, "read_file(*)", "write_file(*)",
                                                   *HOST_SEARCH_MCP_ALLOW]})

    flags += ["--settings", json.dumps(settings, separators=(",", ":"))]
    if args.schema:
        flags += ["--json-schema", _path_from_cwd(args.schema, cwd, windows)]
    if args.model:
        flags += ["--model", args.model]
    if args.effort:
        if args.effort not in ("low", "medium", "high", "xhigh", "max"):
            raise ValueError(f"Unsupported agy effort: {args.effort}")
        flags += ["--effort", args.effort]
    if conversation_id is not None:
        if not isinstance(conversation_id, str) or not conversation_id or "\0" in conversation_id:
            raise ValueError("agy conversation_id must be a nonempty string")
        flags += ["--conversation", conversation_id]

    env = os.environ.copy()
    exported = []
    leased = getattr(args, "agy_env", None)
    if args.agy_proxy and leased is None:
        for key in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"):
            env[key] = env[key.lower()] = args.agy_proxy
            exported.append(key)
    if home:
        # agy reads its conversations from HOME/USERPROFILE, the primary's included (the DSH host's home directory).
        env["HOME"] = env["USERPROFILE"] = home
        exported.extend(("HOME", "USERPROFILE"))
    if leased is not None:
        # dsh-agy-link's variables for the leased account go on top and replace the runner's proxy settings. The values
        # are already Windows paths and strings, so WSLENV carries them without translation flags.
        env.update(leased)
        exported.extend(key for key in leased if key not in exported)
    if host and readonly:
        # Python bytecode and pytest caches written into the project failed 3 of 87 Gemini verifications as
        # verification_tree_changed (none of 307 Codex ones, which set the same two variables). Plain values, so
        # WSLENV also carries them into the commands Gemini runs through wsl.exe.
        env.update(PYTHONDONTWRITEBYTECODE="1", PYTEST_ADDOPTS="-p no:cacheprovider")
        exported.extend(("PYTHONDONTWRITEBYTECODE", "PYTEST_ADDOPTS"))
    if scratch is not None:
        tmp = Path(scratch) / "tmp"
        temp = _windows_path(tmp) if windows else str(tmp.resolve())
        tmp.mkdir(parents=True, exist_ok=True)
        env.update(TMP=temp, TEMP=temp, TMPDIR=temp)
        exported.extend(("TMP", "TEMP", "TMPDIR"))
    run_dir = Path(run_dir).absolute()
    if windows:
        env["PSModuleAnalysisCachePath"] = str(run_dir / "ModuleAnalysisCache")
        exported.append("PSModuleAnalysisCachePath/p")
    if exported and windows and os.name != "nt":
        replaced = {name.split("/")[0].upper() for name in exported}
        existing = [entry for entry in env.get("WSLENV", "").split(":")
                    if entry and entry.split("/")[0].upper() not in replaced]
        env["WSLENV"] = ":".join([*existing, *exported])

    if windows:
        job_id = uuid.uuid4().hex
        secrets = getattr(args, "_secret_env", None)
        if secrets:
            env["DSH_AGY_SECRET_NAMES"] = ",".join(secrets)
        else:
            env.pop("DSH_AGY_SECRET_NAMES", None)
        _record(run_dir / JOB_RECORD, job_id)
        _record(run_dir / GO_RECORD, "")
    else:
        job_id = ""
    cmd = [sys.executable, str(Path(__file__).resolve()), str(run_dir), job_id, cwd, command, *flags]
    return cmd, env


def _record(path, value):
    temp = path.with_name(f".{path.name}.{os.getpid()}")
    temp.write_text(value, encoding="ascii")
    temp.replace(path)


def _read_record(path):
    try:
        return path.read_text(encoding="ascii")
    except FileNotFoundError:
        return None


# On Windows agy signs in through one machine-wide credential, so HOME alone never switches the account: the login is
# whoever dsh-agy-link last put into that slot. So every pooled agy run leases the slot from dsh-agy-link, which swaps
# the account in, keeps it there until release and settles the outcome (cooldowns, the next account).
LINK_ENDPOINT = ".link-endpoint.json"
LEASE_NOTE = "dsh-agy-link lease:"  # prefix of the runner's own lines in stderr.log, never an agy error
LEASE_TTL_MS = 60_000
LEASE_WAIT_MS = 600_000
LINK_TIMEOUT = 5
# dsh-agy-link listens on loopback and accepts at once. Without a connect limit a dropped SYN (the DSH host restarting)
# waited for the OS limit, ~130s on Linux, and was reported as the 605s answer timeout (11-30 899e42, 30e5b8).
LINK_CONNECT_TIMEOUT = 10


class LeaseUnavailable(Exception):
    """No lease API: no discovery file, nothing listening, or a dsh-agy-link without the lease routes."""


class LeaseError(Exception):
    """Lease acquisition failed. kind distinguishes timeout, bad_arguments and provider quota errors.
    unreached: dsh-agy-link never accepted the connection in time, as opposed to a refusal, a slot_timeout or no answer.
    provider_not_started is proven by an acquire refusal or a connection never made; read timeouts are uncertain.
    lease_reason preserves upstream error/reason/reasons/details; recovery_at preserves recoveryAt or derives epoch ms.
    """

    def __init__(self, message, kind="provider_permanent", unreached=False, *, provider_not_started=False,
                 retry_after_ms=None, lease_code=None, lease_reason=None, recovery_at=None):
        super().__init__(message)
        self.kind = kind
        self.unreached = unreached
        self.provider_not_started = provider_not_started
        self.retry_after_ms = retry_after_ms
        self.lease_code = lease_code
        self.lease_reason = lease_reason
        self.recovery_at = recovery_at


def _link_post(pool_dir, route, body, timeout):
    started = time.monotonic()
    # Re-read on every call: the port changes whenever DSH restarts, and the token with it.
    try:
        endpoint = json.loads((Path(pool_dir) / LINK_ENDPOINT).read_text("utf-8"))
        url = endpoint["url"].rstrip("/")
    except (OSError, ValueError, KeyError, TypeError, AttributeError) as error:
        raise LeaseUnavailable(f"no dsh-agy-link endpoint in {Path(pool_dir) / LINK_ENDPOINT} ({error})") from None
    headers = {"Content-Type": "application/json"}
    token = endpoint.get("token")
    if isinstance(token, str) and token:  # an older dsh-agy-link writes no token and checks none
        headers["Authorization"] = f"Bearer {token}"
    # http.client, not urllib: it never reads the HTTP(S)_PROXY meant for agy, and connecting has its own limit.
    parts = urllib.parse.urlsplit(url)
    connection = (http.client.HTTPSConnection if parts.scheme == "https" else http.client.HTTPConnection)(
        parts.hostname, parts.port, timeout=min(timeout, LINK_CONNECT_TIMEOUT))
    connected = False
    def remaining():
        budget = timeout - (time.monotonic() - started)
        if budget <= 0:
            raise TimeoutError("lease request budget expired")
        return budget

    try:
        connection.timeout = min(remaining(), LINK_CONNECT_TIMEOUT)
        connection.connect()
        connected = True
        sock = connection.sock
        sock.settimeout(remaining())
        connection.request("POST", f"{parts.path.rstrip('/')}/lease/{route}", body=json.dumps(body).encode("utf-8"),
                           headers=headers)
        sock.settimeout(remaining())
        response = connection.getresponse()
        # HTTP/1.0 transfers socket ownership to the response after the headers.
        chunks = []
        while not response.isclosed():
            sock.settimeout(remaining())
            chunk = response.read1(65536)
            if not chunk:
                break
            chunks.append(chunk)
        status, raw = response.status, b"".join(chunks)
    except (OSError, http.client.HTTPException) as error:
        elapsed = time.monotonic() - started
        if isinstance(error, TimeoutError):
            raise LeaseError(f"dsh-agy-link /lease/{route} did not answer after {elapsed:.0f}s (limit {timeout:g}s)"
                             if connected else f"dsh-agy-link at {url} did not accept a connection within {elapsed:.0f}s",
                             # Only a connection never made is retried: once connected, dsh-agy-link may be holding the
                             # lease in its slot queue, and retrying that would stack up to retries x 600s of waiting.
                             "transient", unreached=not connected,
                             provider_not_started=route == "acquire" and not connected) from None
        raise LeaseUnavailable(f"dsh-agy-link at {url} is not reachable ({error})") from None
    finally:
        connection.close()
    try:
        reply = json.loads(raw)
    except ValueError:
        reply = None
    if not isinstance(reply, dict) or "ok" not in reply:
        if status == 404:
            raise LeaseUnavailable(f"dsh-agy-link has no lease API (HTTP 404 on /lease/{route})")
        raise LeaseError(f"dsh-agy-link /lease/{route} answered HTTP {status} without a lease reply", "transient")
    return status, reply


def _lease_env(env):
    """The exact variables agy needs for the leased account: an isolated account (agy >= 1.5) reads its own token file
    through them instead of the shared credential. A name WSLENV cannot carry ("=" or ":") is dropped."""
    if not isinstance(env, dict):
        return None
    return {key: value for key, value in env.items()
            if isinstance(key, str) and key and "=" not in key and ":" not in key and isinstance(value, str)}


def _same_dir(a, b):
    return ntpath.normcase(ntpath.normpath(a)) == ntpath.normcase(ntpath.normpath(b))


class AccountLease:
    """The agy sign-in leased for one agy process: acquire, renew in the background, release with the outcome."""

    def __init__(self, pool_file, holder, model=None, log=None):
        self.pool_file = Path(pool_file)
        self.holder, self.model, self.log = holder, model, log
        self.lease_id = self.account = self.renewer = self.env = None
        self.released = False
        self.lock = threading.Lock()
        self.stopped = threading.Event()

    def note(self, text):
        if self.log is not None:
            with suppress(OSError), open(self.log, "ab") as log:
                log.write(f"{LEASE_NOTE} {text}\n".encode("utf-8"))

    def primary(self):
        try:
            pool = json.loads(self.pool_file.read_text("utf-8"))
            accounts = [a for a in pool.get("accounts") or [] if isinstance(a, dict)]
        except (OSError, ValueError, AttributeError, TypeError):
            return {}
        return next((a for a in accounts if a.get("id") == pool.get("primaryAccountId")), None) or \
            next((a for a in accounts if a.get("systemHome") is True), {})

    def _post(self, route, body, timeout=LINK_TIMEOUT):
        return _link_post(self.pool_file.parent, route, body, timeout)

    def _acquire(self, pin, wait_ms, timeout=None):
        request_timeout = wait_ms / 1000 + LINK_TIMEOUT
        if timeout is not None:
            if timeout <= LINK_TIMEOUT:
                raise LeaseError("lease acquisition budget exhausted; agy was not started", "timeout",
                                 provider_not_started=True)
            wait_ms = min(wait_ms, LEASE_WAIT_MS, max(0, (timeout - LINK_TIMEOUT) * 1000))
            request_timeout = min(timeout, wait_ms / 1000 + LINK_TIMEOUT)
        body = {"holder": self.holder, "ttlMs": LEASE_TTL_MS, "waitMs": wait_ms, **pin}
        if self.model:
            body["model"] = self.model
        status, reply = self._post("acquire", body, request_timeout)
        account = reply.get("account")
        if reply.get("ok") is True and isinstance(reply.get("leaseId"), str) and isinstance(account, dict):
            return reply["leaseId"], account, reply.get("ttlMs"), _lease_env(reply.get("env"))
        lease_code = reply.get("code") if isinstance(reply.get("code"), str) else None
        code = lease_code or f"HTTP {status}"
        message = f"dsh-agy-link leased no agy account ({code}: {reply.get('error') or 'no reason given'}); agy was not started"
        delay = reply.get("retryAfterMs")
        if isinstance(delay, bool) or not isinstance(delay, (int, float)) or not math.isfinite(delay) or delay < 0:
            delay = None
        reason = {key: reply[key] for key in ("error", "reason", "reasons", "details") if key in reply} or None
        recovery_at = reply.get("recoveryAt")
        if recovery_at is None and delay is not None:
            recovery_at = time.time() * 1000 + delay
        metadata = dict(provider_not_started=True, retry_after_ms=delay, lease_code=lease_code,
                        lease_reason=reason, recovery_at=recovery_at)
        if code == "account_not_found":
            raise LeaseError(message + "; the conversation's account has left the pool, continue with fresh: true", **metadata)
        terminal = re.search(r"\b(?:re[-_ ]?login(?:_required)?|(?:auth|login)_required|(?:account_)?disabled)\b"
                             r"|sign(?: the primary account| (?:it|this account))? in again",
                             json.dumps(reason), re.I)
        kind = "provider_permanent"
        if code == "invalid_request":
            kind = "bad_arguments"
        elif not terminal:
            if code in ("slot_timeout", "shutting_down", "slot_error"):
                kind = "transient"
            elif code in ("no_account", "account_unavailable") and delay is not None:
                kind = _retry_kind(delay / 1000)
        raise LeaseError(message, kind, **metadata)

    def acquire(self, conversation, home, proxy, primary_home=None, wait_ms=LEASE_WAIT_MS, timeout=None, account_id=None):
        """Return (home, proxy) for agy. A held lease also sets self.env.

        timeout optionally bounds acquisition in seconds, including connect and response waits.

        primary_home is the DSH host's home directory, where the primary keeps its conversations. A conversation lives
        under its account's HOME, so a continuation pins that account (no home, or the primary's: the primary); a fresh
        run lets dsh-agy-link choose unless pinned by catalog. Without the lease API an unpinned run uses the primary, and a
        secondary's conversation fails rather than run as the wrong identity."""
        started = time.monotonic()
        primary = self.primary()
        secondary = bool(home) and not (primary_home and _same_dir(home, primary_home))
        pin = {}
        if account_id:
            pin = {"accountId": account_id}
        elif conversation:
            pin = ({"accountDir": home} if secondary else {"accountId": primary["id"]} if primary.get("id")
                   else {"accountDir": home} if home else None)
        try:
            if pin is None:
                raise LeaseError(f"no primary account in {self.pool_file} to continue the conversation on",
                                 provider_not_started=True)
            remaining = None if timeout is None else timeout - (time.monotonic() - started)
            self.lease_id, self.account, ttl, self.env = self._acquire(pin, wait_ms, remaining)
            if account_id and self.account.get("id") != account_id:
                self.release(True)
                raise LeaseError("lease differed from the catalog-approved account; agy was not started",
                                 provider_not_started=True)
        except LeaseUnavailable as error:
            if account_id:
                raise LeaseError("catalog-approved account requires a lease; agy was not started",
                                 provider_not_started=True) from None
            if conversation and secondary:
                raise LeaseError(f"cannot continue a conversation of the agy account at {home} without a dsh-agy-link "
                                 f"lease, it would run as the wrong account: {error}", provider_not_started=True) from None
            self.note(f"{error}; running on the primary account without a lease")
            return primary_home or None, primary.get("proxyUrl") or proxy
        interval = (ttl if isinstance(ttl, (int, float)) and ttl > 0 else LEASE_TTL_MS) / 3000
        self.renewer = threading.Thread(target=self._renew, args=(interval,), daemon=True)
        self.renewer.start()
        # An older dsh-agy-link reports '' for the primary: its home is then the host's, as without a lease.
        return self.account.get("home") or primary_home or None, self.account.get("proxyUrl") or proxy


    def _renew(self, interval):
        reported = False
        while not self.stopped.wait(interval):
            with self.lock:
                lease_id = self.lease_id
            try:
                status, reply = self._post("renew", {"leaseId": lease_id, "ttlMs": LEASE_TTL_MS})
                if reply.get("ok") is True:
                    reported = False
                    continue
                if status != 404:
                    raise LeaseError(f"renew answered {reply.get('code') or status}: {reply.get('error')}")
                # Leases live in DSH's memory, so a DSH restart forgets this one: take the same account again.
                home = self.account.get("home")
                renewed, account, *_ = self._acquire({"accountDir": home} if home else {"accountId": self.account.get("id")},
                                                    LINK_TIMEOUT * 1000)
            except (LeaseUnavailable, LeaseError) as error:
                if not reported:
                    self.note(f"renewing {lease_id} failed: {error}")
                    reported = True
                continue
            with self.lock:
                released = self.released
                if not released:
                    self.lease_id, self.account = renewed, account
            if released:  # release() gave up waiting for this re-acquire, so nothing else frees the slot
                with suppress(LeaseUnavailable, LeaseError):
                    self._post("release", {"leaseId": renewed, "ok": True})
                return
            self.note(f"{lease_id} was gone after a DSH restart; re-acquired as {renewed}")

    def release(self, ok, error=None):
        self.stopped.set()
        if self.renewer is not None:
            self.renewer.join(timeout=3 * LINK_TIMEOUT)
        with self.lock:
            lease_id, self.lease_id, self.released = self.lease_id, None, True
        if not lease_id:
            return
        body = {"leaseId": lease_id, "ok": bool(ok)}
        if not ok and error:
            body["error"] = str(error)[:4000]
        if self.model:
            body["model"] = self.model
        try:
            self._post("release", body)
        except (LeaseUnavailable, LeaseError) as failure:
            self.note(f"releasing {lease_id} failed: {failure}")


def _powershell():
    script = Path(__file__).with_name("agy_process.ps1").read_text(encoding="utf-8")
    encoded = base64.b64encode(script.encode("utf-16-le")).decode("ascii")
    exe = POWERSHELL if os.name == "nt" else "/mnt/c/" + POWERSHELL[3:].replace("\\", "/")
    return [exe, "-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded]


def cleanup_secrets(job_id):
    """Remove a runner job's Windows copies even if the Job Object killed the supervisor."""
    spec = json.dumps({"cleanup": job_id}).encode("ascii") + b"\n"
    stopped = subprocess.run(_powershell(), input=spec, capture_output=True, timeout=15)
    if stopped.returncode or stopped.stdout.strip() != b"AGY_SECRETS_REMOVED":
        raise OSError("Windows credential cleanup failed")


def windows_job_started(run_dir):
    """Return False only when we can prove agy.exe was never sent GO for this run_dir's job."""
    run_dir = Path(run_dir)
    try:
        job_id = _read_record(run_dir / JOB_RECORD)
        if job_id is None:
            return False
        if not re.fullmatch(r"[0-9a-f]{32}", job_id):
            return True
        return _read_record(run_dir / GO_RECORD) != ""
    except (OSError, UnicodeError):
        return True


def mark_cancelled(run_dir):
    """Record CANCEL_RECORD locally (without invoking PowerShell) if a valid JOB_RECORD exists."""
    run_dir = Path(run_dir)
    with suppress(OSError, UnicodeError):
        job_id = _read_record(run_dir / JOB_RECORD)
        if job_id and re.fullmatch(r"[0-9a-f]{32}", job_id):
            _record(run_dir / CANCEL_RECORD, job_id)


def mark_finish_stop(run_dir, pid):
    """Record that this agy_runner process's child is being stopped after a confirmed finish."""
    with suppress(OSError, UnicodeError):
        _record(Path(run_dir) / FINISH_STOP_RECORD, str(pid))


def cancel(run_dir, *, require_job=False, diagnostics=None):
    """Gate Windows startup and verify job termination. Keep normal runner tree cleanup.

    Call under the same process lock as launch, before publishing cancellation
    or a timeout. False means cleanup could not be verified within the bound.
    """
    run_dir = Path(run_dir)
    try:
        job_id = _read_record(run_dir / JOB_RECORD)
        if job_id is None:
            if require_job:
                raise ValueError("Missing Antigravity Job Object record; cannot confirm cleanup")
            return True
        if not re.fullmatch(r"[0-9a-f]{32}", job_id):
            raise ValueError("Invalid Antigravity Job Object record")
        _record(run_dir / CANCEL_RECORD, job_id)
        if not require_job and _read_record(run_dir / GO_RECORD) == "":
            return True
        stopped = subprocess.run(
            _powershell(), input=json.dumps({"cancel": True, "job": job_id}).encode("ascii") + b"\n",
            capture_output=True, timeout=15,
        )
        if stopped.returncode == 0 and stopped.stdout.strip() == b"AGY_JOB_STOPPED":
            return True
        raise RuntimeError(f"Antigravity Job Object confirmation failed (exit {stopped.returncode}): "
                           f"{stopped.stderr.decode('utf-8', 'replace').strip()}; "
                           f"stdout={stopped.stdout.decode('utf-8', 'replace').strip()}")
    except (OSError, UnicodeError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
        message = f"{type(error).__name__}: {error}"
        if diagnostics is not None:
            diagnostics["cleanup_diagnostic"] = message
        print(message, file=sys.stderr)
        return False


def _emit(event):
    sys.stdout.buffer.write((json.dumps(event, ensure_ascii=False) + "\n").encode("utf-8"))
    sys.stdout.buffer.flush()


def _windows_launch(run_dir, job_id, cwd, command, flags, prompt):
    names = os.environ.pop("DSH_AGY_SECRET_NAMES", "")
    secrets = {name: os.environ.pop(name) for name in names.split(",")} if names else {}
    process = subprocess.Popen(
        _powershell(), stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
    )
    finished = threading.Event()
    try:
        spec = json.dumps({
            "job": job_id, "cwd": cwd, "command": command, "arguments": subprocess.list2cmdline(flags),
            "prompt": base64.b64encode(prompt).decode("ascii"),
            "runnerJob": run_dir.name, "secrets": secrets or None,
        }).encode("ascii")
        process.stdin.write(spec + b"\n")
        process.stdin.flush()
        del spec, secrets
        if process.stdout.readline().strip() != b"AGY_JOB_READY":
            process.stdin.close()
            return process, finished
        # Publish before reading the cancel record; cancel() does the reverse, so at least one of them sees the other.
        _record(run_dir / GO_RECORD, job_id)
        if _read_record(run_dir / CANCEL_RECORD) == job_id:
            process.stdin.close()
            return process, finished
        process.stdin.write(b"GO\n")
        process.stdin.flush()
    except OSError:
        try:
            process.stdin.close()
        except OSError:
            pass
        return process, finished

    def heartbeat():
        try:
            with process.stdin:
                while not finished.wait(0.5):
                    process.stdin.write(b"\n")
                    process.stdin.flush()
        except OSError:
            pass

    threading.Thread(target=heartbeat, daemon=True).start()
    return process, finished


def _launch(run_dir, job_id, cwd, command, flags):
    prompt = (json.dumps({
        "event": "user", "message": {"role": "user", "content": sys.stdin.buffer.read().decode("utf-8")},
    }, ensure_ascii=False) + "\n").encode("utf-8")
    if job_id:
        child, finished = _windows_launch(run_dir, job_id, cwd, command, flags, prompt)
    else:
        child = subprocess.Popen(
            [command, *flags], cwd=cwd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            start_new_session=(os.name != "nt"),
        )
        finished = threading.Event()

        def send_prompt():
            try:
                with child.stdin:
                    child.stdin.write(prompt)
            except BrokenPipeError:
                pass

        threading.Thread(target=send_prompt, daemon=True).start()
    finish_stop = threading.Event()
    if os.name != "nt" and hasattr(signal, "SIGUSR1"):
        def _on_finish_stop(signum, frame):
            finish_stop.set()
            if not job_id:
                with suppress(OSError):
                    os.killpg(child.pid, signal.SIGKILL)
                with suppress(OSError):
                    child.kill()

        signal.signal(signal.SIGUSR1, _on_finish_stop)
    denied = []
    tool_denied = []
    diagnostics_tail = [""]
    invalid_flag = []
    provider_denial = []

    def stderr():
        with child.stderr:
            for line in child.stderr:
                sys.stderr.buffer.write(line)
                sys.stderr.buffer.flush()
                text = line.decode("utf-8", "replace").strip()
                problem = _error_payload(text)
                rendered = _message(problem)
                if isinstance(problem, dict) and rendered:
                    diagnostics_tail[0] = problem
                elif text and PLAN_MODE_NOTICE not in text:
                    previous = diagnostics_tail[0]
                    if isinstance(previous, str) and _http_status(previous) in QUOTA_STATUS_CODES and not _http_status(text):
                        diagnostics_tail[0] = f"{previous}\n{text}"[:1000]
                    else:
                        diagnostics_tail[0] = text[-1000:]
                text = rendered or text
                if not invalid_flag and INVALID_FLAG.search(text):
                    invalid_flag.append(text[:1000])
                if EXPLICIT_TOOL_DENIAL.search(text):
                    if not tool_denied:
                        tool_denied.append(text[-1000:])
                elif HTTP_FORBIDDEN.search(text):
                    if not provider_denial:
                        provider_denial.append(text[:1000])
                elif not denied and DENIAL.search(text):
                    denied.append(text[-1000:])

    diagnostics = threading.Thread(target=stderr, daemon=True)
    diagnostics.start()
    result = None
    try:
        with child.stdout:
            for line in child.stdout:
                try:
                    event = json.loads(line)
                except (ValueError, UnicodeError):
                    event = None
                if isinstance(event, dict) and event.get("event") == "result":
                    result = event
                else:
                    sys.stdout.buffer.write(line)
                    sys.stdout.buffer.flush()
        code = child.wait()
        diagnostics.join()
        payload = (result or {}).get("result")
        payload = payload if isinstance(payload, dict) else {}
        conversation_id = (result or {}).get("conversation_id") or payload.get("conversation_id")
        problem = _error_payload((result or {}).get("error") or payload.get("error"))
        denial = tool_denied or (
            denied if not (HTTP_FORBIDDEN.search(_message(problem)) or (result is None and provider_denial)) else [])
        stopped_for_finish = (finish_stop.is_set()
                              or _read_record(run_dir / FINISH_STOP_RECORD) == str(os.getpid()))
        if denial:
            _emit({"event": "permission_denied", "error": denial[0],
                   "conversation_id": conversation_id})
        if result is not None and (not code or payload.get("status") != "SUCCESS"):
            _emit(result)
        elif code and (not stopped_for_finish or invalid_flag or provider_denial):
            problem = provider_denial[0] if provider_denial else diagnostics_tail[0]
            if invalid_flag:
                problem = f"agy rejected a CLI argument: {invalid_flag[0]}"
            _emit({"event": "error", "error": problem or f"agy process exited with code {code}",
                   "conversation_id": conversation_id})
        return code
    finally:
        finished.set()
        with suppress(OSError):
            if _read_record(run_dir / FINISH_STOP_RECORD) == str(os.getpid()):
                (run_dir / FINISH_STOP_RECORD).unlink(missing_ok=True)


def _error_payload(problem):
    if isinstance(problem, str) and problem.lstrip().startswith("{"):
        try:
            parsed = json.loads(problem)
        except ValueError:
            return problem
        if isinstance(parsed, dict):
            return _error_payload(parsed)
    if isinstance(problem, dict):
        for field in ("message", "error"):
            nested = _error_payload(problem.get(field))
            if isinstance(nested, dict):
                return {**problem, **nested}
    return problem


def _http_status(problem):
    if isinstance(problem, dict):
        for value in (problem.get("code"), problem.get("status")):
            if re.fullmatch(r"[1-5][0-9]{2}", str(value)):
                return int(value)
    elif isinstance(problem, str) and (match := HTTP_STATUS.search(problem.strip())):
        return int(match[1])
    return None


def _quota_details(problem):
    details = problem.get("details") if isinstance(problem, dict) else None
    by_type = {}
    if isinstance(details, list):
        for detail in details:
            if isinstance(detail, dict) and isinstance(kind := detail.get("@type"), str):
                by_type.setdefault(kind, detail)
    return by_type


def _duration_seconds(value):
    if isinstance(value, str) and (match := re.fullmatch(r"(\d+(?:\.\d*)?|\.\d+)(ms|s)", value)):
        return float(match[1]) / (1000 if match[2] == "ms" else 1)
    return None


def _retry_kind(delay_seconds):
    return "provider_permanent" if delay_seconds > MAX_RETRYABLE_DELAY_SECONDS else "transient"


def _google_quota_kind(problem, message):
    if isinstance(problem, dict):
        name = problem.get("name")
        if name == "TerminalQuotaError":
            return "provider_permanent"
        if name == "RetryableQuotaError":
            return "transient"
    status = _http_status(problem) or _http_status(message)
    if status in (401, 403, 404):
        return None
    if status in QUOTA_STATUS_CODES and re.search(r"limit:\s*0(?!\d|\.\d)", message, re.I):
        return "provider_permanent"
    if status in (400, 429, 499) and re.search(r"\b(?:spending|spend)\s+cap\b", message, re.I):
        return "provider_permanent"

    details = _quota_details(problem)
    if status not in QUOTA_STATUS_CODES or not details:
        if match := re.search(r"Please retry in ([0-9.]+(?:ms|s))", message):
            seconds = _duration_seconds(match[1])
            return _retry_kind(seconds) if seconds is not None else None
        if status in QUOTA_STATUS_CODES and CAPACITY_EXHAUSTION.search(message):
            return "provider_permanent"
        if (status is None or status in QUOTA_STATUS_CODES) and "quota" in message.lower():
            if re.search(r"per[ _-]?(?:day|week)|daily|weekly", message, re.I):
                return "provider_permanent"
            if re.search(r"per[ _-]?minute", message, re.I):
                return "transient"
            if re.search(r"\bquota (?:is )?exhausted\b", message, re.I):
                return "provider_permanent"
        return "transient" if status in QUOTA_STATUS_CODES else None

    violations = details.get(GOOGLE_RPC + "QuotaFailure", {}).get("violations")
    quota_ids = [str(item.get("quotaId", "")) for item in (violations if isinstance(violations, list) else ())
                 if isinstance(item, dict)]
    if any("PerDay" in quota or "Daily" in quota for quota in quota_ids):
        return "provider_permanent"

    delay = _duration_seconds(details.get(GOOGLE_RPC + "RetryInfo", {}).get("retryDelay"))
    info = details.get(GOOGLE_RPC + "ErrorInfo", {})
    reason = info.get("reason")
    if reason in TERMINAL_QUOTA_REASONS:
        return "provider_permanent"
    domain = re.sub(r"[^a-zA-Z0-9.-]", "", str(info.get("domain", "")))
    if domain in CLOUD_CODE_DOMAINS and (
            reason == "QUOTA_EXHAUSTED" or (reason == "RATE_LIMIT_EXCEEDED" and not delay)):
        return "provider_permanent"
    if delay:
        return _retry_kind(delay)
    metadata = info.get("metadata")
    quota_limit = str(metadata.get("quota_limit", "")) if isinstance(metadata, dict) else ""
    if any("PerMinute" in quota for quota in quota_ids) or "PerMinute" in quota_limit:
        return "transient"
    return "provider_permanent" if CAPACITY_EXHAUSTION.search(message) else "transient"


def _message(payload):
    if isinstance(payload, str):
        return payload
    if isinstance(payload, dict):
        message = _message(payload.get("message") or payload.get("error") or payload.get("code") or payload.get("type"))
        if status := _http_status(payload):
            return f"HTTP {status}: {message}" if message and message != str(status) else f"HTTP {status}"
        return message
    return ""


class EventAdapter:
    def __init__(self):
        self.conversation_id = None
        self.finished = False
        self.commands = {}
        self.edits = {}

    def _failed(self, message, problem=None):
        self.finished = True
        error = {"message": message}
        if problem is not None and (kind := _google_quota_kind(problem, message)):
            error["quota_kind"] = kind
        details = _quota_details(problem)
        if error.get("quota_kind") == "provider_permanent" and (
                details.get(GOOGLE_RPC + "ErrorInfo", {}).get("reason") == "QUOTA_EXHAUSTED" or
                (isinstance(problem, dict) and problem.get("name") == "TerminalQuotaError")):
            error["code"] = "quota_exhausted"
        retry_info = details.get(GOOGLE_RPC + "RetryInfo", {})
        delay = _duration_seconds(retry_info.get("retryDelay"))
        if delay is not None and math.isfinite(delay):
            error["retry_after_ms"] = delay * 1000
            error["recovery_at"] = time.time() * 1000 + error["retry_after_ms"]
        return {"type": "turn.failed", "error": error}

    def events(self, raw_event):
        if not isinstance(raw_event, dict) or self.finished:
            return
        kind = raw_event.get("event")
        result = raw_event.get("result")
        result = result if isinstance(result, dict) else {}
        step = raw_event.get("step_update")
        step = step if isinstance(step, dict) else {}
        conversation_id = raw_event.get("conversation_id") or result.get("conversation_id") or step.get("conversation_id")
        if isinstance(conversation_id, str) and conversation_id and conversation_id != self.conversation_id:
            if self.conversation_id is not None:
                yield self._failed("agy changed conversation_id within a turn")
                return
            self.conversation_id = conversation_id
            yield {"type": "thread.started", "thread_id": conversation_id}

        info = step.get("tool_info")
        info = info if isinstance(info, dict) else {}
        status = str(result.get("status", raw_event.get("status", "")))
        problem = _error_payload(raw_event.get("error") or result.get("error") or step.get("error") or info.get("error"))
        error = _message(problem)
        signals = (error, status, str(kind), str(step.get("state", "")), str(info.get("status", "")),
                   str(problem.get("type") or problem.get("code")) if isinstance(problem, dict) else "")
        tool_denial = next((text for text in signals if EXPLICIT_TOOL_DENIAL.search(text)), None)
        if not tool_denial and kind in ("result", "error") and status != "SUCCESS" and HTTP_FORBIDDEN.search(error):
            yield self._failed(error)
            return
        denial = tool_denial or next((text for text in signals if DENIAL.search(text)), None)
        if denial:
            yield self._failed(f"agy permission denied: {error or denial}")
        elif kind == "result":
            if status != "SUCCESS":
                problem = problem or _error_payload(result.get("response"))
                yield self._failed(error or _message(problem) or f"agy result status: {status or 'missing'}", problem)
                return
            report = result.get("structured_output")
            if isinstance(report, str):
                try:
                    report = json.loads(report)
                except ValueError:
                    report = None
            if not isinstance(report, dict):
                # agy finished (SUCCESS) but answered in prose instead of the report object.
                # Keep that text as the final message so the shared schema check marks it
                # schema_invalid with the work preserved, rather than losing it as incomplete.
                response = result.get("response")
                if isinstance(response, str) and response.strip():
                    self.finished = True
                    yield {"type": "item.completed", "item": {
                        "id": "agy-report", "type": "agent_message", "text": response,
                    }}
                    yield {"type": "turn.completed", "usage": result.get("usage")}
                    return
                yield self._failed("agy SUCCESS result is missing a structured_output object")
                return
            self.finished = True
            yield {"type": "item.completed", "item": {
                "id": "agy-report", "type": "agent_message", "text": json.dumps(report, ensure_ascii=False),
            }}
            yield {"type": "turn.completed", "usage": result.get("usage")}
        elif kind == "error":
            yield self._failed(error or "agy reported an error", problem)
        elif kind == "user_input" or step.get("step_type") == "user_input":
            yield {"type": "turn.started"}
        elif step.get("step_type") == "tool":
            yield from self._tool_events(step, info, error)
        elif kind and kind != "init":
            yield {"type": "agy.progress", "event": kind}

    def _tool_events(self, step, info, error):
        name = step.get("tool_name") or info.get("name")
        index = step.get("step_index")
        state = step.get("state")
        params = info.get("parameters")
        params = params if isinstance(params, dict) else {}
        command = params.get("CommandLine")
        path = params.get("Path") or params.get("TargetFile")
        if name == "edit_file" and isinstance(index, int):
            if state == "ACTIVE" and isinstance(path, str) and path:
                self.edits[index] = path
            elif state == "DONE":
                started = self.edits.pop(index, None)
                path = None if started and path and path != started else path or started
        if isinstance(index, int) and state == "DONE" and index in self.commands:
            command = self.commands.pop(index)
            name = "run_command"
        if name == "run_command" and isinstance(index, int) and isinstance(command, str):
            item = {"id": f"agy-step-{index}", "type": "command_execution", "command": command}
            if state == "ACTIVE" and index not in self.commands:
                self.commands[index] = command
                yield {"type": "item.started", "item": dict(item, status="in_progress")}
                return
            if state == "DONE":
                yield {"type": "item.completed", "item": dict(
                    item, status="failed" if error else "completed",
                    aggregated_output=error or info.get("output") or "", exit_code=info.get("exit_code"),
                )}
                return
        if (state == "DONE" and not error and isinstance(path, str) and path
                and name in ("write_file", "edit_file", "write_to_file", "replace_file_content", "multi_replace_file_content")):
            yield {"type": "item.completed", "item": {"type": "file_change", "changes": [
                {"path": path, "kind": "modified"},
            ]}}
        else:
            # The tool name lets the runner tell that agy did something (infra_failure counts tool starts).
            yield {"type": "agy.progress", "event": "step_update", **({"tool": name} if isinstance(name, str) and name else {})}


if __name__ == "__main__":
    try:
        sys.exit(_launch(Path(sys.argv[1]), sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5:]))
    except OSError as error:
        _emit({"event": "error", "error": f"agy launch failed: {error}"})
        sys.exit(1)
