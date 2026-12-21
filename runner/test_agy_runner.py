from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from unittest import mock

import agy_runner


def args(cwd, /, **overrides):
    values = dict(cwd=cwd, sandbox="read-only", schema=None, model=None, effort=None,
                  agy_command=r"C:\tools\fake-agy.exe" if os.name == "nt" else "fake-agy",
                  agy_proxy=None, writable_roots=[], scope=[], context={})
    return SimpleNamespace(**(values | overrides))


class FakeLink:
    """dsh-agy-link's lease API on a loopback port, announced in .link-endpoint.json next to pool.json.

    Accounts are pool-style dicts with id, home and proxyUrl; an unpinned acquire gets `choice`. Queue (status, body)
    replies per route in `replies`; routes=False answers every route with a plain 404 (a plugin without leases).
    With a token the file carries it and every request without the matching bearer header gets 401; auth logs each header."""

    def __init__(self, pool_dir, accounts, choice=None, routes=True, ttl_ms=60_000, token=None):
        self.accounts, self.choice, self.routes, self.ttl_ms = accounts, choice or accounts[0]["id"], routes, ttl_ms
        self.calls, self.auth, self.replies, self.leases, self.count = [], [], {}, {}, 0
        link = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                route = self.path.rsplit("/", 1)[-1]
                link.calls.append((route, body))
                link.auth.append(self.headers["Authorization"])
                if token and self.headers["Authorization"] != f"Bearer {token}":
                    status, reply = 401, {"ok": False, "code": "unauthorized", "error": "missing or wrong bearer token"}
                else:
                    status, reply = link.answer(self.path, route, body)
                data = reply.encode() if isinstance(reply, str) else json.dumps(reply).encode()
                self.send_response(status)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def log_message(self, *args):
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.endpoint = Path(pool_dir) / ".link-endpoint.json"
        self.endpoint.write_text(json.dumps({"url": f"http://127.0.0.1:{self.server.server_port}/plugins/agy-link",
                                             "pid": 1, "startedAt": 0, **({"token": token} if token else {})}),
                                 encoding="utf-8")

    def answer(self, path, route, body):
        if not self.routes or not path.startswith("/plugins/agy-link/lease/"):
            return 404, "Not Found"
        if self.replies.get(route):
            return self.replies[route].pop(0)
        if route == "acquire":
            if "accountDir" in body:
                account = next((a for a in self.accounts if a["home"] == body["accountDir"]), None)
            else:
                account = next((a for a in self.accounts if a["id"] == body.get("accountId", self.choice)), None)
            if account is None:
                return 404, {"ok": False, "code": "account_not_found", "error": "no such account"}
            self.count += 1
            lease = f"lease-{self.count}"
            self.leases[lease] = account["id"]
            fields = {key: value for key, value in account.items() if key not in ("env", "systemHome")}
            return 200, {"ok": True, "leaseId": lease, "ttlMs": self.ttl_ms, "expiresAt": 0,
                         "slot": "env" not in account, "env": account.get("env", {"NO_PROXY": "localhost", **{
                             key: account["proxyUrl"] for key in ("HTTP_PROXY", "HTTPS_PROXY") if account["proxyUrl"]}}),
                         "account": {"email": "", "alias": "", "primary": account.get("systemHome", False),
                                     "isolated": "env" in account, **fields}}
        if body.get("leaseId") not in self.leases:
            return 404, {"ok": False, "code": "lease_not_found", "error": "unknown lease"}
        if route == "release":
            del self.leases[body["leaseId"]]
        return 200, {"ok": True, "expiresAt": 0}

    def routes_called(self):
        return [route for route, _ in self.calls]

    def close(self):
        self.server.shutdown()
        self.server.server_close()


def write_pool(pool_dir, accounts):
    """pool.json as dsh-agy-link writes it: the primary has no dir and lives in the system profile."""
    pool = Path(pool_dir) / "pool.json"
    pool.write_text(json.dumps({"primaryAccountId": "acc_primary", "accounts": [
        {"id": a["id"], "dir": "" if a.get("systemHome") else a["home"], "systemHome": a.get("systemHome", False),
         "proxyUrl": a["proxyUrl"], "enabled": True}
        for a in accounts]}), encoding="utf-8")
    return pool


# The primary's home is the DSH host's home directory (the DSH-ASA launcher relocates it); pool.json gives it no dir.
PRIMARY_HOME = r"D:\dsh\data\user"
PRIMARY = {"id": "acc_primary", "home": PRIMARY_HOME, "proxyUrl": "http://127.0.0.1:50577", "systemHome": True}
SECOND = {"id": "acc_b", "home": r"D:\pool\acc_b", "proxyUrl": ""}


class LeaseTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.pool = write_pool(self.tmp.name, [PRIMARY, SECOND])
        self.log = Path(self.tmp.name) / "stderr.log"
        # The agy proxy in the environment must not catch the loopback calls.
        environment = mock.patch.dict(os.environ, {"HTTP_PROXY": "http://127.0.0.1:9", "http_proxy": "http://127.0.0.1:9"})
        environment.start()
        self.addCleanup(environment.stop)

    def link(self, **options):
        link = FakeLink(self.tmp.name, [PRIMARY, SECOND], **options)
        self.addCleanup(link.close)
        return link

    def lease(self):
        return agy_runner.AccountLease(self.pool, "dsh-codex-conductor/job-1", "gemini-4-neon-medium", self.log)

    def test_fresh_runs_take_the_account_the_plugin_chooses_and_release_with_the_outcome(self):
        link = self.link(choice="acc_b")
        lease = self.lease()
        # A secondary without its own proxy keeps the configured one.
        self.assertEqual(lease.acquire(None, None, "http://127.0.0.1:7890"), (SECOND["home"], "http://127.0.0.1:7890"))
        self.assertEqual(link.calls[0], ("acquire", {"holder": "dsh-codex-conductor/job-1", "ttlMs": agy_runner.LEASE_TTL_MS,
                                                     "waitMs": agy_runner.LEASE_WAIT_MS, "model": "gemini-4-neon-medium"}))
        lease.release(False, "429 RESOURCE_EXHAUSTED: quota")
        self.assertEqual(link.calls[-1], ("release", {"leaseId": "lease-1", "ok": False,
                                                      "error": "429 RESOURCE_EXHAUSTED: quota", "model": "gemini-4-neon-medium"}))
        self.assertEqual(link.leases, {})
        # The primary runs in its own profile: no HOME override, and its own proxy.
        link.choice = "acc_primary"
        lease = self.lease()
        self.assertEqual(lease.acquire(None, None, "http://127.0.0.1:7890", PRIMARY_HOME), (PRIMARY_HOME, "http://127.0.0.1:50577"))
        lease.release(True, "ignored")
        self.assertEqual(link.calls[-1], ("release", {"leaseId": "lease-2", "ok": True, "model": "gemini-4-neon-medium"}))
        self.assertFalse(self.log.exists())

    def test_a_held_lease_carries_the_accounts_environment(self):
        isolated = {**SECOND, "env": {"HOME": SECOND["home"], "GEMINI_CLI_HOME": SECOND["home"], "BROWSER": "none",
                                      "BAD=NAME": "x", "ALSO:BAD": "x", "NUMBER": 1}}
        link = FakeLink(self.tmp.name, [PRIMARY, isolated], choice="acc_b")
        self.addCleanup(link.close)
        lease = self.lease()
        lease.acquire(None, None, None)
        self.assertEqual(lease.env, {"HOME": SECOND["home"], "GEMINI_CLI_HOME": SECOND["home"], "BROWSER": "none"})
        lease.release(True)
        (Path(self.tmp.name) / ".link-endpoint.json").unlink()
        lease = self.lease()
        lease.acquire(None, None, None)
        self.assertIsNone(lease.env)

    def test_continuations_pin_the_account_that_owns_the_conversation(self):
        link = self.link(choice="acc_primary")
        self.assertEqual(self.lease().acquire("conv-1", SECOND["home"], None)[0], SECOND["home"])
        self.assertEqual(link.calls[-1][1]["accountDir"], SECOND["home"])
        # The primary's own home (or none recorded): pinned by its id from pool.json, run in its home.
        for recorded in (PRIMARY_HOME.lower(), None):
            self.assertEqual(self.lease().acquire("conv-1", recorded, None, PRIMARY_HOME)[0], PRIMARY_HOME)
            self.assertEqual(link.calls[-1][1]["accountId"], "acc_primary")
            self.assertNotIn("accountDir", link.calls[-1][1])
        # An older dsh-agy-link reports '' as the primary's home: the host's home directory stands in.
        link.accounts[0] = {**PRIMARY, "home": ""}
        self.assertEqual(self.lease().acquire(None, None, None, PRIMARY_HOME)[0], PRIMARY_HOME)
        with self.assertRaisesRegex(agy_runner.LeaseError, "fresh: true") as caught:
            self.lease().acquire("conv-1", r"D:\pool\gone", None)
        self.assertEqual(caught.exception.kind, "provider_permanent")

    def test_renewal_keeps_the_lease_and_re_acquires_the_same_account_after_a_dsh_restart(self):
        link = self.link(choice="acc_b", ttl_ms=30)
        lease = self.lease()
        lease.acquire(None, None, None)
        deadline = time.monotonic() + 10
        while link.routes_called().count("renew") < 2 and time.monotonic() < deadline:
            time.sleep(0.01)
        self.assertEqual(link.calls[1], ("renew", {"leaseId": "lease-1", "ttlMs": agy_runner.LEASE_TTL_MS}))
        link.leases.clear()  # DSH restarted and forgot every lease
        while "lease-2" not in link.leases and time.monotonic() < deadline:
            time.sleep(0.01)
        reacquired = [body for route, body in link.calls if route == "acquire"][1]
        self.assertEqual(reacquired["accountDir"], SECOND["home"])
        lease.release(True)
        self.assertEqual(link.calls[-1][1]["leaseId"], "lease-2")
        self.assertEqual(link.leases, {})
        self.assertIn("re-acquired as lease-2", self.log.read_text("utf-8"))

    def test_lease_refusals_fail_with_the_quota_kind(self):
        link = self.link()
        for reply, kind in (((503, {"ok": False, "code": "no_account", "error": "all cooling", "retryAfterMs": 60_000}), "transient"),
                            ((503, {"ok": False, "code": "no_account", "error": "all cooling", "retryAfterMs": 3_600_000}),
                             "provider_permanent"),
                            ((504, {"ok": False, "code": "slot_timeout", "error": "slot busy"}), "transient"),
                            ((409, {"ok": False, "code": "account_unavailable", "error": "disabled"}), "provider_permanent"),
                            ((500, "Internal Server Error"), "transient")):
            link.replies["acquire"] = [reply]
            with self.assertRaises(agy_runner.LeaseError) as caught:
                self.lease().acquire(None, None, None)
            self.assertEqual(caught.exception.kind, kind, reply)
            if isinstance(reply[1], dict):
                self.assertIn(f"{reply[1]['code']}: {reply[1]['error']}", str(caught.exception))
        self.assertEqual(link.leases, {})

    def test_structured_lease_refusals_classify_recovery_and_terminal_reasons(self):
        cases = [
            ({"code": "shutting_down", "error": "the lease service is shutting down"}, "transient"),
            ({"code": "slot_error", "error": "credential slot temporarily busy"}, "transient"),
            ({"code": "slot_error", "reason": "relogin_required"}, "provider_permanent"),
            ({"code": "slot_error", "details": {"reason": "disabled"}}, "provider_permanent"),
            ({"code": "slot_error", "retryAfterMs": 300_001}, "transient"),
            ({"code": "shutting_down", "retryAfterMs": 300_001}, "transient"),
            ({"code": "account_unavailable", "error": "account acc_b is waiting for re-login",
              "retryAfterMs": 1000}, "provider_permanent"),
            ({"code": "account_unavailable", "error": "account acc_b is disabled",
              "retryAfterMs": 1000}, "provider_permanent"),
            ({"code": "no_account", "error": "no account supports this model"}, "provider_permanent"),
            ({"code": "no_account", "retryAfterMs": 300_000}, "transient"),
            ({"code": "no_account", "retryAfterMs": 300_001}, "provider_permanent"),
        ]
        for reply, expected in cases:
            with self.subTest(reply=reply), mock.patch.object(agy_runner.AccountLease, "_post",
                    return_value=(503, {"ok": False, **reply})):
                with self.assertRaises(agy_runner.LeaseError) as caught:
                    self.lease().acquire(None, None, None)
                self.assertEqual(caught.exception.kind, expected)

    def test_lease_refusal_preserves_upstream_metadata(self):
        link = self.link()
        details = {"unavailable": [{"accountId": "acc_b", "reason": "cooldown"}]}
        reply = {"ok": False, "code": "no_account", "error": "all cooling", "details": details,
                 "reasons": ["cooldown"], "reason": "quota", "retryAfterMs": 1250.5,
                 "recoveryAt": "2026-12-04T10:00:00Z"}
        link.replies["acquire"] = [(503, reply)]
        with self.assertRaises(agy_runner.LeaseError) as caught:
            self.lease().acquire(None, None, None)
        error = caught.exception
        self.assertTrue(error.provider_not_started)
        self.assertFalse(error.unreached)
        self.assertEqual(error.retry_after_ms, 1250.5)
        self.assertEqual(error.lease_code, "no_account")
        self.assertEqual(json.loads(json.dumps(error.lease_reason)), {
            "error": "all cooling", "reason": "quota", "reasons": ["cooldown"], "details": details})
        self.assertEqual(error.recovery_at, "2026-12-04T10:00:00Z")

    def test_lease_retry_delay_rejects_non_numbers_and_nonfinite_values(self):
        for delay in (True, "1000", -1, float("nan"), float("inf")):
            with self.subTest(delay=delay), mock.patch.object(agy_runner.AccountLease, "_post",
                    return_value=(503, {"ok": False, "code": "no_account", "retryAfterMs": delay})):
                with self.assertRaises(agy_runner.LeaseError) as caught:
                    self.lease().acquire(None, None, None)
                self.assertEqual(caught.exception.kind, "provider_permanent")
                self.assertIsNone(caught.exception.retry_after_ms)

    def test_lease_recovery_time_defaults_to_epoch_milliseconds(self):
        with mock.patch.object(agy_runner.time, "time", return_value=1234), mock.patch.object(
                agy_runner.AccountLease, "_post", return_value=(503, {
                    "ok": False, "code": "no_account", "retryAfterMs": 1250.5})):
            with self.assertRaises(agy_runner.LeaseError) as caught:
                self.lease().acquire(None, None, None)
            self.assertEqual(caught.exception.recovery_at, 1_235_250.5)

    def test_lease_timeout_metadata_distinguishes_connect_from_read(self):
        self.link()
        for connected in (False, True):
            connection = mock.Mock()
            if connected:
                connection.getresponse.side_effect = TimeoutError("read timed out")
            else:
                connection.connect.side_effect = TimeoutError("connect timed out")
            with self.subTest(connected=connected), mock.patch.object(agy_runner.http.client, "HTTPConnection",
                    return_value=connection):
                with self.assertRaises(agy_runner.LeaseError) as caught:
                    self.lease().acquire(None, None, None)
                error = caught.exception
                self.assertIs(error.provider_not_started, not connected)
                self.assertIs(error.unreached, not connected)
                self.assertEqual(error.kind, "transient")
                self.assertIsNone(error.retry_after_ms)
                self.assertIsNone(error.lease_code)
                self.assertIsNone(error.lease_reason)
                self.assertIsNone(error.recovery_at)

    def test_lease_acquire_caps_wait_and_http_timeout_to_remaining_budget(self):
        for timeout, wait_ms, expected_wait, expected_http in (
                (5.001, 600_000, 1, 5.001), (12, 600_000, 7000, 12), (12, 1000, 1000, 6),
                (1000, 900_000, 600_000, 605)):
            with self.subTest(timeout=timeout, wait_ms=wait_ms), mock.patch.object(
                    agy_runner.AccountLease, "_post", return_value=(503, {"ok": False, "code": "shutting_down"})) as post, \
                    mock.patch.object(agy_runner.time, "monotonic", return_value=100):
                with self.assertRaises(agy_runner.LeaseError):
                    self.lease().acquire(None, None, None, wait_ms=wait_ms, timeout=timeout)
                self.assertAlmostEqual(post.call_args.args[1]["waitMs"], expected_wait)
                self.assertEqual(post.call_args.args[2], expected_http)

    def test_insufficient_lease_budget_does_not_send_acquire(self):
        link = self.link()
        for timeout in (-1, 0, 2, 5):
            with self.subTest(timeout=timeout), mock.patch.object(
                    agy_runner.time, "monotonic", return_value=100):
                link.calls.clear()
                link.replies["acquire"] = [(400, {"ok": False, "code": "invalid_request",
                                                 "error": "waitMs must be positive"})]
                with self.assertRaises(agy_runner.LeaseError) as caught:
                    self.lease().acquire(None, None, None, timeout=timeout)
                self.assertEqual(link.calls, [])
                self.assertEqual(caught.exception.kind, "timeout")
                self.assertTrue(caught.exception.provider_not_started)
                self.assertIn("budget", str(caught.exception))
                self.assertEqual(link.leases, {})

    def test_invalid_request_is_a_request_failure_not_an_account_failure(self):
        link = self.link()
        link.replies["acquire"] = [(400, {"ok": False, "code": "invalid_request",
                                         "error": "waitMs must be positive"})]
        with self.assertRaises(agy_runner.LeaseError) as caught:
            self.lease().acquire(None, None, None)
        self.assertEqual(caught.exception.kind, "bad_arguments")
        self.assertTrue(caught.exception.provider_not_started)
        self.assertEqual(caught.exception.lease_code, "invalid_request")
        self.assertEqual(link.routes_called(), ["acquire"])
        self.assertEqual(link.leases, {})

    def test_http_timeout_subtracts_connect_and_request_time(self):
        self.link()
        now = [100.0]
        connection = mock.Mock()
        sock = connection.sock
        connection.connect.side_effect = lambda: now.__setitem__(0, 103.0)
        connection.request.side_effect = lambda *a, **kw: now.__setitem__(0, 105.0)
        response = mock.Mock(status=503)
        response.read1.return_value = b'{"ok": false, "code": "shutting_down"}'
        response.isclosed.side_effect = [False, True]
        def getresponse():
            now[0] = 106.0
            connection.sock = None  # HTTP/1.0 transfers socket ownership to the response.
            return response
        connection.getresponse.side_effect = getresponse
        with mock.patch.object(agy_runner.time, "monotonic", side_effect=lambda: now[0]), \
                mock.patch.object(agy_runner.http.client, "HTTPConnection", return_value=connection):
            self.assertEqual(agy_runner._link_post(self.tmp.name, "acquire", {}, 10)[0], 503)
        self.assertEqual([call.args[0] for call in sock.settimeout.call_args_list], [7, 5, 4])

    def test_http_body_reads_recheck_the_remaining_deadline(self):
        self.link()
        now = [100.0]
        connection = mock.Mock()
        response = connection.getresponse.return_value
        response.status = 503
        response.read.return_value = b'{"ok": false, "code": "shutting_down"}'
        response.isclosed.return_value = False
        def chunk(size):
            now[0] += 3
            return b' '
        response.read1.side_effect = chunk
        with mock.patch.object(agy_runner.time, "monotonic", side_effect=lambda: now[0]), \
                mock.patch.object(agy_runner.http.client, "HTTPConnection", return_value=connection):
            with self.assertRaises(agy_runner.LeaseError) as caught:
                agy_runner._link_post(self.tmp.name, "acquire", {}, 5)
        self.assertFalse(caught.exception.provider_not_started)
        self.assertEqual(response.read1.call_count, 2)

    def test_a_lease_connect_that_hangs_fails_fast_as_transient_and_names_the_real_wait(self):
        # 11-30: a dropped connect waited ~130s (the OS limit) and was reported as "did not answer within 605s".
        link = self.link()
        timeouts = []

        class Dropped(agy_runner.http.client.HTTPConnection):
            def connect(self):
                timeouts.append(self.timeout)
                raise TimeoutError("timed out")

        with mock.patch.object(agy_runner.http.client, "HTTPConnection", Dropped),                 self.assertRaises(agy_runner.LeaseError) as caught:
            self.lease().acquire(None, None, None)
        self.assertEqual(timeouts, [agy_runner.LINK_CONNECT_TIMEOUT])
        self.assertEqual((caught.exception.kind, caught.exception.unreached), ("transient", True))
        self.assertRegex(str(caught.exception), r"did not accept a connection within \d+s")
        self.assertNotIn("605s", str(caught.exception))
        # An answer that takes too long still names the time actually waited, not only the limit.
        link.replies["acquire"] = []
        with mock.patch.object(agy_runner, "LINK_TIMEOUT", 0.2), mock.patch.object(link, "answer",
                side_effect=lambda *a: (time.sleep(0.6), (200, {"ok": True}))[1]),                 self.assertRaises(agy_runner.LeaseError) as caught:
            self.lease().acquire(None, None, None, wait_ms=0)
        # Connected but no answer: dsh-agy-link may hold it in the slot queue, so a writer does not retry it.
        self.assertEqual((caught.exception.kind, caught.exception.unreached), ("transient", False))
        self.assertRegex(str(caught.exception), r"did not answer after 0s \(limit 0\.2s\)")

    def test_lease_calls_send_the_endpoint_token_as_a_bearer_token_and_a_401_fails_the_run(self):
        token = "ab" * 32
        link = self.link(choice="acc_b", ttl_ms=30, token=token)
        lease = self.lease()
        lease.acquire(None, None, None)
        deadline = time.monotonic() + 10
        while "renew" not in link.routes_called() and time.monotonic() < deadline:
            time.sleep(0.01)
        lease.release(True)
        self.assertEqual(sorted(set(link.routes_called())), ["acquire", "release", "renew"])
        self.assertEqual(set(link.auth), {f"Bearer {token}"})
        self.assertEqual(link.leases, {})
        # A stale or missing token in the file is refused, and the refusal names the code but never the token.
        for stale in (None, "cd" * 32):
            endpoint = json.loads(link.endpoint.read_text("utf-8"))
            endpoint.pop("token")
            link.endpoint.write_text(json.dumps({**endpoint, **({"token": stale} if stale else {})}), encoding="utf-8")
            with self.assertRaisesRegex(agy_runner.LeaseError, "unauthorized") as caught:
                self.lease().acquire(None, None, None)
            self.assertNotIn(token, str(caught.exception))
            link.endpoint.write_text(json.dumps({**endpoint, "token": token}), encoding="utf-8")
        self.assertFalse(self.log.exists() and token in self.log.read_text("utf-8"))

    def test_an_endpoint_without_a_token_sends_no_authorization_header(self):
        link = self.link(choice="acc_b", ttl_ms=30)
        lease = self.lease()
        lease.acquire(None, None, None)
        deadline = time.monotonic() + 10
        while "renew" not in link.routes_called() and time.monotonic() < deadline:
            time.sleep(0.01)
        lease.release(True)
        self.assertEqual(sorted(set(link.routes_called())), ["acquire", "release", "renew"])
        self.assertEqual(set(link.auth), {None})

    def test_without_the_lease_api_fresh_runs_use_the_primary_and_secondary_continuations_fail(self):
        for setup in ("missing", "unreachable", "not upgraded"):
            self.log.unlink(missing_ok=True)
            if setup == "not upgraded":
                self.link(routes=False)
            elif setup == "unreachable":
                self.link().close()
            else:
                (Path(self.tmp.name) / ".link-endpoint.json").unlink(missing_ok=True)
            lease = self.lease()
            self.assertEqual(lease.acquire(None, None, "http://127.0.0.1:7890", PRIMARY_HOME),
                             (PRIMARY_HOME, "http://127.0.0.1:50577"), setup)
            lease.release(True)
            log = self.log.read_text("utf-8")
            self.assertEqual(log.count(agy_runner.LEASE_NOTE), 1, setup)
            self.assertIn("running on the primary account without a lease", log)
            self.assertEqual(self.lease().acquire("conv-1", PRIMARY_HOME, None, PRIMARY_HOME),
                             (PRIMARY_HOME, "http://127.0.0.1:50577"), setup)
            with self.assertRaisesRegex(agy_runner.LeaseError, "wrong account"):
                self.lease().acquire("conv-1", SECOND["home"], None, PRIMARY_HOME)


class AdapterTests(unittest.TestCase):
    def test_windows_analysis_cache_stays_in_run_directory(self):
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory).resolve()
            profile = base / "profile"
            profile.mkdir()
            run = base / "run"
            run.mkdir()
            cwd = base / "repo"
            cwd.mkdir()
            with mock.patch.dict(os.environ, {"USERPROFILE": str(profile), "WSLENV": "KEEP/u:PSModuleAnalysisCachePath"}):
                _, env = agy_runner.build_command(args(str(cwd) if os.name == "nt" else r"D:\repo",
                                                       agy_command=r"C:\tools\agy.exe"), run, None)
            self.assertEqual(env.get("PSModuleAnalysisCachePath"), str(run / "ModuleAnalysisCache"))
            if os.name != "nt":
                entries = env["WSLENV"].split(":")
                self.assertIn("PSModuleAnalysisCachePath/p", entries)
                self.assertNotIn("PSModuleAnalysisCachePath", entries)
                self.assertIn("KEEP/u", entries)
            else:
                code = ("$t=[psobject].Assembly.GetType('System.Management.Automation.AnalysisCacheData');"
                        "$f=$t.GetField('cacheStoreLocation','NonPublic,Static,Instance');"
                        "if ($f.GetValue($null) -ne $env:PSModuleAnalysisCachePath) {exit 1}")
                subprocess.run([agy_runner.POWERSHELL, "-NoProfile", "-NonInteractive", "-Command", code],
                               cwd=cwd, env=env, capture_output=True, check=True)

    def test_retry_info_delay_is_preserved_on_failure_events(self):
        for delay, expected in (("1.25s", 1250), ("250ms", 250), ("0s", 0), ("301s", 301_000)):
            problem = {"code": 429, "message": "Too many requests", "details": [
                {"@type": "type.googleapis.com/google.rpc.RetryInfo", "retryDelay": delay}]}
            for event in ({"event": "error", "error": problem},
                          {"event": "result", "result": {"status": "ERROR", "error": json.dumps(problem)}}):
                with self.subTest(delay=delay, event=event["event"]), \
                        mock.patch.object(agy_runner.time, "time", return_value=1234):
                    failed = list(agy_runner.EventAdapter().events(event))[-1]
                    self.assertEqual(failed["error"]["retry_after_ms"], expected)
                    self.assertEqual(failed["error"]["recovery_at"], 1_234_000 + expected)
                    self.assertEqual(failed["error"]["quota_kind"],
                                     "provider_permanent" if delay == "301s" else "transient")

    def test_exhausted_quota_code_survives_a_generic_provider_message(self):
        problem = {"code": 429, "message": "Resource exhausted", "details": [
            {"@type": "type.googleapis.com/google.rpc.ErrorInfo", "domain": "cloudcode-pa.googleapis.com",
             "reason": "QUOTA_EXHAUSTED"}]}
        failed = list(agy_runner.EventAdapter().events({"event": "error", "error": problem}))[-1]
        self.assertEqual(failed["error"]["code"], "quota_exhausted")

    def test_invalid_retry_info_does_not_publish_a_delay(self):
        for delay in (None, "invalid", "-1s", {"seconds": 2}):
            with self.subTest(delay=delay):
                failed = list(agy_runner.EventAdapter().events({"event": "error", "error": {
                    "code": 429, "message": "Too many requests", "details": [
                        {"@type": "type.googleapis.com/google.rpc.RetryInfo", "retryDelay": delay}]}}))[-1]
                self.assertNotIn("retry_after_ms", failed["error"])
                self.assertNotIn("recovery_at", failed["error"])

    def test_windows_argv_and_permissions(self):
        with tempfile.TemporaryDirectory() as run_dir:
            command, env = agy_runner.build_command(args(
                r"D:\local project", agy_command=r"C:\tools\agy.exe", schema=r"schemas\report.json",
                scope=["."], effort="xhigh", agy_proxy="http://127.0.0.1:7890", agy_home="D:/pool/acc 1/",
            ), run_dir, "AbC-中文-012")
            settings = json.loads(command[command.index("--settings") + 1])
            self.assertEqual(settings["modelProvider"], "")
            self.assertFalse(settings["useG1Credits"])
            self.assertIn("write_file(*)", settings["permissions"]["deny"])
            self.assertIn("command(*)", settings["permissions"]["deny"])
            self.assertIn("unsandboxed(*)", settings["permissions"]["deny"])
            self.assertIn("mcp(*)", settings["permissions"]["deny"])
            self.assertEqual(settings["permissions"]["allow"], [])
            self.assertEqual(settings["permissions"]["ask"], [])
            self.assertIn("--sandbox", command)
            self.assertNotIn("--dangerously-skip-permissions", command)
            self.assertEqual(command[command.index("--json-schema") + 1], r"D:\local project\schemas\report.json")
            self.assertEqual(command[command.index("--conversation") + 1], "AbC-中文-012")
            self.assertEqual(env["HTTPS_PROXY"], "http://127.0.0.1:7890")
            self.assertEqual((env["HOME"], env["USERPROFILE"]), (r"D:\pool\acc 1",) * 2)
            if os.name != "nt":
                self.assertTrue({"HOME", "USERPROFILE", "HTTPS_PROXY"} <= set(env["WSLENV"].split(":")))
            self.assertEqual((Path(run_dir) / agy_runner.JOB_RECORD).read_text(), command[3])
            self.assertEqual((Path(run_dir) / agy_runner.GO_RECORD).read_text(), "")

    def test_leased_environment_replaces_the_runners_home_and_proxy(self):
        leased = {"HOME": r"D:\pool\acc 1", "USERPROFILE": r"D:\pool\acc 1", "GEMINI_CLI_HOME": r"D:\pool\acc 1",
                  "HTTPS_PROXY": "http://127.0.0.1:7894", "NO_PROXY": "localhost,127.0.0.1", "BROWSER": "none"}
        with tempfile.TemporaryDirectory() as run_dir, \
                mock.patch.dict(os.environ, {"WSLENV": "KEEP/u:HOME/p", "HTTP_PROXY": "http://inherited:1"}):
            command, env = agy_runner.build_command(args(
                r"D:\local project", agy_command=r"C:\tools\agy.exe", sandbox="danger-full-access", context={"write": False},
                agy_proxy="http://127.0.0.1:7890", agy_home=r"D:\pool\acc 1", agy_env=leased,
            ), run_dir, None)
            self.assertEqual({key: env[key] for key in leased}, leased)
            self.assertEqual(env["HTTP_PROXY"], "http://inherited:1")  # the runner's own proxy is not set on top
            self.assertEqual(env["PYTHONDONTWRITEBYTECODE"], "1")
            if os.name != "nt":
                entries = env["WSLENV"].split(":")
                self.assertTrue(set(leased) <= set(entries))  # plain names: the values are already Windows strings
                self.assertIn("KEEP/u", entries)
                self.assertNotIn("HOME/p", entries)
            # A primary lease's env has no HOME: the account home (the host's home directory) is set under it.
            _, primary = agy_runner.build_command(args(
                r"D:\local project", agy_command=r"C:\tools\agy.exe", agy_home=r"D:\dsh\data\user",
                agy_env={"NO_PROXY": "localhost"}), run_dir, None)
            self.assertEqual((primary["HOME"], primary["USERPROFILE"], primary["NO_PROXY"]),
                             (r"D:\dsh\data\user", r"D:\dsh\data\user", "localhost"))
            if os.name != "nt":
                self.assertTrue({"HOME", "USERPROFILE", "NO_PROXY"} <= set(primary["WSLENV"].split(":")))
            # The account home still scopes agy's own data directory for host read-only jobs.
            permissions = json.loads(command[command.index("--settings") + 1])["permissions"]
            self.assertIn("write_file(D:/pool/acc 1/.gemini/antigravity-cli)", permissions["allow"])

    def test_host_access_allows_commands_and_read_only_still_denies_writes(self):
        with tempfile.TemporaryDirectory() as run_dir:
            def built(**overrides):
                command, _ = agy_runner.build_command(args(run_dir, **overrides), run_dir, None)
                return command, json.loads(command[command.index("--settings") + 1])

            command, settings = built(sandbox="danger-full-access", context={"write": False})
            self.assertEqual(command[command.index("--mode") + 1], "plan")
            self.assertEqual(settings["permissions"]["allow"], ["command(*)", "unsandboxed(*)", "read_file(*)"])
            self.assertEqual(settings["permissions"]["deny"], ["write_file(*)", "mcp(*)", "read_url(*)", "execute_url(*)"])
            self.assertTrue(settings["allowNonWorkspaceAccess"])
            self.assertNotIn("--effort", command)
            # Headless agy denies every command that has no allow rule, so a host write task needs one to run anything.
            command, settings = built(sandbox="danger-full-access")
            self.assertEqual(command[command.index("--mode") + 1], "accept-edits")
            # Reading or editing a file outside the workspace asks too, and a headless ask is a denial that fails the job.
            self.assertEqual(settings["permissions"], {"allow": [
                "command(*)", "unsandboxed(*)", "read_file(*)", "write_file(*)",
                "mcp(magpie-web-search/web_search)", "mcp(magpie-web-search/web_fetch)",
                "mcp(exa/web_search_exa)", "mcp(exa/web_fetch_exa)",
                "mcp(parallel/web_search)", "mcp(parallel/web_fetch)",
                "mcp(deepseek-web/search)", "mcp(deepseek-web/fetch)",
                "mcp(firecrawl/firecrawl_search)", "mcp(firecrawl/firecrawl_scrape)",
                "mcp(firecrawl/firecrawl_map)",
            ]})
            self.assertTrue(settings["allowNonWorkspaceAccess"])
            self.assertNotIn("--sandbox", command)
            self.assertNotIn("--dangerously-skip-permissions", command)
            # Outside host access nothing is allowed to run.
            command, settings = built()
            self.assertIn("--sandbox", command)
            self.assertEqual(settings["permissions"]["allow"], [])
            self.assertFalse(settings["allowNonWorkspaceAccess"])
            self.assertIn("command(*)", settings["permissions"]["deny"])

    def test_host_execution_allows_only_individual_search_mcp_tools_and_readonly_denies_mcp(self):
        expected_search_mcp = [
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
        with tempfile.TemporaryDirectory() as run_dir:
            def built(cwd=run_dir, conversation_id=None, **overrides):
                command, _ = agy_runner.build_command(args(cwd, **overrides), run_dir, conversation_id)
                return json.loads(command[command.index("--settings") + 1])["permissions"]

            exec_perms = built(sandbox="danger-full-access")
            mcp_rules = [rule for rule in exec_perms["allow"] if rule.startswith("mcp(")]
            self.assertEqual(mcp_rules, expected_search_mcp)
            self.assertNotIn("mcp(*)", exec_perms["allow"])
            self.assertFalse(any("*" in rule for rule in mcp_rules))

            readonly_cases = [
                ("host_readonly_no_home", run_dir, None, {"sandbox": "danger-full-access", "context": {"write": False}}),
                ("host_readonly_posix_home", run_dir, None,
                 {"sandbox": "danger-full-access", "context": {"write": False}, "agy_home": run_dir}),
                ("host_readonly_windows_home", r"D:\local project", None,
                 {"agy_command": r"C:\tools\agy.exe", "sandbox": "danger-full-access",
                  "context": {"write": False}, "agy_home": r"D:\pool\acc 1"}),
                ("sandbox_readonly", run_dir, None, {"sandbox": "read-only"}),
                ("host_readonly_continuation", run_dir, "conv-1",
                 {"sandbox": "danger-full-access", "context": {"write": False}, "agy_home": run_dir}),
                ("windows_readonly_continuation", r"D:\local project", "conv-1",
                 {"agy_command": r"C:\tools\agy.exe", "sandbox": "danger-full-access",
                  "context": {"write": False}, "agy_home": r"D:\pool\acc 1"}),
            ]
            for label, cwd, conversation_id, readonly_args in readonly_cases:
                with self.subTest(case=label):
                    verify_perms = built(cwd=cwd, conversation_id=conversation_id, **readonly_args)
                    self.assertIn("mcp(*)", verify_perms["deny"])
                    self.assertFalse(any(rule.startswith("mcp(") for rule in verify_perms["allow"]))
                    if label in ("host_readonly_windows_home", "windows_readonly_continuation"):
                        self.assertIn("write_file(D:/pool/acc 1/.gemini/antigravity-cli)", verify_perms["allow"])
                    elif label in ("host_readonly_posix_home", "host_readonly_continuation") and os.name != "nt":
                        self.assertIn(f"write_file({os.path.realpath(run_dir)}/.gemini/antigravity-cli)",
                                      verify_perms["allow"])

    def test_host_read_only_jobs_may_write_only_into_agys_own_data_directory(self):
        with tempfile.TemporaryDirectory() as run_dir:
            def permissions(**overrides):
                command = agy_runner.build_command(args(r"D:\local project", agy_command=r"C:\tools\agy.exe", **overrides),
                                                   run_dir, None)[0]
                return json.loads(command[command.index("--settings") + 1])["permissions"]

            perms = permissions(sandbox="danger-full-access", context={"write": False}, agy_home=r"D:\pool\acc 1")
            self.assertIn("write_file(D:/pool/acc 1/.gemini/antigravity-cli)", perms["allow"])
            # A deny rule would override that allow, so the blanket one goes; other writes still ask and are auto-denied.
            self.assertNotIn("write_file(*)", perms["deny"])
            self.assertNotIn("write_file(*)", perms["allow"])
            # Without a known home, or without host access, every write stays denied.
            self.assertIn("write_file(*)", permissions(sandbox="danger-full-access", context={"write": False})["deny"])
            self.assertIn("write_file(*)", permissions(agy_home=r"D:\pool\acc 1")["deny"])

    def test_read_only_evidence_preserves_main_permissions_without_agy_home(self):
        with tempfile.TemporaryDirectory() as run_dir:
            for sandbox in ("read-only", "danger-full-access"):
                for evidence in (None, r"\\wsl.localhost\Ubuntu-24.04\tmp\job\evidence"):
                    with self.subTest(sandbox=sandbox, evidence=evidence):
                        command, _ = agy_runner.build_command(args(
                            r"D:\local project", agy_command=r"C:\tools\agy.exe", sandbox=sandbox,
                            context={"write": False}, evidence_dir=evidence), run_dir, None)
                        settings = json.loads(command[command.index("--settings") + 1])
                        expected = {
                            "allow": ["command(*)", "unsandboxed(*)", "read_file(*)"] if sandbox == "danger-full-access" else [],
                            "ask": [],
                            "deny": ["write_file(*)", "mcp(*)", "read_url(*)", "execute_url(*)"] if sandbox == "danger-full-access"
                            else ["write_file(*)", "command(*)", "unsandboxed(*)", "mcp(*)", "read_url(*)", "execute_url(*)"],
                        }
                        self.assertEqual(settings["permissions"]["deny"], expected["deny"])
                        self.assertEqual(settings["permissions"], expected)
                        self.assertEqual(settings["allowNonWorkspaceAccess"], sandbox == "danger-full-access")
                        self.assertEqual(settings["enableTerminalSandbox"], sandbox != "danger-full-access")

    def test_read_only_evidence_preserves_main_permissions_with_agy_home(self):
        with tempfile.TemporaryDirectory() as run_dir:
            for sandbox in ("read-only", "danger-full-access"):
                for evidence in (None, r"\\wsl.localhost\Ubuntu-24.04\tmp\job\evidence"):
                    with self.subTest(sandbox=sandbox, evidence=evidence):
                        command, _ = agy_runner.build_command(args(
                            r"D:\local project", agy_command=r"C:\tools\agy.exe", sandbox=sandbox,
                            context={"write": False}, agy_home=r"D:\pool\acc 1", evidence_dir=evidence), run_dir, None)
                        settings = json.loads(command[command.index("--settings") + 1])
                        expected = {
                            "allow": ["command(*)", "unsandboxed(*)", "read_file(*)",
                                      "write_file(D:/pool/acc 1/.gemini/antigravity-cli)"] if sandbox == "danger-full-access" else [],
                            "ask": [],
                            "deny": ["mcp(*)", "read_url(*)", "execute_url(*)"] if sandbox == "danger-full-access"
                            else ["write_file(*)", "command(*)", "unsandboxed(*)", "mcp(*)", "read_url(*)", "execute_url(*)"],
                        }
                        self.assertEqual(settings["permissions"], expected)
                        self.assertEqual(settings["allowNonWorkspaceAccess"], sandbox == "danger-full-access")
                        self.assertEqual(settings["enableTerminalSandbox"], sandbox != "danger-full-access")

    def test_evidence_path_translates_wsl_native_directory_with_wslpath(self):
        with mock.patch.object(agy_runner.subprocess, "check_output", return_value="\\\\wsl.localhost\\Ubuntu-24.04\\tmp\\job\\evidence\n") as convert, \
                mock.patch.object(agy_runner.os, "name", "posix"):
            self.assertTrue(agy_runner.evidence_path("/tmp/job/evidence", True).startswith("\\\\wsl.localhost"))
        convert.assert_called_once_with(["wslpath", "-w", "/tmp/job/evidence"], text=True, timeout=10)

    def test_evidence_path_returns_none_when_wslpath_fails_or_returns_empty_output(self):
        for label, error in [
            ("missing", FileNotFoundError("wslpath")),
            ("nonzero", subprocess.CalledProcessError(1, ["wslpath"])),
            ("timeout", subprocess.TimeoutExpired(["wslpath"], 10)),
            ("empty", None),
        ]:
            with self.subTest(case=label), mock.patch.object(agy_runner.os, "name", "posix"), \
                    mock.patch.object(agy_runner.subprocess, "check_output", side_effect=error, return_value=""):
                self.assertIsNone(agy_runner.evidence_path("/tmp/job/evidence", True))

    def test_host_read_only_jobs_keep_python_caches_out_of_the_project(self):
        with tempfile.TemporaryDirectory() as run_dir:
            def env_of(**overrides):
                return agy_runner.build_command(args(r"D:\local project", agy_command=r"C:\tools\agy.exe", **overrides),
                                                run_dir, None)[1]

            env = env_of(sandbox="danger-full-access", context={"write": False, "verification_of": "job-1"})
            self.assertEqual((env["PYTHONDONTWRITEBYTECODE"], env["PYTEST_ADDOPTS"]), ("1", "-p no:cacheprovider"))
            if os.name != "nt":
                self.assertTrue({"PYTHONDONTWRITEBYTECODE", "PYTEST_ADDOPTS"} <= set(env["WSLENV"].split(":")))
            # A writer keeps its caches: it may be meant to produce them.
            self.assertNotEqual(env_of(sandbox="danger-full-access").get("PYTEST_ADDOPTS"), "-p no:cacheprovider")

    def test_unrepresentable_paths_and_sandbox_fail_closed(self):
        with tempfile.TemporaryDirectory() as run_dir:
            for overrides, error in [
                ({"cwd": r"\\server\share"}, "UNC"),
                ({"scope": [r"\\server\share"]}, "UNC"),
                ({"scope": ["one-file"]}, "restricted path scope"),
                ({"writable_roots": ["extra"]}, "extra writable roots"),
                ({"sandbox": "workspace-write"}, "workspace-write"),
            ]:
                with self.subTest(overrides=overrides), self.assertRaisesRegex(ValueError, error):
                    agy_runner.build_command(args(run_dir, **overrides), run_dir, None)

    def test_only_structured_output_becomes_final_message(self):
        adapter = agy_runner.EventAdapter()
        events = list(adapter.events({"event": "result", "conversation_id": " AbC-中文 ",
                                      "result": {"status": "SUCCESS", "response": "ignore",
                                                 "structured_output": {"summary": "中文"}}}))
        self.assertEqual(events[0], {"type": "thread.started", "thread_id": " AbC-中文 "})
        self.assertEqual(json.loads(events[1]["item"]["text"]), {"summary": "中文"})
        self.assertEqual(events[2]["type"], "turn.completed")
        # No structured_output but a prose response: keep the text (downstream marks it
        # schema_invalid with the work preserved) instead of losing it as a bare failure.
        salvaged = list(agy_runner.EventAdapter().events({
            "event": "result", "result": {"status": "SUCCESS", "response": '{"summary":"plaintext"}'},
        }))
        self.assertEqual(salvaged[0]["item"]["text"], '{"summary":"plaintext"}')
        self.assertEqual(salvaged[1]["type"], "turn.completed")
        # Neither structured_output nor a usable response: still a failure.
        missing = list(agy_runner.EventAdapter().events({
            "event": "result", "result": {"status": "SUCCESS", "response": "   "},
        }))
        self.assertEqual(missing[0]["type"], "turn.failed")

    def test_tool_steps_other_than_commands_name_the_tool(self):
        # The runner counts tool starts to tell an infra failure from a run that did something.
        events = list(agy_runner.EventAdapter().events({"event": "step_update", "step_update": {
            "step_type": "tool", "tool_name": "view_file", "step_index": 3, "state": "ACTIVE"}}))
        self.assertEqual(events, [{"type": "agy.progress", "event": "step_update", "tool": "view_file"}])

    def test_edit_file_records_only_a_successful_completion_with_a_target(self):
        adapter = agy_runner.EventAdapter()
        for index, outcome in enumerate(("success", "active_path", "missing", "failed")):
            with self.subTest(outcome=outcome):
                params = {"Path": r"D:\job\report.md"}
                step = {"step_type": "tool", "step_index": index, "tool_name": "edit_file", "state": "ACTIVE",
                        "tool_info": {"parameters": {} if outcome == "missing" else params}}
                event = {"event": "step_update", "step_update": step}
                self.assertEqual(list(adapter.events(event))[0]["type"], "agy.progress")
                step["state"] = "DONE"
                if outcome == "active_path":
                    step["tool_info"] = {}
                if outcome == "failed":
                    step["error"] = {"message": "edit failed"}
                done, = adapter.events(event)
                if outcome in ("failed", "missing"):
                    self.assertEqual(done["type"], "agy.progress")
                else:
                    self.assertEqual(done.get("item"), {"type": "file_change", "changes": [
                        {"path": params["Path"], "kind": "modified"}]})

    def test_structured_permission_denial_is_terminal(self):
        adapter = agy_runner.EventAdapter()
        denied = list(adapter.events({"event": "step_update", "step_update": {
            "step_type": "tool", "error": {"code": "PERMISSION_DENIED", "message": "Shell was blocked"},
        }}))
        self.assertEqual(denied, [{"type": "turn.failed", "error": {
            "message": "agy permission denied: Shell was blocked",
        }}])
        self.assertEqual(list(adapter.events({"event": "result", "result": {"status": "SUCCESS"}})), [])

    @unittest.skipIf(os.name == "nt", "exercises the Linux fake executable path")
    def test_cli_flag_error_is_reported_instead_of_usage_tail(self):
        with tempfile.TemporaryDirectory() as run_dir:
            fake = Path(run_dir) / "fake-agy"
            fake.write_text("#!/bin/sh\nprintf '%s\\n' 'flag provided but not defined: -json-schema' 'Usage: agy' >&2\nexit 2\n")
            fake.chmod(0o700)
            command, env = agy_runner.build_command(args(run_dir, agy_command=fake), run_dir, None)
            child = subprocess.run(command, env=env, input=b"example", capture_output=True, timeout=5)
            self.assertEqual(child.returncode, 2)
            self.assertEqual(json.loads(child.stdout)["error"],
                             "agy rejected a CLI argument: flag provided but not defined: -json-schema")

    @unittest.skipIf(os.name == "nt", "exercises the Linux fake executable path")
    def test_plan_mode_notice_does_not_replace_the_exit_failure(self):
        with tempfile.TemporaryDirectory() as run_dir:
            fake = Path(run_dir) / "fake-agy"
            fake.write_text("#!/bin/sh\nprintf '%s\\n' 'warning: --mode plan has no effect while slash command expansion "
                            "is disabled.' >&2\nexit 1\n")
            fake.chmod(0o700)
            command, env = agy_runner.build_command(args(run_dir, agy_command=fake), run_dir, None)
            self.assertEqual(command[command.index("--mode") + 1], "plan")
            child = subprocess.run(command, env=env, input=b"example", capture_output=True, timeout=5)
            self.assertEqual(child.returncode, 1)
            self.assertEqual(json.loads(child.stdout)["error"], "agy process exited with code 1")

    @unittest.skipIf(os.name == "nt", "exercises the Linux fake executable path")
    def test_linux_fake_preserves_prompt_and_overrides_success_on_stderr_denial(self):
        with tempfile.TemporaryDirectory() as run_dir:
            fake = Path(run_dir) / "fake-agy"
            fake.write_text(
                "#!/usr/bin/env python3\n"
                "import json, sys\n"
                "prompt = json.load(sys.stdin)['message']['content']\n"
                "assert prompt == 'first line\\n中文'\n"
                "print(json.dumps({'event':'result', 'conversation_id':'exact-ID', "
                "'result':{'status':'SUCCESS', 'structured_output':{'summary':'report'}}}))\n"
                "print('Tool requires user approval', file=sys.stderr)\n",
                encoding="utf-8",
            )
            fake.chmod(0o700)
            command, env = agy_runner.build_command(args(run_dir, agy_command=fake), run_dir, None)
            child = subprocess.run(command, env=env, cwd=run_dir, input="first line\n中文".encode(),
                                   capture_output=True, timeout=5, check=True)
            adapter = agy_runner.EventAdapter()
            events = [event for raw in child.stdout.splitlines() for event in adapter.events(json.loads(raw))]
            self.assertEqual([event["type"] for event in events], ["thread.started", "turn.failed"])
            self.assertEqual(events[0]["thread_id"], "exact-ID")
            self.assertIn("agy permission denied", events[1]["error"]["message"])
            self.assertTrue(agy_runner.cancel(run_dir))


class WindowsCancelTests(unittest.TestCase):
    JOB = "a" * 32

    def test_private_launch_transfers_values_only_in_supervisor_stdin(self):
        values = {"DSH_SECRET_EXAMPLE": "fake-value-例"}
        script = (
            "import base64,json,os,sys\n"
            "spec = json.loads(sys.stdin.readline())\n"
            "value = spec['secrets']['DSH_SECRET_EXAMPLE']\n"
            "assert 'DSH_SECRET_EXAMPLE' not in os.environ\n"
            "assert value.encode() not in base64.b64decode(spec['prompt'])\n"
            "assert value not in spec['arguments']\n"
            "print('AGY_JOB_READY', flush=True)\n"
            "assert sys.stdin.readline().strip() == 'GO'\n"
            "print('ready')\n")
        with tempfile.TemporaryDirectory() as folder:
            command, env = agy_runner.build_command(
                args(r"C:\work", agy_command=r"C:\fake.exe", _secret_env=values), folder, None)
            self.assertNotIn(values["DSH_SECRET_EXAMPLE"], " ".join(command))
            with mock.patch.dict(os.environ, {**env, **values}), \
                    mock.patch.object(agy_runner, "_powershell", return_value=[sys.executable, "-c", script]):
                child, finished = agy_runner._windows_launch(Path(folder), self.JOB, ".", "agy.exe", [], b"prompt")
                with child.stdout, child.stderr:
                    output = child.stdout.read()
                    err = child.stderr.read()
                finished.set()
                self.assertEqual(child.wait(timeout=10), 0, err)
                self.assertEqual(output.strip(), b"ready")

    @unittest.skipUnless(Path(agy_runner._powershell()[0]).is_file(), "Windows PowerShell and NTFS ACLs")
    def test_windows_supervisor_injects_private_files_and_cleanup_removes_them(self):
        values = {"DSH_SECRET_EXAMPLE": "synthetic-中文 + /=\"\nlast line"}
        script = r"""
            $ErrorActionPreference = 'Stop'
            $file = $env:DSH_SECRET_FILE_EXAMPLE
            $dir = $env:DSH_SECRET_DIR
            $value = $env:DSH_SECRET_EXAMPLE
            $stream = [IO.StreamReader]::new([Console]::OpenStandardInput(), [Text.Encoding]::UTF8)
            $prompt = (ConvertFrom-Json ($stream.ReadLine())).message.content
            if (!$value -or [IO.File]::ReadAllText($file) -cne $value) {exit 11}
            if (!$prompt.Contains($file) -or $prompt.Contains($value)) {exit 12}
            if ([Environment]::CommandLine.Contains($value)) {exit 13}
            if (!(Get-Item $file).IsReadOnly) {exit 14}
            $acl = [IO.Directory]::GetAccessControl($dir)
            $user = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
            $rules = $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])
            if (!$acl.AreAccessRulesProtected -or $rules.Count -ne 1 -or $rules[0].IdentityReference.Value -ne $user) {exit 15}
            [Console]::WriteLine('private')
        """
        # Windows hard links require the fixture to share the supervisor's secret volume.
        local_temp = Path(os.environ["LOCALAPPDATA"]) / "Temp" if os.name == "nt" else None
        with tempfile.TemporaryDirectory(dir=local_temp) as folder:
            job = Path(folder).name
            if os.name == "nt":
                local = Path(os.environ["LOCALAPPDATA"])
                cwd = folder
            else:
                location = subprocess.check_output([agy_runner._powershell()[0], "-NoProfile", "-Command",
                    "[Environment]::GetFolderPath('LocalApplicationData')"], timeout=10).decode().strip()
                local = Path(subprocess.check_output(["wslpath", location], text=True).strip())
                cwd = location
            root = local / "Temp" / "dsh-conductor-secrets" / job
            prompt = json.dumps({"message": {"content": "run"}}).encode()
            try:
                with mock.patch.dict(os.environ, {**values, "DSH_AGY_SECRET_NAMES": "DSH_SECRET_EXAMPLE"}):
                    child, finished = agy_runner._windows_launch(
                        Path(folder), agy_runner.uuid.uuid4().hex, cwd, agy_runner.POWERSHELL,
                        ["-NoProfile", "-NonInteractive", "-Command", script], prompt)
                    with child.stdout, child.stderr:
                        code = child.wait(timeout=15)
                        finished.set()
                        self.assertEqual(code, 0, child.stderr.read())
                        self.assertEqual(child.stdout.read().strip(), b"private")
                self.assertEqual((root / "DSH_SECRET_EXAMPLE").read_bytes(), values["DSH_SECRET_EXAMPLE"].encode())
                if os.name == "nt":
                    # A replacement hard link must never cause cleanup to overwrite the other path.
                    original = Path(folder) / "unrelated"
                    original.write_bytes(b"keep")
                    link = root / "DSH_SECRET_LINK"
                    os.link(original, link)
                    try:
                        with self.assertRaises(OSError):
                            agy_runner.cleanup_secrets(job)
                        self.assertEqual(original.read_bytes(), b"keep")
                    finally:
                        link.unlink(missing_ok=True)
            finally:
                agy_runner.cleanup_secrets(job)
            self.assertFalse(root.exists())

    def records(self, run_dir, go):
        (Path(run_dir) / agy_runner.JOB_RECORD).write_text(self.JOB)
        if go is not None:
            (Path(run_dir) / agy_runner.GO_RECORD).write_text(go)

    def test_windows_cleanup_record_does_not_suppress_exit_125(self):
        child = SimpleNamespace(stdout=io.BytesIO(), stderr=io.BytesIO(), wait=lambda: 125)
        with tempfile.TemporaryDirectory() as directory, \
                mock.patch.object(agy_runner, "_windows_launch", return_value=(child, threading.Event())), \
                mock.patch.object(agy_runner.signal, "signal"), \
                mock.patch.object(sys, "stdin", SimpleNamespace(buffer=io.BytesIO(b"prompt"))), \
                mock.patch.object(agy_runner, "_emit") as emit:
            run_dir = Path(directory)
            self.records(run_dir, self.JOB)
            agy_runner.mark_cancelled(run_dir)
            self.assertEqual(agy_runner._launch(run_dir, self.JOB, directory, "agy.exe", []), 125)
            emit.assert_called_once_with({"event": "error", "error": "agy process exited with code 125",
                                          "conversation_id": None})

    def test_cancel_needs_no_windows_call_when_go_was_never_sent(self):
        # 27d0ea/f2db1b: the supervisor never started, and each Windows call failed the same way for two hours.
        with tempfile.TemporaryDirectory() as run_dir, \
                mock.patch.object(agy_runner.subprocess, "run", side_effect=OSError("interop down")) as run:
            self.records(run_dir, "")
            self.assertTrue(agy_runner.cancel(run_dir))
            run.assert_not_called()
            self.assertEqual((Path(run_dir) / agy_runner.CANCEL_RECORD).read_text(), self.JOB)

    def test_cancel_still_verifies_a_job_that_may_have_started(self):
        for go in (self.JOB, None):  # GO sent, or a job launched before the GO record existed
            with self.subTest(go=go), tempfile.TemporaryDirectory() as run_dir:
                self.records(run_dir, go)
                with mock.patch.object(agy_runner.subprocess, "run", side_effect=OSError("interop down")):
                    self.assertFalse(agy_runner.cancel(run_dir))
                stopped = SimpleNamespace(returncode=0, stdout=b"AGY_JOB_STOPPED\r\n")
                with mock.patch.object(agy_runner.subprocess, "run", return_value=stopped) as run:
                    self.assertTrue(agy_runner.cancel(run_dir))
                    run.assert_called_once()

    def launch(self, run_dir, cancelled):
        # Stands in for agy_process.ps1: read the spec, report READY, then echo whatever control line comes next.
        script = ("import sys\nsys.stdin.readline()\nprint('AGY_JOB_READY', flush=True)\n"
                  "print(repr(sys.stdin.readline()), file=sys.stderr, flush=True)\n")
        self.records(run_dir, "")
        if cancelled:
            (Path(run_dir) / agy_runner.CANCEL_RECORD).write_text(self.JOB)
        with mock.patch.object(agy_runner, "_powershell", return_value=[sys.executable, "-c", script]):
            process, finished = agy_runner._windows_launch(Path(run_dir), self.JOB, ".", "agy.exe", [], b"prompt")
        with process.stdout, process.stderr:
            err = process.stderr.read()
        finished.set()
        process.wait(timeout=10)
        return err.decode().strip(), (Path(run_dir) / agy_runner.GO_RECORD).read_text()

    def test_launch_publishes_go_before_sending_it(self):
        with tempfile.TemporaryDirectory() as run_dir:
            self.assertEqual(self.launch(run_dir, cancelled=False), ("'GO\\n'", self.JOB))

    def test_a_cancelled_launch_never_sends_go(self):
        with tempfile.TemporaryDirectory() as run_dir:
            self.assertEqual(self.launch(run_dir, cancelled=True), ("''", self.JOB))

    def test_windows_job_started_tracks_go_record(self):
        with tempfile.TemporaryDirectory() as run_dir:
            # No JOB_RECORD at all -> never started.
            self.assertFalse(agy_runner.windows_job_started(run_dir))
            # JOB_RECORD with empty GO_RECORD -> GO was never sent.
            self.records(run_dir, "")
            self.assertFalse(agy_runner.windows_job_started(run_dir))
            # GO_RECORD populated -> may have started.
            self.records(run_dir, self.JOB)
            self.assertTrue(agy_runner.windows_job_started(run_dir))
            # Legacy JOB_RECORD without GO_RECORD -> fail-safe, treat as may have started.
            (Path(run_dir) / agy_runner.GO_RECORD).unlink()
            self.assertTrue(agy_runner.windows_job_started(run_dir))
            # Corrupt JOB_RECORD -> fail-safe, treat as may have started.
            (Path(run_dir) / agy_runner.JOB_RECORD).write_text("not-a-job-id")
            self.assertTrue(agy_runner.windows_job_started(run_dir))


if __name__ == "__main__":
    unittest.main()
