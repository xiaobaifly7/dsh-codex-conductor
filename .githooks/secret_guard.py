#!/usr/bin/env python3
"""Zero-secret & large-file Git guard for TGArtex Core (pre-commit & pre-push).

Fail-closed check that blocks:
  1. Forbidden runtime/secret filenames & extensions (.env, .local-keys/, *.db, *.key, *.pem, *.tgstate.enc, etc.)
  2. Oversized files (>25 MB, prevents accidental binary commits)
  3. High-confidence live secret tokens/private keys outside unit-test fixtures & scanner regex definitions.

Never prints raw secret values to stdout/stderr.
"""
from __future__ import annotations

import argparse
import hashlib
import os
import re
import subprocess
import sys
from pathlib import Path
from typing import Dict, Iterable, List, Set, Tuple

MAX_BLOB_BYTES = 25 * 1024 * 1024  # 25 MB hard ceiling

FORBIDDEN_EXACT_NAMES = {
    ".env",
    ".env.local",
    ".env.production",
    ".env.staging",
    "id_rsa",
    "id_ed25519",
    "id_ecdsa",
}

FORBIDDEN_EXTS = {
    ".db",
    ".sqlite",
    ".sqlite3",
    ".wal",
    ".shm",
    ".key",
    ".pem",
    ".p12",
    ".pfx",
    ".jks",
}

FORBIDDEN_SUFFIXES = (
    ".tgstate.enc",
    ".db-wal",
    ".db-shm",
)

FORBIDDEN_DIR_SEGMENTS = {
    ".local-keys",
    "node_modules",
    ".vitest",
}

# Files intentionally containing synthetic regex/masking definitions (source scanners, not tests).
SCANNER_OR_FIXTURE_PATHS = {
    "internal/app/cloud_surface_recon.go",
    "internal/app/mobile_static_recon.go",
    "internal/evalbench/scenarios_v106.go",
    "internal/evalbench/scenarios_v108.go",
    "internal/recon/secrets.go",
    "internal/app/js_secret_scan.go",
    "internal/knowledge/secret_gate.go",
    ".githooks/secret_guard.py",
}

# SHA-256 digests of specific pre-existing synthetic vectors in immutable test fixtures.
# Storing hashes avoids embedding token-like literals while still blocking any newly added
# real credentials even inside test files.
LEGACY_TEST_FIXTURE_HASHES: Dict[str, Set[str]] = {
    "internal/app/oss_defensive_tools_test.go": {
        "f65a0f6a144a67953d0276e65de5ca5f3fbde5299d8be935b72d0cae2e7674a4",
        "eb2546a9ddae586d89232ca31ddd59adc155b301d010ef2445d3827a70367717",
        "88c1224a288112cfce0ebc2ba2889b2960db8897eae2212eb8067c47b7eddc84",
    },
    "internal/app/cloud_surface_recon_test.go": {
        "2760043a256fdc1983a30286eb790331370563033fb44b4b31b57f8a28eabce4",
    },
    "internal/app/vuln_stage7_test.go": {
        "e6de5f3491965c43575789a5c7689757262afd8de7a0d9bf0a75b42bdfeb2cdb",
    },
    "internal/kernelruntime/verify_audit_test.go": {
        "8db281769262eb7a9f138e179a45b8336b60b7d44ecf97b77872345195c862d9",
    },
    "internal/multiagent/kernel_stream_guard_test.go": {
        "159d9cf564937951f201d04d30462141612d5e161efa2d2ef01c9dc314ca4615",
    },
    "third_party/kernel-lab/cmd/bench/main.go": {
        "482bc7eaf2dddcdc7c8dc16c182010ec73c5dd6533d2badf531a507becfe763a",
        "3021d90eb9437b2d8f30e8363695c4418b5e5f1870801b5c317e9398ee0f572d",
    },
}

# Known binary extensions skipped from text regex scanning.
KNOWN_BINARY_EXTS = {
    ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".bmp", ".tiff",
    ".pdf", ".zip", ".gz", ".tgz", ".tar", ".bz2", ".xz", ".7z", ".rar",
    ".woff", ".woff2", ".ttf", ".otf", ".eot",
    ".mp3", ".mp4", ".wav", ".avi", ".mov", ".mkv", ".webm",
    ".pyc", ".pyo", ".so", ".dll", ".dylib", ".exe", ".bin", ".o", ".a",
    ".class", ".wasm", ".jar", ".apk", ".ipa",
}

# Text/config/source extensions that must never be bypassed by a stray NUL byte.
ALWAYS_TEXT_EXTS = {
    ".env", ".yml", ".yaml", ".py", ".go", ".sh", ".bash", ".zsh",
    ".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs", ".json", ".jsonl",
    ".md", ".txt", ".toml", ".ini", ".cfg", ".conf", ".service", ".timer",
    ".socket", ".xml", ".html", ".css", ".scss", ".sql", ".proto",
    ".tf", ".tfvars", ".hcl", ".properties", ".csv", ".tsv",
}

TEST_PLACEHOLDER_MARKERS = (
    "example",
    "dummy",
    "fake",
    "mock",
    "placeholder",
    "test_key",
    "test-key",
    "testkey",
    "redacted",
    "sample",
    "should-never-leak",
    "plaintext-value",
    "super-secret",
    "secret-key",
    "secret-value",
    "repocredential",
    "githubsecrettoken",
    "akiaiosfodnn7",
    "000000",
    "111111",
    "1234567890",
    "9876543210",
    "abcdef",
)

_SYNTHETIC_AWS_REPEAT_RE = re.compile(rb"^AKIA(?:([0-9])\1){8}$")
_PEM_B64_LINE_RE = re.compile(r"^[A-Za-z0-9+/=]{20,}$")

SECRET_PATTERNS: Dict[str, re.Pattern[bytes]] = {
    "PRIVATE_KEY_HEADER": re.compile(rb"-----BEGIN (?:RSA |OPENSSH |EC |DSA |ENCRYPTED )?PRIVATE KEY-----"),
    "API_KEY_SK": re.compile(rb"\bsk-(?:proj-|live-|ant-)?[A-Za-z0-9_-]{24,}\b"),
    "GITHUB_TOKEN": re.compile(rb"\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b"),
    "AWS_ACCESS_KEY": re.compile(rb"\bAKIA[0-9A-Z]{16}\b"),
    "TELEGRAM_BOT_TOKEN": re.compile(rb"\b[0-9]{8,10}:AA[A-Za-z0-9_-]{33}\b"),
}


def _is_scanner_path(rel_path: str) -> bool:
    norm = rel_path.replace("\\", "/")
    return norm in SCANNER_OR_FIXTURE_PATHS


def _is_test_path(rel_path: str) -> bool:
    norm = rel_path.replace("\\", "/")
    base = norm.rsplit("/", 1)[-1]
    if base.endswith("_test.go") or base.endswith(".test.mjs") or base.endswith(".test.js"):
        return True
    if base.startswith("test_") and base.endswith(".py"):
        return True
    if "/tests/" in norm or "/testdata/" in norm or norm.startswith("tests/") or norm.startswith("testdata/"):
        return True
    return False


def _is_test_or_scanner_path(rel_path: str) -> bool:
    return _is_scanner_path(rel_path) or _is_test_path(rel_path)


def _is_binary_payload(rel_path: str, data: bytes) -> bool:
    if not data:
        return False
    norm = rel_path.replace("\\", "/")
    base_lower = norm.rsplit("/", 1)[-1].lower()
    _, ext = os.path.splitext(base_lower)
    if ext in KNOWN_BINARY_EXTS:
        return True
    # Never let a stray NUL byte evade scanning for known text/config/code files.
    if ext in ALWAYS_TEXT_EXTS or base_lower.startswith(".env") or base_lower in {"dockerfile", "makefile"}:
        return False
    sample = data[:8192]
    nul_count = sample.count(b"\x00")
    if nul_count == 0:
        return False
    # Count non-printable control bytes (excluding common whitespace \t\n\v\f\r).
    ctrl = sum(1 for b in sample if (b < 32 and b not in (9, 10, 11, 12, 13)) or b == 127)
    ratio = ctrl / len(sample)
    return ratio > 0.10 or (nul_count > 8 and ratio > 0.05)


def _is_synthetic_pem_in_test(data: bytes, end_pos: int) -> bool:
    tail = data[end_pos : end_pos + 512].decode("utf-8", "replace")
    # Handle Go/Python escaped newline literals inside string test fixtures.
    tail = tail.replace("\\r\\n", "\n").replace("\\n", "\n")
    end_idx = tail.find("-----END ")
    if end_idx != -1:
        tail = tail[:end_idx]
    lines = [ln.strip() for ln in tail.splitlines()]
    b64_chars = 0
    for ln in lines:
        if not ln:
            continue
        low = ln.lower()
        if any(m in low for m in ("secretkey", "dummy", "example", "fake", "placeholder", "broken", "abc123", "...")):
            return True
        if _PEM_B64_LINE_RE.match(ln):
            b64_chars += len(ln)
        else:
            break
    # Real RSA/EC/OpenSSH private keys carry a substantial contiguous base64 body.
    return b64_chars < 64


def _is_allowed_test_match(rel_path: str, rule: str, match_bytes: bytes, data: bytes, end_pos: int) -> bool:
    norm = rel_path.replace("\\", "/")
    if rule == "PRIVATE_KEY_HEADER":
        return _is_synthetic_pem_in_test(data, end_pos)
    digest = hashlib.sha256(match_bytes).hexdigest()
    if digest in LEGACY_TEST_FIXTURE_HASHES.get(norm, ()):
        return True
    if rule == "AWS_ACCESS_KEY" and _SYNTHETIC_AWS_REPEAT_RE.match(match_bytes):
        return True
    low = match_bytes.decode("utf-8", "ignore").lower()
    if any(marker in low for marker in TEST_PLACEHOLDER_MARKERS):
        return True
    return False


def _check_path_forbidden(rel_path: str) -> str | None:
    norm = rel_path.replace("\\", "/")
    parts = norm.split("/")
    base = parts[-1]
    base_lower = base.lower()

    if base_lower in FORBIDDEN_EXACT_NAMES:
        return f"FORBIDDEN_FILE ({base})"
    if base_lower.startswith(".env.") and base_lower != ".env.example":
        return f"FORBIDDEN_ENV_FILE ({base})"
    for seg in parts[:-1]:
        if seg in FORBIDDEN_DIR_SEGMENTS:
            return f"FORBIDDEN_DIR ({seg}/)"
    for suf in FORBIDDEN_SUFFIXES:
        if base_lower.endswith(suf):
            return f"FORBIDDEN_SUFFIX ({suf})"
    _, ext = os.path.splitext(base_lower)
    if ext in FORBIDDEN_EXTS:
        return f"FORBIDDEN_EXT ({ext})"
    return None


def _check_blob(rel_path: str, data: bytes) -> List[str]:
    issues: List[str] = []
    f_err = _check_path_forbidden(rel_path)
    if f_err:
        issues.append(f"{f_err}: {rel_path}")
    if len(data) > MAX_BLOB_BYTES:
        mb = len(data) / (1024 * 1024)
        issues.append(f"OVERSIZED_FILE ({mb:.1f} MB > 25 MB): {rel_path}")
    if _is_scanner_path(rel_path):
        return issues
    if _is_binary_payload(rel_path, data):
        return issues
    is_test = _is_test_path(rel_path)
    norm_path = rel_path.replace("\\", "/")
    legacy_hashes = LEGACY_TEST_FIXTURE_HASHES.get(norm_path, ())
    for rule, rx in SECRET_PATTERNS.items():
        for m in rx.finditer(data):
            if is_test and _is_allowed_test_match(rel_path, rule, m.group(0), data, m.end()):
                continue
            if legacy_hashes and hashlib.sha256(m.group(0)).hexdigest() in legacy_hashes:
                if rule != "PRIVATE_KEY_HEADER" or _is_synthetic_pem_in_test(data, m.end()):
                    continue
            issues.append(f"SECRET_PATTERN ({rule}): {rel_path}")
            break
    return issues


def _git_bytes(args: List[str]) -> bytes:
    p = subprocess.run(["git", *args], capture_output=True)
    if p.returncode != 0:
        raise RuntimeError(p.stderr.decode("utf-8", "replace"))
    return p.stdout


def scan_staged() -> List[str]:
    out = _git_bytes(["diff", "--cached", "--name-only", "--diff-filter=ACMR", "-z"])
    paths = [p.decode("utf-8", "replace") for p in out.split(b"\x00") if p]
    issues: List[str] = []
    for rel in paths:
        # Read staged blob content directly from index (:path)
        blob = _git_bytes(["show", f":{rel}"])
        issues.extend(_check_blob(rel, blob))
    return issues


def _is_zero_sha(sha: str) -> bool:
    return bool(sha) and all(ch == "0" for ch in sha)


def _rev_list_args_from_pre_push_stdin(stdin_lines: Iterable[str] | None = None) -> List[List[str]]:
    if stdin_lines is None:
        if sys.stdin.isatty():
            return [["rev-list", "--objects", "HEAD", "--not", "--remotes"]]
        raw_lines = sys.stdin.read().splitlines()
    else:
        raw_lines = list(stdin_lines)

    non_empty = [ln.strip() for ln in raw_lines if ln.strip()]
    if not non_empty:
        return [["rev-list", "--objects", "HEAD", "--not", "--remotes"]]

    commands: List[List[str]] = []
    for line in non_empty:
        parts = line.split()
        if len(parts) < 4:
            raise RuntimeError(f"Invalid git pre-push stdin line: {line!r}")
        _local_ref, local_sha, _remote_ref, remote_sha = parts[:4]
        if _is_zero_sha(local_sha):
            # Remote ref deletion; no objects pushed.
            continue
        if _is_zero_sha(remote_sha):
            commands.append(["rev-list", "--objects", local_sha, "--not", "--remotes"])
        else:
            commands.append(["rev-list", "--objects", local_sha, "--not", remote_sha])
    return commands


def scan_push(stdin_lines: Iterable[str] | None = None) -> List[str]:
    rev_commands = _rev_list_args_from_pre_push_stdin(stdin_lines)
    if not rev_commands:
        return []
    seen: Dict[str, str] = {}
    for rev_args in rev_commands:
        p = subprocess.run(["git", *rev_args], capture_output=True, text=True, encoding="utf-8", errors="replace")
        if p.returncode != 0:
            raise RuntimeError(
                f"git {' '.join(rev_args)} failed (rc={p.returncode}): {p.stderr.strip()}"
            )
        for line in p.stdout.splitlines():
            parts = line.split(" ", 1)
            if len(parts) == 2 and parts[0] not in seen:
                seen[parts[0]] = parts[1]
    if not seen:
        return []
    issues: List[str] = []
    shas = list(seen.keys())
    for i in range(0, len(shas), 200):
        batch = shas[i : i + 200]
        cp = subprocess.run(
            ["git", "cat-file", "--batch"],
            input=("\n".join(batch) + "\n").encode("ascii"),
            capture_output=True,
        )
        if cp.returncode != 0:
            raise RuntimeError(
                f"git cat-file --batch failed (rc={cp.returncode}): "
                f"{cp.stderr.decode('utf-8', 'replace').strip()}"
            )
        buf = cp.stdout
        pos = 0
        while pos < len(buf):
            nl = buf.find(b"\n", pos)
            if nl < 0:
                break
            hdr = buf[pos:nl].decode("ascii", "replace").split()
            pos = nl + 1
            if len(hdr) < 3 or hdr[1] == "missing":
                continue
            sha, otype, sz = hdr[0], hdr[1], int(hdr[2])
            data = buf[pos : pos + sz]
            pos += sz + 1
            if otype != "blob":
                continue
            rel = seen.get(sha, "")
            if rel:
                issues.extend(_check_blob(rel, data))
    return sorted(set(issues))


def scan_repo(root: Path | None = None) -> List[str]:
    base = (root or Path.cwd()).resolve()
    issues: List[str] = []
    tracked_rels: List[str] | None = None
    try:
        cp = subprocess.run(
            ["git", "-C", str(base), "ls-files", "-z"],
            capture_output=True,
        )
        if cp.returncode == 0:
            tracked_rels = [
                part.decode("utf-8", "replace")
                for part in cp.stdout.split(b"\x00")
                if part
            ]
    except OSError:
        tracked_rels = None

    if tracked_rels is not None:
        for rel in sorted(tracked_rels):
            p = base / rel
            if p.is_symlink() or not p.is_file():
                continue
            try:
                data = p.read_bytes()
            except OSError:
                continue
            issues.extend(_check_blob(rel.replace("\\", "/"), data))
        return sorted(set(issues))

    for dirpath, dirnames, filenames in os.walk(base):
        dirnames[:] = sorted(d for d in dirnames if d != ".git")
        for fn in sorted(filenames):
            p = Path(dirpath) / fn
            if p.is_symlink() or not p.is_file():
                continue
            rel = p.relative_to(base).as_posix()
            try:
                data = p.read_bytes()
            except OSError:
                continue
            issues.extend(_check_blob(rel, data))
    return sorted(set(issues))


def main() -> int:
    ap = argparse.ArgumentParser(description="TGArtex Core Git zero-secret guard")
    ap.add_argument("--mode", choices=("staged", "push", "repo"), required=True)
    args = ap.parse_args()
    if args.mode == "staged":
        issues = scan_staged()
    elif args.mode == "push":
        issues = scan_push()
    else:
        issues = scan_repo()
    if issues:
        print(f"[tgartex-secret-guard] BLOCKED ({args.mode}): {len(issues)} issue(s) found:", file=sys.stderr)
        for item in issues[:40]:
            print(f"  - {item}", file=sys.stderr)
        print("Fix/remove the sensitive or oversized file(s) before committing/pushing.", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
