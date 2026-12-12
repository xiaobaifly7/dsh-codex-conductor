#!/usr/bin/env python3
"""Fixed-definition CLI statistics and historical backfill for dsh-codex-conductor.

===============================================================================
指标口径定义 (Metric Definitions)
===============================================================================
1. 时间基准与归桶 (Time Base & Bucketing)
   - 原始时间戳均为 UTC Unix epoch 秒；所有小时桶 `[HH:00, HH+1:00)` 与日桶
     `[00:00, 24:00)` 均按本机时区（如 UTC+8）切分。
   - 终态单归属窗口与归桶以 `finished_at` 为准；并发计算按区间 `[started_at, finished_at]`
     （在途）与 `[first_running_at, finished_at]`（执行）在窗口 `[W_start, W_end]` 内截断。

2. 单据分类 (Job Classification)
   - `verify`（核验单）：`verification_of` 非空且 `write is False`。
   - `exec`（执行单）：其余 `jobs/` 任务（明细可进一步分为 `exec_write` 与 `exec_readonly`）。
   - `runs/` 目录的临时同步调用不计入派单台账。
   - 同一 `job_id` 在台账中若同时存在 `source="live"` 与 `source="backfill"`，优先采用 `live`；
     同源多条取最后一条。

3. 分位数与小样本提示 (Quantiles & Small-Sample Warning)
   - 统一采用 Hyndman & Fan Type 7 连续线性插值分位数：`idx = p * (n - 1)`。
   - 任意分组样本数 `n < 10` 时，在报表中标注 `*` 提示 p90 波动较大。

4. 耗时双口径 (Wall vs Pure-Execution Duration)
   - `wall_duration_s`（端到端耗时）：`max(0, finished_at - started_at)`，缺时间戳时回退 `runner_duration_s`。
   - `exec_duration_s`（纯执行耗时）：`max(0, wall_duration_s - lock_wait_s - engine_wait_s - retry_wait_s)`，
     仅当存在 `events.jsonl` 阶段记录时计算，缓存回填单留空（`None`）不编造。
   - 分组耗时主口径取 `status == "completed"` 终态单（避免秒挂失败与超时单失真），
     同时在附列/JSON 中保留全部终态单口径。

5. 吞吐 (Throughput)
   - 有效吞吐：`status == "completed"` 的单数（分 `exec`、`verify`、合计）。
   - 总终态吞吐：全部终态单数（含 `failed`、`cancelled`）。
   - 小时表分母固定 1 小时；日表/窗口总览同时给总完成单数与「活跃小时均值」
     （分母 = 窗口内至少有 1 单完成或活跃的小时数，避免夜间空闲稀释）。

6. 排队等待 (Queueing: lock_wait / engine_wait / retry_wait)
   - 阶段时长从 `events.jsonl` 的 `runner.phase` 序列计算：每段 `t_{i+1} - t_i` 归入 `phase_i`
     （末段到 `finished_at`）。
   - 触发率分母 = 窗口内具备阶段时长数据的终态单数（回填缺事件单不计入分母，并显式标注覆盖数）；
     触发率分子 = 对应 `wait_s > 0` 的单数；p50/p90 仅在 `wait_s > 0` 子集上计算。

7. 失败与重试损耗 (Failures & Retry Overhead)
   - 最终失败分布：仅统计 `status == "failed"`，按 `effective_error_kind = error_kind or last_error_kind or "unknown"`
     分组，并按 `infra_failure`（True/False）拆分。
   - 失败率同时给两个分母：全部终态单、不含 `cancelled` 的终态单。
   - 中途重试/换号损耗：`attempts > 1` 或 `account_switches > 0` 的终态单占比。

8. 并发 (Concurrency: Overall & Per-Session)
   - 对窗口 `[W_start, W_end]` 内每张单截断其区间 `[max(s, W_start), min(e, W_end)]`。
   - 峰值并发（peak）：扫描线最大同时活跃数。
   - 活跃平均并发（active_avg）：`sum(截断时长) / 并集活跃时长`（纯串行 = 1.00，并行 > 1.00）。
   - 窗口平均并发（window_avg）：`sum(截断时长) / (W_end - W_start)`（当窗口时长明确时同时提供）。
   - 同时计算「在途并发」（`[started_at, finished_at]`）与「执行并发」（`[first_running_at, finished_at]`）。
   - 核验重叠率：运行区间与同 `owner` 另一 `exec` 单重叠的已完成 `verify` 单 / 该窗口已完成 `verify` 单。

9. 账号分布 (Account Distribution)
   - 键为 `agy_account`（`agy_home` 目录基名；Codex 记为 `codex`），不落盘或输出任何邮箱/凭据。
   - 展示时可选只读 `pool.json` 映射 `id -> alias`。占比分母 = 同引擎窗口内全部终态单。

10. `update_steps`
    - 统计执行端 `events.jsonl` 中 `type="agy.progress", event="step_update", tool="update_steps"`。
    - 样本为具备 `update_steps_events` 的已完成 Gemini 单；有 `step_index` 时同时报去重 `update_steps_calls`。

11. 返工率与自阻率 (Rework Rate & Self-Blocked)
    - 返工链对齐 `closeout.mjs:462-485`：排除 `verify` 与 `infra_failure` 的执行单，按 `(started_at, job_id)`
      升序，沿 `parent_job_id` 或同 `thread_id` 更早单关联（排除在自身 `speculative_on` 中的上游）。
    - 总续接/返工占比 (`rework_job_rate`) = 非链首执行单数 / 非基建失败执行单总数，并拆分为两类：
      * **真返工 (`true_rework_rate`)**：前驱满足以下任一条件：(a) 规划器 `codex_review` 存在
        `needs_changes`；(b) 无 `codex_review` 但前驱对应已完成 `verify` 核验单 `criteria_counts.not_met > 0`；
        (c) 无 `codex_review` 与 `verify` 结论时，前驱自身 `criteria_counts.not_met > 0` 或同链上游被
        `needs_changes` 打回且未被后续 `verified`/`accepted_deviations` 结单。分母 = 非基建失败执行单总数。
      * **非打回续接 (`continuation_rate`)**：前驱经规划器 `codex_review` 结单为 `verified` 或
        `accepted_deviations`（且无 `needs_changes`），或无 `codex_review` 但前驱对应已完成 `verify`
        核验单全过（`not_met == 0` 且 `blocked == 0`）之后的续接单。分母 = 非基建失败执行单总数。
      * 若早期历史记录既无 `codex_review` 也无 `verify`/`not_met`，归入 `unclassified_rework_jobs`。
    - **自阻率 (`self_blocked_rate` / `self_blocked%`)**：判定依据 = 窗口内已完成执行单（`job_kind != "verify"`
      且 `status == "completed"`）中自身报告 `criteria_counts.blocked > 0` 的单数 / 窗口内已完成执行单总数。
    - 平均返工轮次 = `(非基建失败执行单总数 - 链数) / 链数`。
    - 核验打回率 = 首次 review 为 `needs_changes` 的执行单数 / 窗口内有 review 记录的执行单数。

12. 前后对比 (`--compare`)
    - 支持按插件版本（`dispatcher_version` / `dispatcher_revision`）自动分组对比，
      或手动传两个时间段（如 `2026-12-04T08:00..2026-12-04T14:00 2026-12-05T08:00..2026-12-05T14:00`），
      输出基线、目标、差值（target - baseline）与相对变化百分比。
===============================================================================
"""
from __future__ import annotations

import argparse
from collections import Counter, defaultdict
from datetime import datetime, timedelta
import json
import math
import os
from pathlib import Path
import re
import sys
import tempfile
import time

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "runner"))
from codex_runner import usage_delta, usage_thread_id
sys.path.pop(0)

try:
    from rich.console import Console
    from rich.table import Table
    from rich import box
    HAS_RICH = True
except ImportError:
    HAS_RICH = False


METRICS_SCHEMA_V = 1
JOB_ID_RE = re.compile(r"^\d{8}-\d{6}-[0-9a-f]{6}$")
SMALL_SAMPLE_N = 10
TERMINAL_STATUSES = frozenset({"completed", "failed", "cancelled"})
DEFAULT_POOL_CANDIDATES = (
    Path("/mnt/d/software/DeepSeekHarness-ASA/data/user/.dsh/agy-accounts/pool.json"),
    Path(r"D:\software\DeepSeekHarness-ASA\data\user\.dsh\agy-accounts\pool.json"),
)


def default_runner_home() -> Path:
    env_home = os.environ.get("CODEX_RUNNER_HOME")
    if env_home:
        return Path(env_home)
    return Path.home() / ".local" / "state" / "codex-runner"


def account_basename(agy_home) -> str | None:
    if not isinstance(agy_home, str):
        return None
    cleaned = agy_home.strip().rstrip("/\\")
    if not cleaned:
        return None
    parts = re.split(r"[/\\]", cleaned)
    return parts[-1] or None


def quantile_type7(values: list[float], p: float) -> float | None:
    """Hyndman & Fan Type 7 linear interpolation quantile."""
    clean = sorted(float(v) for v in values if v is not None and math.isfinite(float(v)))
    n = len(clean)
    if n == 0:
        return None
    if n == 1:
        return clean[0]
    idx = p * (n - 1)
    lo = int(math.floor(idx))
    hi = int(math.ceil(idx))
    if lo == hi:
        return clean[lo]
    frac = idx - lo
    return clean[lo] + frac * (clean[hi] - clean[lo])


def mean_or_none(values: list[float]) -> float | None:
    clean = [float(v) for v in values if v is not None and math.isfinite(float(v))]
    return sum(clean) / len(clean) if clean else None


def fmt_num(val: float | None, decimals: int = 1, suffix: str = "") -> str:
    if val is None or not math.isfinite(val):
        return "-"
    return f"{val:.{decimals}f}{suffix}"


def fmt_pct(ratio: float | None, decimals: int = 1) -> str:
    if ratio is None or not math.isfinite(ratio):
        return "-"
    return f"{ratio * 100:.{decimals}f}%"


def fmt_n(n: int) -> str:
    return f"{n}*" if 0 < n < SMALL_SAMPLE_N else str(n)


def parse_local_ts(text: str, *, end_of_day: bool = False) -> float:
    """Parse flexible local timestamp formats into Unix epoch seconds."""
    s = text.strip()
    if re.fullmatch(r"\d+(\.\d+)?", s):
        return float(s)
    if re.fullmatch(r"\d{4}-\d{2}-\d{2}", s):
        dt = datetime.strptime(s, "%Y-%m-%d")
        if end_of_day:
            dt = dt + timedelta(days=1)
        return dt.timestamp()
    if re.fullmatch(r"\d{2}-\d{2}", s):
        year = datetime.now().year
        dt = datetime.strptime(f"{year}-{s}", "%Y-%m-%d")
        if end_of_day:
            dt = dt + timedelta(days=1)
        return dt.timestamp()
    norm = s.replace(" ", "T")
    for fmt in ("%Y-%m-%dT%H:%M:%S", "%Y-%m-%dT%H:%M", "%m-%dT%H:%M:%S", "%m-%dT%H:%M"):
        try:
            dt = datetime.strptime(norm, fmt)
            if fmt.startswith("%m-"):
                dt = dt.replace(year=datetime.now().year)
            return dt.timestamp()
        except ValueError:
            continue
    raise ValueError(f"Unsupported time format: {text!r}")


def parse_time_range(spec: str) -> tuple[float, float] | None:
    """Parse 'START..END' or a single day 'YYYY-MM-DD' into (start_ts, end_ts)."""
    if ".." in spec:
        left, right = spec.split("..", 1)
        start = parse_local_ts(left, end_of_day=False)
        end = parse_local_ts(right, end_of_day=bool(re.fullmatch(r"(\d{4}-)?\d{2}-\d{2}", right.strip())))
        if end <= start:
            raise ValueError(f"Time range end must be after start: {spec!r}")
        return start, end
    if re.fullmatch(r"(\d{4}-)?\d{2}-\d{2}", spec.strip()):
        return parse_local_ts(spec, end_of_day=False), parse_local_ts(spec, end_of_day=True)
    return None


def local_hour_key(ts: float) -> str:
    return datetime.fromtimestamp(ts).strftime("%Y-%m-%d %H:00")


def local_day_key(ts: float) -> str:
    return datetime.fromtimestamp(ts).strftime("%Y-%m-%d")


# ---------------------------------------------------------------------------
# Phase timing extraction & Backfill
# ---------------------------------------------------------------------------

def extract_phase_timings(events_path: Path, finished_at: float | None = None) -> dict | None:
    """Parse runner.phase durations, account switches and agy update_steps events from events.jsonl."""
    if not events_path.is_file():
        return None
    phases = []
    update_steps_events = 0
    step_indices = set()
    account_switches = 0
    with open(events_path, "r", encoding="utf-8", errors="replace") as handle:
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
        elif phase == "retry_wait":
            retry_wait_s += dt
        elif phase in ("codex_running", "gemini_running", "codex_reconnecting"):
            running_s += dt
        elif phase in ("finalizing", "cleanup_wait"):
            finalizing_s += dt

    return {
        "first_running_at": first_running_at,
        "lock_wait_s": round(lock_wait_s, 3),
        "engine_wait_s": round(engine_wait_s, 3),
        "retry_wait_s": round(retry_wait_s, 3),
        "running_s": round(running_s, 3),
        "finalizing_s": round(finalizing_s, 3),
        "account_switches": account_switches,
        "update_steps_events": update_steps_events,
        "update_steps_calls": len(step_indices) if step_indices else None,
    }


def _safe_read_json(path: Path):
    try:
        return json.loads(path.read_text(encoding="utf-8", errors="replace"))
    except (OSError, ValueError):
        return None


def _build_record_from_job_dir(job_dir: Path) -> tuple[dict | None, list[dict]]:
    result_file = job_dir / "result.json"
    if not result_file.is_file():
        return None, []
    result = _safe_read_json(result_file)
    if not isinstance(result, dict):
        return None, []
    status = result.get("execution_status") or result.get("status")
    if status not in TERMINAL_STATUSES:
        return None, []

    args_file = job_dir / "args.json"
    task = _safe_read_json(args_file)
    task = task if isinstance(task, dict) else {}

    context = task.get("context") if isinstance(task.get("context"), dict) else None
    if context is None and isinstance(result.get("context"), dict):
        context = result.get("context")
    context = context or {}
    routing = context.get("routing") if isinstance(context.get("routing"), dict) else {}
    continuation = context.get("continuation") if isinstance(context.get("continuation"), dict) else {}
    dispatcher = context.get("dispatcher") if isinstance(context.get("dispatcher"), dict) else {}
    task_opts = result.get("task_options") if isinstance(result.get("task_options"), dict) else {}

    started_at = result.get("started_at") if isinstance(result.get("started_at"), (int, float)) else None
    if started_at is None and args_file.is_file():
        try:
            started_at = args_file.stat().st_mtime
        except OSError:
            started_at = None
    finished_at = result.get("finished_at") if isinstance(result.get("finished_at"), (int, float)) else None
    if finished_at is None:
        try:
            finished_at = result_file.stat().st_mtime
        except OSError:
            finished_at = None

    runner_duration_s = result.get("duration_s") if isinstance(result.get("duration_s"), (int, float)) else None
    if isinstance(started_at, (int, float)) and isinstance(finished_at, (int, float)):
        wall_duration_s = round(max(0.0, float(finished_at) - float(started_at)), 3)
    else:
        wall_duration_s = round(float(runner_duration_s), 3) if runner_duration_s is not None else None

    timings = extract_phase_timings(job_dir / "events.jsonl", finished_at=finished_at)
    if timings is not None and wall_duration_s is not None:
        exec_duration_s = round(
            max(0.0, wall_duration_s - timings["lock_wait_s"] - timings["engine_wait_s"] - timings["retry_wait_s"]),
            3,
        )
    else:
        exec_duration_s = None

    last_error_kind = result.get("last_error_kind")
    error_kind = result.get("error_kind")
    if status == "failed" and not error_kind:
        error_kind = last_error_kind or "unknown"

    engine = task_opts.get("engine") or task.get("engine") or result.get("engine") or "codex"
    model = task_opts.get("model") or task.get("model") or routing.get("model")
    effort = task_opts.get("effort") or task.get("effort")
    service_tier = task_opts.get("service_tier") or task.get("service_tier")
    agy_home = task_opts.get("agy_home") or task.get("agy_home")
    agy_account = account_basename(agy_home)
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
    if skip_file.is_file():
        try:
            raw_skip = json.loads(skip_file.read_text(encoding="utf-8", errors="replace"))
            if isinstance(raw_skip, dict):
                skip_meta = raw_skip
        except (OSError, ValueError):
            pass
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

    job_record = {
        "schema_v": METRICS_SCHEMA_V,
        "job_id": job_dir.name,
        "source": "backfill",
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
        **({"usage_thread_id": result["usage_thread_id"]} if "usage_thread_id" in result else {}),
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
        "exec_duration_s": exec_duration_s,
        "status": status,
        "error_kind": error_kind,
        "last_error_kind": last_error_kind,
        "infra_failure": bool(result.get("infra_failure") is True),
        "attempts": result.get("attempts"),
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
        **({"thread_usage": result["thread_usage"]} if "thread_usage" in result else {}),
    }

    return job_record, _reviews_from_job_dir(job_dir)


def _reviews_from_job_dir(job_dir: Path) -> list[dict]:
    reviews = []
    reviews_data = _safe_read_json(job_dir / "reviews.json")
    if isinstance(reviews_data, dict):
        history = reviews_data.get("history")
        if isinstance(history, list):
            for idx, entry in enumerate(history, start=1):
                if not isinstance(entry, dict) or not entry.get("status"):
                    continue
                reviews.append({
                    "schema_v": METRICS_SCHEMA_V,
                    "job_id": job_dir.name,
                    "source": "backfill",
                    "reviewed_at": entry.get("time") if isinstance(entry.get("time"), (int, float)) else None,
                    "reviewer": entry.get("reviewer"),
                    "status": entry.get("status"),
                    "review_index": idx,
                })
    return reviews


def _build_record_from_listing_cache(cache_file: Path) -> tuple[dict | None, list[dict]]:
    raw = _safe_read_json(cache_file)
    if not isinstance(raw, dict):
        return None, []
    value = raw.get("value")
    changed = raw.get("changed")
    dropped = raw.get("dropped")
    if not isinstance(value, dict):
        return None, []
    details = dict(value)
    if isinstance(changed, dict):
        details.update(changed)
    if isinstance(dropped, list):
        for k in dropped:
            details.pop(k, None)

    job_id = details.get("job_id") or cache_file.stem
    status = details.get("execution_status") or details.get("status")
    if status not in TERMINAL_STATUSES:
        return None, []

    sig_mtimes = {}
    if isinstance(raw.get("signature"), list):
        for row in raw["signature"]:
            if isinstance(row, list) and len(row) >= 3 and isinstance(row[0], str) and isinstance(row[2], (int, float)):
                sig_mtimes[row[0]] = float(row[2])

    started_at = details.get("started_at") if isinstance(details.get("started_at"), (int, float)) else sig_mtimes.get("args.json")
    finished_at = details.get("finished_at") if isinstance(details.get("finished_at"), (int, float)) else sig_mtimes.get("result.json")
    runner_duration_s = details.get("duration_s") if isinstance(details.get("duration_s"), (int, float)) else None
    if isinstance(started_at, (int, float)) and isinstance(finished_at, (int, float)):
        wall_duration_s = round(max(0.0, float(finished_at) - float(started_at)), 3)
    else:
        wall_duration_s = round(float(runner_duration_s), 3) if runner_duration_s is not None else None

    context = details.get("context") if isinstance(details.get("context"), dict) else {}
    routing = context.get("routing") if isinstance(context.get("routing"), dict) else {}
    continuation = context.get("continuation") if isinstance(context.get("continuation"), dict) else {}
    dispatcher = context.get("dispatcher") if isinstance(context.get("dispatcher"), dict) else {}
    task_opts = details.get("task_options") if isinstance(details.get("task_options"), dict) else {}

    last_error_kind = details.get("last_error_kind")
    error_kind = details.get("error_kind")
    if status == "failed" and not error_kind:
        error_kind = last_error_kind or "unknown"

    engine = task_opts.get("engine") or details.get("engine") or "codex"
    model = task_opts.get("model") or routing.get("model")
    effort = task_opts.get("effort")
    service_tier = task_opts.get("service_tier")
    agy_account = account_basename(task_opts.get("agy_home"))
    accounts_used = [agy_account] if agy_account else []

    verification_of = context.get("verification_of")
    write_flag = context.get("write") if isinstance(context.get("write"), bool) else None
    job_kind = "verify" if (verification_of and write_flag is False) else "exec"

    speculative_raw = context.get("speculative_on") or routing.get("speculative_on")
    speculative_on = [s for s in speculative_raw if isinstance(s, str)] if isinstance(speculative_raw, list) else []

    commands_raw = details.get("commands_run")
    if isinstance(commands_raw, int) and not isinstance(commands_raw, bool):
        commands_run = commands_raw
    elif isinstance(commands_raw, list):
        commands_run = len(commands_raw)
    else:
        commands_run = None

    usage = details.get("usage") if isinstance(details.get("usage"), dict) else {}
    criteria = details.get("criteria_counts") if isinstance(details.get("criteria_counts"), dict) else None

    # Missing phase timing / update_steps fields are intentionally left as None (never fabricated).
    job_record = {
        "schema_v": METRICS_SCHEMA_V,
        "job_id": job_id,
        "source": "backfill",
        "owner": context.get("owner"),
        "cwd": details.get("cwd"),
        "job_kind": job_kind,
        "write": write_flag,
        "engine": engine,
        "model": model,
        "effort": effort,
        "service_tier": service_tier,
        "agy_account": agy_account,
        "accounts_used": accounts_used,
        "account_switches": None,
        "dispatcher_version": dispatcher.get("version"),
        "dispatcher_revision": dispatcher.get("revision"),
        "max_engine_running": None,
        "parent_job_id": continuation.get("parent_job_id") or routing.get("parent_job_id") or details.get("parent_job_id"),
        "verification_of": verification_of,
        "verification_version_reason": details.get("verification_version_reason"),
        "fallback_of": context.get("fallback_of"),
        "thread_id": details.get("conversation_id") or details.get("thread_id"),
        **({"usage_thread_id": details["usage_thread_id"]} if "usage_thread_id" in details else {}),
        "speculative_on": speculative_on,
        "ab": bool(routing.get("ab") is True),
        "risk_tier_sampled": bool(routing.get("risk_tier_sampled") is True or context.get("risk_tier_sampled") is True),
        "risk_tier_skipped": bool(
            details.get("risk_tier_skipped") is True
            or routing.get("risk_tier_skipped") is True
            or context.get("risk_tier_skipped") is True
        ),
        "risk_tier_skip_reason": (
            details.get("risk_tier_skip_reason")
            or routing.get("risk_tier_skip_reason")
            or context.get("risk_tier_skip_reason")
            or None
        ),
        "started_at": started_at,
        "finished_at": finished_at,
        "first_running_at": None,
        "wall_duration_s": wall_duration_s,
        "runner_duration_s": runner_duration_s,
        "lock_wait_s": None,
        "engine_wait_s": None,
        "retry_wait_s": None,
        "running_s": None,
        "finalizing_s": None,
        "exec_duration_s": None,
        "status": status,
        "error_kind": error_kind,
        "last_error_kind": last_error_kind,
        "infra_failure": bool(details.get("infra_failure") is True),
        "attempts": details.get("attempts"),
        "report_status": details.get("report_status"),
        "criteria_counts": criteria,
        "commands_run": commands_run,
        "files_changed_total": details.get("files_changed_total"),
        "update_steps_events": None,
        "update_steps_calls": None,
        "input_tokens": usage.get("input_tokens"),
        "output_tokens": usage.get("output_tokens"),
        "thinking_tokens": usage.get("thinking_tokens", usage.get("reasoning_output_tokens")),
        "cache_read_tokens": usage.get("cache_read_tokens", usage.get("cached_input_tokens")),
        "total_tokens": usage.get("total_tokens"),
        "usage_scope": details.get("usage_scope"),
        **({"thread_usage": details["thread_usage"]} if "thread_usage" in details else {}),
    }

    reviews = []
    ver = details.get("verification")
    if isinstance(ver, dict) and ver.get("status"):
        reviews.append({
            "schema_v": METRICS_SCHEMA_V,
            "job_id": job_id,
            "source": "backfill",
            "reviewed_at": ver.get("time") if isinstance(ver.get("time"), (int, float)) else None,
            "reviewer": ver.get("reviewer"),
            "status": ver.get("status"),
            "review_index": None,
        })
    return job_record, reviews


def _month_for_ts(ts: float | None, job_id: str | None = None) -> str:
    if isinstance(ts, (int, float)):
        return time.strftime("%Y%m", time.localtime(ts))
    if isinstance(job_id, str) and len(job_id) >= 6 and job_id[:6].isdigit():
        return job_id[:6]
    return time.strftime("%Y%m", time.localtime())


TOKEN_FIELDS = ("input_tokens", "output_tokens", "cache_read_tokens", "thinking_tokens", "total_tokens")


def normalize_thread_usage(jobs: list[dict]) -> None:
    """Convert cumulative rows before filtering. Sparse snapshot differences bound known turn usage."""
    previous = {}
    for row in jobs:
        if row.get("engine", "codex") != "codex":
            continue
        thread = usage_thread_id(row)
        scope = row.get("usage_scope")
        if not thread and scope != "thread_total":
            continue
        snapshot = row.get("thread_usage")
        if "thread_usage" not in row and scope in (None, "thread_total"):
            snapshot = {key: row[key] for key in TOKEN_FIELDS if row.get(key) is not None}
        counts = {}
        if isinstance(snapshot, dict):
            counts = {key: snapshot[key] for key in TOKEN_FIELDS if snapshot.get(key) is not None}
            for raw, field in (("cached_input_tokens", "cache_read_tokens"), ("reasoning_output_tokens", "thinking_tokens")):
                if raw in snapshot:
                    counts.setdefault(field, snapshot[raw])
        if scope == "thread_total":
            delta = usage_delta(counts, previous.get(thread)) or {}
            row.update(usage_scope="turn", thread_usage=snapshot or None)
            for key in TOKEN_FIELDS:
                row[key] = delta.get(key)
        elif scope == "turn" and row.get("source") == "backfill" and counts:
            for key, amount in (usage_delta(counts, previous.get(thread)) or {}).items():
                if type(row.get(key)) is not int or row[key] > amount:
                    row[key] = amount
        if thread:
            previous[thread] = counts


def run_backfill(
    jobs_dir: Path | None,
    cache_dir: Path | None,
    out_dir: Path,
    *,
    dry_run: bool = False,
) -> dict:
    """Backfill metrics ledger JSONL files from existing jobs/ and listing-cache/."""
    existing_jobs, existing_reviews, _ = load_metrics(out_dir)
    existing_job_ids = {row["job_id"] for row in existing_jobs}
    existing_review_keys = {(row["job_id"], row.get("reviewed_at"), row.get("status"), row.get("reviewer"))
                            for row in existing_reviews}

    jobs_by_id: dict[str, dict] = {}
    reviews_by_job: dict[str, list[dict]] = {}
    from_jobs = 0
    from_cache = 0
    skipped_existing = 0

    # 1. Scan jobs/ first (richer: has events.jsonl phase timings, update_steps, full reviews history)
    if jobs_dir and jobs_dir.is_dir():
        for entry in sorted(jobs_dir.iterdir()):
            if not entry.is_dir() or entry.is_symlink():
                continue
            if entry.name in existing_job_ids:
                if revs := _reviews_from_job_dir(entry):
                    reviews_by_job[entry.name] = revs
                skipped_existing += 1
                continue
            rec, revs = _build_record_from_job_dir(entry)
            if rec is not None:
                jobs_by_id[rec["job_id"]] = rec
                if revs:
                    reviews_by_job[rec["job_id"]] = revs
                from_jobs += 1

    if cache_dir and cache_dir.is_dir():
        for entry in sorted(cache_dir.iterdir()):
            if not entry.is_file() or entry.suffix != ".json" or entry.name.startswith("."):
                continue
            rec, revs = _build_record_from_listing_cache(entry)
            if rec is not None:
                jid = rec["job_id"]
                if revs:
                    reviews_by_job.setdefault(jid, []).extend(revs)
                if jid in existing_job_ids:
                    skipped_existing += 1
                elif jid not in jobs_by_id:
                    jobs_by_id[jid] = rec
                    from_cache += 1

    if jobs_by_id:
        normalize_thread_usage(sorted([*existing_jobs, *jobs_by_id.values()], key=metric_order))
    job_buckets: dict[str, list[dict]] = defaultdict(list)
    for jid in sorted(jobs_by_id.keys()):
        rec = jobs_by_id[jid]
        month = _month_for_ts(rec.get("finished_at"), jid)
        job_buckets[month].append(rec)

    review_buckets: dict[str, list[dict]] = defaultdict(list)
    reviews_written = 0
    for jid in sorted(reviews_by_job.keys()):
        for rev in reviews_by_job[jid]:
            key = (rev.get("job_id"), rev.get("reviewed_at"), rev.get("status"), rev.get("reviewer"))
            if key in existing_review_keys:
                continue
            existing_review_keys.add(key)
            month = _month_for_ts(rev.get("reviewed_at"), jid)
            review_buckets[month].append(rev)
            reviews_written += 1

    if not dry_run:
        out_dir.mkdir(parents=True, exist_ok=True)
        for month, rows in sorted(job_buckets.items()):
            path = out_dir / f"jobs-{month}.jsonl"
            with open(path, "ab") as handle:
                for row in rows:
                    line = (json.dumps(row, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")
                    handle.write(line)
        for month, rows in sorted(review_buckets.items()):
            path = out_dir / f"reviews-{month}.jsonl"
            with open(path, "ab") as handle:
                for row in rows:
                    line = (json.dumps(row, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")
                    handle.write(line)

    return {
        "out_dir": str(out_dir),
        "dry_run": dry_run,
        "jobs_from_jobs_dir": from_jobs,
        "jobs_from_listing_cache": from_cache,
        "jobs_total_new": len(jobs_by_id),
        "reviews_total_new": reviews_written,
        "skipped_existing": skipped_existing,
        "job_months": sorted(job_buckets.keys()),
        "review_months": sorted(review_buckets.keys()),
    }


# ---------------------------------------------------------------------------
# Ledger loading & pool alias resolution
# ---------------------------------------------------------------------------

def metric_order(row: dict):
    return (row.get("finished_at") or row.get("started_at") or 0.0, row["job_id"])


def load_metrics(metrics_dir: Path) -> tuple[list[dict], list[dict], dict]:
    """Load and deduplicate jobs-*.jsonl and reviews-*.jsonl, skipping corrupted lines."""
    jobs_map: dict[str, dict] = {}
    reviews_map: dict[tuple, dict] = {}
    malformed_lines = 0

    if not metrics_dir.is_dir():
        return [], [], {"malformed_lines": 0}

    for path in sorted(metrics_dir.glob("jobs-*.jsonl")):
        with open(path, "r", encoding="utf-8", errors="replace") as handle:
            for raw in handle:
                if not raw.strip():
                    continue
                try:
                    rec = json.loads(raw)
                except ValueError:
                    malformed_lines += 1
                    continue
                if not isinstance(rec, dict) or not rec.get("job_id"):
                    malformed_lines += 1
                    continue
                jid = rec["job_id"]
                prev = jobs_map.get(jid)
                if prev is None:
                    jobs_map[jid] = rec
                else:
                    # Prefer live over backfill; otherwise prefer latest record.
                    if prev.get("source") == "live" and rec.get("source") != "live":
                        continue
                    jobs_map[jid] = rec

    for path in sorted(metrics_dir.glob("reviews-*.jsonl")):
        with open(path, "r", encoding="utf-8", errors="replace") as handle:
            for raw in handle:
                if not raw.strip():
                    continue
                try:
                    rec = json.loads(raw)
                except ValueError:
                    malformed_lines += 1
                    continue
                if not isinstance(rec, dict) or not rec.get("job_id"):
                    malformed_lines += 1
                    continue
                key = (rec.get("job_id"), rec.get("reviewed_at"), rec.get("status"), rec.get("reviewer"))
                prev = reviews_map.get(key)
                if prev is None or (prev.get("source") != "live" and rec.get("source") == "live"):
                    reviews_map[key] = rec

    jobs = sorted(jobs_map.values(), key=metric_order)
    normalize_thread_usage(jobs)
    reviews = sorted(reviews_map.values(), key=lambda r: (r.get("reviewed_at") or 0.0, r.get("review_index") or 0, r["job_id"]))
    return jobs, reviews, {"malformed_lines": malformed_lines}


def load_account_aliases(pool_path: Path | None = None) -> dict[str, str]:
    """Read-only lookup of account id -> alias from pool.json (never reads emails/tokens)."""
    candidates = [pool_path] if pool_path is not None else list(DEFAULT_POOL_CANDIDATES)
    for path in candidates:
        if path is None or not path.is_file():
            continue
        data = _safe_read_json(path)
        if not isinstance(data, dict):
            continue
        accounts = data.get("accounts")
        if not isinstance(accounts, list):
            continue
        aliases = {}
        for item in accounts:
            if not isinstance(item, dict):
                continue
            acc_id = item.get("id")
            alias = item.get("alias") or item.get("defaultAlias")
            if isinstance(acc_id, str) and acc_id and isinstance(alias, str) and alias:
                aliases[acc_id] = alias
        return aliases
    return {}


# ---------------------------------------------------------------------------
# Core metric calculations
# ---------------------------------------------------------------------------

def job_wall_duration(job: dict) -> float | None:
    v = job.get("wall_duration_s")
    if isinstance(v, (int, float)) and not isinstance(v, bool):
        return float(v)
    v = job.get("runner_duration_s")
    if isinstance(v, (int, float)) and not isinstance(v, bool):
        return float(v)
    return None


def job_exec_duration(job: dict) -> float | None:
    v = job.get("exec_duration_s")
    if isinstance(v, (int, float)) and not isinstance(v, bool):
        return float(v)
    return None


def effective_error_kind(job: dict) -> str:
    return job.get("error_kind") or job.get("last_error_kind") or "unknown"


def compute_interval_concurrency(intervals: list[tuple[float, float]], win_start: float | None = None, win_end: float | None = None) -> dict:
    """Compute peak, active_avg (sum/union), and window_avg (sum/window) via sweep-line."""
    clipped = []
    for s, e in intervals:
        if s is None or e is None or e < s:
            continue
        cs = max(s, win_start) if win_start is not None else s
        ce = min(e, win_end) if win_end is not None else e
        if ce > cs:
            clipped.append((cs, ce))
    if not clipped:
        return {"peak": 0, "active_avg": 0.0, "window_avg": 0.0 if (win_start is not None and win_end is not None) else None,
                "active_seconds": 0.0, "job_seconds": 0.0}

    events = []
    total_job_s = 0.0
    for cs, ce in clipped:
        total_job_s += (ce - cs)
        events.append((cs, 1))
        events.append((ce, -1))
    # Process end (-1) before start (+1) on exact timestamp ties to avoid inflating peak on back-to-back runs.
    events.sort(key=lambda item: (item[0], item[1]))

    cur = 0
    peak = 0
    union_s = 0.0
    prev_t = events[0][0]
    for t, delta in events:
        if cur > 0 and t > prev_t:
            union_s += (t - prev_t)
        cur += delta
        if cur > peak:
            peak = cur
        prev_t = t

    active_avg = total_job_s / union_s if union_s > 0 else 0.0
    window_avg = None
    if win_start is not None and win_end is not None and win_end > win_start:
        window_avg = total_job_s / (win_end - win_start)
    return {
        "peak": peak,
        "active_avg": round(active_avg, 3),
        "window_avg": round(window_avg, 3) if window_avg is not None else None,
        "active_seconds": round(union_s, 2),
        "job_seconds": round(total_job_s, 2),
    }


def _intervals_overlap(a: tuple[float, float], b: tuple[float, float]) -> bool:
    return a[0] < b[1] and b[0] < a[1]


def compute_concurrency_section(all_jobs: list[dict], win_jobs: list[dict], win_start: float | None, win_end: float | None) -> dict:
    """Compute overall and per-session concurrency (in-flight and executing) + verify overlap."""
    # Include any job whose interval touches [win_start, win_end] (even if started before or finished after).
    source_jobs = all_jobs if (win_start is not None and win_end is not None) else win_jobs

    overall_inflight = []
    overall_exec = []
    by_owner_inflight: dict[str, list[tuple[float, float]]] = defaultdict(list)
    by_owner_exec: dict[str, list[tuple[float, float]]] = defaultdict(list)
    by_owner_counts: Counter = Counter()
    owner_exec_intervals: dict[str, list[tuple[float, float]]] = defaultdict(list)

    for j in source_jobs:
        s = j.get("started_at")
        e = j.get("finished_at")
        if not (isinstance(s, (int, float)) and isinstance(e, (int, float)) and e >= s):
            continue
        if win_start is not None and e <= win_start:
            continue
        if win_end is not None and s >= win_end:
            continue
        owner = j.get("owner") or "(no-owner)"
        overall_inflight.append((float(s), float(e)))
        by_owner_inflight[owner].append((float(s), float(e)))
        by_owner_counts[owner] += 1
        if j.get("job_kind") != "verify":
            owner_exec_intervals[owner].append((float(s), float(e)))

        fr = j.get("first_running_at")
        if isinstance(fr, (int, float)) and e >= fr:
            overall_exec.append((float(fr), float(e)))
            by_owner_exec[owner].append((float(fr), float(e)))

    # Verify overlap rate: completed verify jobs finishing in window overlapping any exec job of same owner.
    verify_completed = [j for j in win_jobs if j.get("job_kind") == "verify" and j.get("status") == "completed"]
    overlapped_verifies = 0
    for vj in verify_completed:
        vs, ve = vj.get("started_at"), vj.get("finished_at")
        if not (isinstance(vs, (int, float)) and isinstance(ve, (int, float))):
            continue
        owner = vj.get("owner") or "(no-owner)"
        if any(_intervals_overlap((float(vs), float(ve)), ex) for ex in owner_exec_intervals.get(owner, [])):
            overlapped_verifies += 1

    sessions = []
    for owner in sorted(by_owner_inflight.keys(), key=lambda o: (-by_owner_counts[o], o)):
        inf = compute_interval_concurrency(by_owner_inflight[owner], win_start, win_end)
        exe = compute_interval_concurrency(by_owner_exec.get(owner, []), win_start, win_end)
        sessions.append({
            "owner": owner,
            "jobs": by_owner_counts[owner],
            "inflight_peak": inf["peak"],
            "inflight_active_avg": inf["active_avg"],
            "inflight_window_avg": inf["window_avg"],
            "exec_peak": exe["peak"],
            "exec_active_avg": exe["active_avg"],
            "active_seconds": inf["active_seconds"],
        })

    return {
        "overall_inflight": compute_interval_concurrency(overall_inflight, win_start, win_end),
        "overall_exec": compute_interval_concurrency(overall_exec, win_start, win_end),
        "verify_completed": len(verify_completed),
        "verify_overlapped": overlapped_verifies,
        "verify_overlap_rate": (overlapped_verifies / len(verify_completed)) if verify_completed else None,
        "sessions": sessions,
    }


def _classify_rework_predecessor(
    job_id: str,
    pred_id: str | None,
    chain_root: str,
    chain_members: dict[str, list[dict]],
    jobs_by_id: dict[str, dict],
    reviews_by_job: dict[str, list[dict]],
    verifies_by_target: dict[str, list[dict]],
) -> str:
    """Classify a non-root chained exec job as 'true_rework', 'continuation', or 'unclassified'.

    Priority:
    1. Planner codex_review on predecessor: any 'needs_changes' -> true_rework;
       else any 'verified' or 'accepted_deviations' -> continuation.
    2. Completed verify job for predecessor (when no codex_review exists):
       any criteria_counts.not_met > 0 -> true_rework;
       else any clean verify (not_met == 0 and blocked == 0) -> continuation.
    3. Predecessor's own criteria_counts.not_met > 0 -> true_rework.
    4. Unresolved upstream needs_changes in the same chain (walking backwards before job_id,
       stopping if an intermediate ancestor was cleared by verified/accepted_deviations) -> true_rework.
    5. Otherwise -> unclassified.
    """
    if not pred_id:
        return "unclassified"

    revs = reviews_by_job.get(pred_id)
    if revs:
        if any(r.get("status") == "needs_changes" for r in revs):
            return "true_rework"
        if any(r.get("status") in ("verified", "accepted_deviations") for r in revs):
            return "continuation"

    vers = verifies_by_target.get(pred_id) or []
    if vers:
        if any(
            isinstance(v.get("criteria_counts"), dict) and (v["criteria_counts"].get("not_met") or 0) > 0
            for v in vers
        ):
            return "true_rework"
        if any(
            isinstance(v.get("criteria_counts"), dict)
            and (v["criteria_counts"].get("not_met") or 0) == 0
            and (v["criteria_counts"].get("blocked") or 0) == 0
            for v in vers
        ):
            return "continuation"

    pred_job = jobs_by_id.get(pred_id)
    if pred_job:
        pcc = pred_job.get("criteria_counts")
        if isinstance(pcc, dict) and (pcc.get("not_met") or 0) > 0:
            return "true_rework"

    members = chain_members.get(chain_root, [])
    idx = next((i for i, m in enumerate(members) if m["job_id"] == job_id), len(members))
    for m in reversed(members[:idx]):
        mrevs = reviews_by_job.get(m["job_id"])
        if not mrevs:
            continue
        if any(r.get("status") == "needs_changes" for r in mrevs):
            return "true_rework"
        if any(r.get("status") in ("verified", "accepted_deviations") for r in mrevs):
            break

    return "unclassified"


def compute_rework_section(all_jobs: list[dict], win_jobs: list[dict], reviews: list[dict]) -> dict:
    """Compute rework split (true_rework vs continuation), self_blocked%, chain rounds, and review rejection."""
    # Build chains across all non-verify, non-infra exec jobs so cross-window parents resolve accurately.
    all_exec = [
        j for j in all_jobs
        if j.get("job_kind") != "verify" and not j.get("infra_failure")
    ]
    all_exec.sort(key=lambda j: (j.get("started_at") or j.get("finished_at") or 0.0, j["job_id"]))

    jobs_by_id = {j["job_id"]: j for j in all_jobs if j.get("job_id")}
    reviews_by_job: dict[str, list[dict]] = defaultdict(list)
    for r in reviews:
        reviews_by_job[r["job_id"]].append(r)

    verifies_by_target: dict[str, list[dict]] = defaultdict(list)
    for j in all_jobs:
        if j.get("job_kind") == "verify" and j.get("verification_of") and j.get("status") == "completed":
            verifies_by_target[j["verification_of"]].append(j)

    job_chain: dict[str, str] = {}
    pred_of: dict[str, str] = {}
    thread_chain: dict[str, tuple[str, float]] = {}  # thread_id -> (chain_root, first_started_at)
    chain_members: dict[str, list[dict]] = defaultdict(list)

    for j in all_exec:
        jid = j["job_id"]
        spec = set(j.get("speculative_on") or [])
        parent = j.get("parent_job_id")
        tid = j.get("thread_id")
        started = j.get("started_at") or j.get("finished_at") or 0.0

        root = None
        pred = None
        if parent and parent in job_chain and parent not in spec:
            candidate = job_chain[parent]
            # Make sure none of the chain members are in speculative_on
            if not any(m["job_id"] in spec for m in chain_members[candidate]):
                root = candidate
                pred = parent
        if root is None and tid and tid in thread_chain:
            candidate, first_s = thread_chain[tid]
            if started > first_s and not any(m["job_id"] in spec for m in chain_members[candidate]):
                root = candidate
                pred = chain_members[candidate][-1]["job_id"]
        if root is None:
            root = jid
        job_chain[jid] = root
        if pred is not None:
            pred_of[jid] = pred
        chain_members[root].append(j)
        if tid and tid not in thread_chain:
            thread_chain[tid] = (root, started)

    win_ids = {j["job_id"] for j in win_jobs}
    win_exec = [j for j in win_jobs if j.get("job_kind") != "verify" and not j.get("infra_failure")]
    rework_jobs = 0
    true_rework_jobs = 0
    continuation_jobs = 0
    unclassified_rework_jobs = 0
    for j in win_exec:
        jid = j["job_id"]
        root = job_chain.get(jid)
        if root is None or root == jid:
            continue
        rework_jobs += 1
        kind = _classify_rework_predecessor(
            jid, pred_of.get(jid), root, chain_members, jobs_by_id, reviews_by_job, verifies_by_target,
        )
        if kind == "true_rework":
            true_rework_jobs += 1
        elif kind == "continuation":
            continuation_jobs += 1
        else:
            unclassified_rework_jobs += 1

    # Self-blocked rate: completed exec jobs whose own report marked criteria_counts.blocked > 0.
    win_exec_completed = [
        j for j in win_jobs
        if j.get("job_kind") != "verify" and j.get("status") == "completed"
    ]
    self_blocked_jobs = sum(
        1 for j in win_exec_completed
        if isinstance(j.get("criteria_counts"), dict) and (j["criteria_counts"].get("blocked") or 0) > 0
    )

    # Chains closing in the window: chains whose last member is in win_ids.
    closing_chains = []
    for root, members in chain_members.items():
        if members and members[-1]["job_id"] in win_ids:
            closing_chains.append(members)
    closing_jobs_total = sum(len(m) for m in closing_chains)
    mean_rework_rounds = ((closing_jobs_total - len(closing_chains)) / len(closing_chains)) if closing_chains else None

    # First-review rejection rate for exec jobs in window.
    reviewed_exec = 0
    first_rejected = 0
    for j in win_exec:
        revs = reviews_by_job.get(j["job_id"])
        if not revs:
            continue
        revs_sorted = sorted(revs, key=lambda r: (r.get("review_index") if r.get("review_index") is not None else 10**9,
                                                  r.get("reviewed_at") or 0.0))
        reviewed_exec += 1
        if revs_sorted[0].get("status") == "needs_changes":
            first_rejected += 1

    # riskTier skipped count among completed exec jobs in window.
    risk_tier_skipped = sum(
        1 for j in win_exec_completed
        if j.get("risk_tier_skipped") is True
    )
    risk_tier_skip_rate = (risk_tier_skipped / len(win_exec_completed)) if win_exec_completed else None

    # riskTier quality-sampled verification pass/fail rate in window.
    sample_verified = 0
    sample_passed = 0
    for j in win_jobs:
        if j.get("job_kind") != "verify" or j.get("risk_tier_sampled") is not True:
            continue
        if j.get("status") != "completed":
            continue
        cc = j.get("criteria_counts")
        rstat = j.get("report_status")
        if isinstance(cc, dict) and rstat in ("valid", None):
            sample_verified += 1
            if (cc.get("not_met") or 0) == 0 and (cc.get("blocked") or 0) == 0:
                sample_passed += 1
            continue
        target_id = j.get("verification_of")
        revs = reviews_by_job.get(target_id) if target_id else None
        if revs:
            revs_sorted = sorted(revs, key=lambda r: (r.get("review_index") if r.get("review_index") is not None else 10**9,
                                                      r.get("reviewed_at") or 0.0))
            sample_verified += 1
            if revs_sorted[-1].get("status") in ("verified", "accepted_deviations"):
                sample_passed += 1

    sample_failed = sample_verified - sample_passed
    return {
        "exec_non_infra_jobs": len(win_exec),
        "rework_jobs": rework_jobs,
        "rework_job_rate": (rework_jobs / len(win_exec)) if win_exec else None,
        "true_rework_jobs": true_rework_jobs,
        "true_rework_rate": (true_rework_jobs / len(win_exec)) if win_exec else None,
        "continuation_jobs": continuation_jobs,
        "continuation_rate": (continuation_jobs / len(win_exec)) if win_exec else None,
        "unclassified_rework_jobs": unclassified_rework_jobs,
        "exec_completed_jobs": len(win_exec_completed),
        "self_blocked_jobs": self_blocked_jobs,
        "self_blocked_rate": (self_blocked_jobs / len(win_exec_completed)) if win_exec_completed else None,
        "self_blocked_definition": "completed exec jobs with criteria_counts.blocked > 0 / completed exec jobs",
        "closing_chains": len(closing_chains),
        "closing_chain_jobs": closing_jobs_total,
        "mean_rework_rounds": round(mean_rework_rounds, 3) if mean_rework_rounds is not None else None,
        "reviewed_exec_jobs": reviewed_exec,
        "first_review_rejected": first_rejected,
        "verify_rejection_rate": (first_rejected / reviewed_exec) if reviewed_exec else None,
        "risk_tier_skipped": risk_tier_skipped,
        "risk_tier_skip_rate": risk_tier_skip_rate,
        "risk_tier_sample_verified": sample_verified,
        "risk_tier_sample_passed": sample_passed,
        "risk_tier_sample_failed": sample_failed,
        "risk_tier_sample_pass_rate": (sample_passed / sample_verified) if sample_verified else None,
        "risk_tier_sample_fail_rate": (sample_failed / sample_verified) if sample_verified else None,
    }


def compute_queue_section(win_jobs: list[dict]) -> dict:
    """Compute trigger rate, total wait, and triggered p50/p90 for lock/engine/retry waits."""
    fields = ("lock_wait_s", "engine_wait_s", "retry_wait_s")
    out = {}
    any_covered = 0
    any_triggered = 0
    any_waits = []
    for j in win_jobs:
        vals = [j.get(f) for f in fields]
        if all(isinstance(v, (int, float)) for v in vals):
            any_covered += 1
            total_w = sum(float(v) for v in vals)
            if total_w > 0:
                any_triggered += 1
                any_waits.append(total_w)

    for f in fields:
        covered = [float(j[f]) for j in win_jobs if isinstance(j.get(f), (int, float))]
        triggered = [v for v in covered if v > 0]
        total_s = sum(triggered)
        out[f[:-2]] = {
            "covered_n": len(covered),
            "triggered_n": len(triggered),
            "trigger_rate": (len(triggered) / len(covered)) if covered else None,
            "total_wait_s": round(total_s, 2),
            "total_wait_hours": round(total_s / 3600.0, 3),
            "p50_s": round(quantile_type7(triggered, 0.5), 2) if triggered else None,
            "p90_s": round(quantile_type7(triggered, 0.9), 2) if triggered else None,
        }

    speculative = [job["lock_wait_s"] for job in win_jobs if job.get("speculative_on")
                   and isinstance(job.get("lock_wait_s"), (int, float))]
    speculative_wait = sum(wait for wait in speculative if wait > 0)
    total_lock = sum(job["lock_wait_s"] for job in win_jobs
                     if isinstance(job.get("lock_wait_s"), (int, float)) and job["lock_wait_s"] > 0)
    out["speculative_lock"] = {
        "covered_n": len(speculative), "triggered_n": sum(wait > 0 for wait in speculative),
        "total_wait_s": round(speculative_wait, 2), "share": speculative_wait / total_lock if total_lock else None,
    }
    out["any_wait"] = {
        "covered_n": any_covered,
        "triggered_n": any_triggered,
        "trigger_rate": (any_triggered / any_covered) if any_covered else None,
        "total_wait_s": round(sum(any_waits), 2),
        "total_wait_hours": round(sum(any_waits) / 3600.0, 3),
        "p50_s": round(quantile_type7(any_waits, 0.5), 2) if any_waits else None,
        "p90_s": round(quantile_type7(any_waits, 0.9), 2) if any_waits else None,
    }
    return out


def compute_failures_section(win_jobs: list[dict]) -> dict:
    total = len(win_jobs)
    non_cancelled = [j for j in win_jobs if j.get("status") != "cancelled"]
    failed = [j for j in win_jobs if j.get("status") == "failed"]
    infra_failed = [j for j in failed if j.get("infra_failure")]
    non_infra_failed = [j for j in failed if not j.get("infra_failure")]

    by_kind: dict[str, dict] = defaultdict(lambda: {"total": 0, "infra": 0, "non_infra": 0})
    for j in failed:
        k = effective_error_kind(j)
        by_kind[k]["total"] += 1
        if j.get("infra_failure"):
            by_kind[k]["infra"] += 1
        else:
            by_kind[k]["non_infra"] += 1

    retried = sum(1 for j in win_jobs if (j.get("attempts") or 0) > 1 or (j.get("account_switches") or 0) > 0)
    switches_total = sum(int(j.get("account_switches") or 0) for j in win_jobs)

    rows = [
        {"error_kind": k, **v}
        for k, v in sorted(by_kind.items(), key=lambda item: (-item[1]["total"], item[0]))
    ]
    return {
        "total_terminal": total,
        "non_cancelled": len(non_cancelled),
        "failed_total": len(failed),
        "failed_infra": len(infra_failed),
        "failed_non_infra": len(non_infra_failed),
        "failure_rate_all": (len(failed) / total) if total else None,
        "failure_rate_non_cancelled": (len(failed) / len(non_cancelled)) if non_cancelled else None,
        "non_infra_failure_rate": (len(non_infra_failed) / len(non_cancelled)) if non_cancelled else None,
        "retry_or_switch_jobs": retried,
        "retry_or_switch_rate": (retried / total) if total else None,
        "account_switches_total": switches_total,
        "by_error_kind": rows,
    }


def compute_duration_groups(win_jobs: list[dict]) -> list[dict]:
    """Group by (engine, model, job_kind) with wall & exec p50/p90 for completed + all terminal."""
    groups: dict[tuple[str, str, str], list[dict]] = defaultdict(list)
    for j in win_jobs:
        key = (
            j.get("engine") or "unknown",
            j.get("model") or "(default)",
            j.get("job_kind") or "exec",
        )
        groups[key].append(j)

    rows = []
    for (engine, model, kind), items in sorted(groups.items(), key=lambda it: (-len(it[1]), it[0])):
        completed = [j for j in items if j.get("status") == "completed"]
        c_wall = [d for d in (job_wall_duration(j) for j in completed) if d is not None]
        c_exec = [d for d in (job_exec_duration(j) for j in completed) if d is not None]
        a_wall = [d for d in (job_wall_duration(j) for j in items) if d is not None]
        rows.append({
            "engine": engine,
            "model": model,
            "job_kind": kind,
            "total_n": len(items),
            "completed_n": len(completed),
            "wall_p50_s": round(quantile_type7(c_wall, 0.5), 1) if c_wall else None,
            "wall_p90_s": round(quantile_type7(c_wall, 0.9), 1) if c_wall else None,
            "exec_n": len(c_exec),
            "exec_p50_s": round(quantile_type7(c_exec, 0.5), 1) if c_exec else None,
            "exec_p90_s": round(quantile_type7(c_exec, 0.9), 1) if c_exec else None,
            "all_wall_p50_s": round(quantile_type7(a_wall, 0.5), 1) if a_wall else None,
            "all_wall_p90_s": round(quantile_type7(a_wall, 0.9), 1) if a_wall else None,
        })
    return rows


def compute_account_distribution(win_jobs: list[dict], aliases: dict[str, str]) -> list[dict]:
    engine_totals = Counter((j.get("engine") or "unknown") for j in win_jobs)
    groups: dict[tuple[str, str], list[dict]] = defaultdict(list)
    for j in win_jobs:
        engine = j.get("engine") or "unknown"
        acc = j.get("agy_account") or ("codex" if engine == "codex" else "(unknown)")
        groups[(engine, acc)].append(j)

    rows = []
    for (engine, acc), items in sorted(groups.items(), key=lambda it: (it[0][0], -len(it[1]), it[0][1])):
        completed = [j for j in items if j.get("status") == "completed"]
        failed = [j for j in items if j.get("status") == "failed"]
        c_wall = [d for d in (job_wall_duration(j) for j in completed) if d is not None]
        c_exec = [d for d in (job_exec_duration(j) for j in completed) if d is not None]
        switches = sum(int(j.get("account_switches") or 0) for j in items)
        denom = engine_totals[engine]
        rows.append({
            "engine": engine,
            "account": acc,
            "alias": aliases.get(acc),
            "total": len(items),
            "engine_share": (len(items) / denom) if denom else None,
            "completed": len(completed),
            "failed": len(failed),
            "account_switches": switches,
            "wall_p50_s": round(quantile_type7(c_wall, 0.5), 1) if c_wall else None,
            "exec_avg_s": round(mean_or_none(c_exec), 1) if c_exec else None,
            "exec_p50_s": round(quantile_type7(c_exec, 0.5), 1) if c_exec else None,
        })
    return rows


def compute_update_steps_section(win_jobs: list[dict]) -> dict:
    gemini_completed = [j for j in win_jobs if j.get("engine") == "gemini" and j.get("status") == "completed"]
    ev_vals = [j["update_steps_events"] for j in gemini_completed if isinstance(j.get("update_steps_events"), (int, float))]
    call_vals = [j["update_steps_calls"] for j in gemini_completed if isinstance(j.get("update_steps_calls"), (int, float))]

    over_calls = sum(1 for v in call_vals if v > 2)
    over_events_gt4 = sum(1 for v in ev_vals if v > 4)
    return {
        "gemini_completed_total": len(gemini_completed),
        "events_covered_n": len(ev_vals),
        "events_mean": round(mean_or_none(ev_vals), 2) if ev_vals else None,
        "events_p50": round(quantile_type7(ev_vals, 0.5), 1) if ev_vals else None,
        "events_p90": round(quantile_type7(ev_vals, 0.9), 1) if ev_vals else None,
        "events_gt4_rate": (over_events_gt4 / len(ev_vals)) if ev_vals else None,
        "calls_covered_n": len(call_vals),
        "calls_mean": round(mean_or_none(call_vals), 2) if call_vals else None,
        "calls_p50": round(quantile_type7(call_vals, 0.5), 1) if call_vals else None,
        "calls_p90": round(quantile_type7(call_vals, 0.9), 1) if call_vals else None,
        "calls_gt2_rate": (over_calls / len(call_vals)) if call_vals else None,
    }


def compute_active_hours(
    all_jobs: list[dict],
    win_jobs: list[dict],
    win_start: float | None = None,
    win_end: float | None = None,
) -> int:
    """Count distinct local hour buckets within [win_start, win_end) that had a job running or finishing."""
    hours = set()
    bounded = win_start is not None and win_end is not None and win_end > win_start
    source = all_jobs if bounded else win_jobs
    for j in source:
        st = j.get("started_at")
        fin = j.get("finished_at")
        has_st = isinstance(st, (int, float)) and not isinstance(st, bool)
        has_fin = isinstance(fin, (int, float)) and not isinstance(fin, bool)
        if bounded:
            if has_fin and win_start <= fin < win_end:
                hours.add(local_hour_key(fin))
            if has_st and has_fin and fin >= st:
                cs = max(float(st), float(win_start))
                ce = min(float(fin), float(win_end))
                if ce > cs:
                    cur = datetime.fromtimestamp(cs).replace(minute=0, second=0, microsecond=0)
                    while cur.timestamp() < ce:
                        hours.add(cur.strftime("%Y-%m-%d %H:00"))
                        cur += timedelta(hours=1)
        else:
            if has_st and has_fin and fin >= st:
                cur = datetime.fromtimestamp(float(st)).replace(minute=0, second=0, microsecond=0)
                end_ts = float(fin)
                hours.add(cur.strftime("%Y-%m-%d %H:00"))
                cur += timedelta(hours=1)
                while cur.timestamp() <= end_ts:
                    hours.add(cur.strftime("%Y-%m-%d %H:00"))
                    cur += timedelta(hours=1)
            elif has_fin:
                hours.add(local_hour_key(fin))
            elif has_st:
                hours.add(local_hour_key(st))
    return len(hours)


def compute_window_summary(
    label: str,
    all_jobs: list[dict],
    win_jobs: list[dict],
    reviews: list[dict],
    win_start: float | None,
    win_end: float | None,
) -> dict:
    completed = [j for j in win_jobs if j.get("status") == "completed"]
    failed = [j for j in win_jobs if j.get("status") == "failed"]
    cancelled = [j for j in win_jobs if j.get("status") == "cancelled"]

    exec_comp = [j for j in completed if j.get("job_kind") != "verify"]
    ver_comp = [j for j in completed if j.get("job_kind") == "verify"]

    exec_wall = [d for d in (job_wall_duration(j) for j in exec_comp) if d is not None]
    exec_pure = [d for d in (job_exec_duration(j) for j in exec_comp) if d is not None]
    ver_wall = [d for d in (job_wall_duration(j) for j in ver_comp) if d is not None]
    ver_pure = [d for d in (job_exec_duration(j) for j in ver_comp) if d is not None]

    active_hours = compute_active_hours(all_jobs, win_jobs, win_start, win_end)
    span_hours = ((win_end - win_start) / 3600.0) if (win_start is not None and win_end is not None and win_end > win_start) else None
    queue = compute_queue_section(win_jobs)
    failures = compute_failures_section(win_jobs)
    rework = compute_rework_section(all_jobs, win_jobs, reviews)
    conc = compute_concurrency_section(all_jobs, win_jobs, win_start, win_end)
    usteps = compute_update_steps_section(win_jobs)
    total_tokens = unknown_usage = 0
    for job in win_jobs:
        total = job.get("total_tokens")
        if total is None:
            parts = [job[key] for key in ("input_tokens", "output_tokens") if job.get(key) is not None]
            if parts and all(type(value) is int and value >= 0 for value in parts):
                total = sum(parts)
        if type(total) is int and total >= 0:
            total_tokens += total
        else:
            unknown_usage += 1

    return {
        "label": label,
        "total": len(win_jobs),
        "total_tokens": total_tokens,
        "usage_unknown_jobs": unknown_usage,
        "completed": len(completed),
        "failed": len(failed),
        "cancelled": len(cancelled),
        "exec_completed": len(exec_comp),
        "verify_completed": len(ver_comp),
        "exec_wall_p50_s": round(quantile_type7(exec_wall, 0.5), 1) if exec_wall else None,
        "exec_wall_p90_s": round(quantile_type7(exec_wall, 0.9), 1) if exec_wall else None,
        "exec_pure_n": len(exec_pure),
        "exec_pure_p50_s": round(quantile_type7(exec_pure, 0.5), 1) if exec_pure else None,
        "exec_pure_p90_s": round(quantile_type7(exec_pure, 0.9), 1) if exec_pure else None,
        "verify_wall_p50_s": round(quantile_type7(ver_wall, 0.5), 1) if ver_wall else None,
        "verify_wall_p90_s": round(quantile_type7(ver_wall, 0.9), 1) if ver_wall else None,
        "verify_pure_n": len(ver_pure),
        "verify_pure_p50_s": round(quantile_type7(ver_pure, 0.5), 1) if ver_pure else None,
        "verify_pure_p90_s": round(quantile_type7(ver_pure, 0.9), 1) if ver_pure else None,
        "active_hours": active_hours,
        "completed_per_active_hour": round(len(completed) / active_hours, 2) if active_hours else None,
        "completed_per_wall_hour": round(len(completed) / span_hours, 2) if span_hours else None,
        "failure_rate": failures["failure_rate_all"],
        "non_infra_failure_rate": failures["non_infra_failure_rate"],
        "queue_trigger_rate": queue["any_wait"]["trigger_rate"],
        "queue_covered_n": queue["any_wait"]["covered_n"],
        "queue_wait_total_s": queue["any_wait"]["total_wait_s"],
        "rework_job_rate": rework["rework_job_rate"],
        "true_rework_jobs": rework["true_rework_jobs"],
        "true_rework_rate": rework["true_rework_rate"],
        "continuation_jobs": rework["continuation_jobs"],
        "continuation_rate": rework["continuation_rate"],
        "self_blocked_jobs": rework["self_blocked_jobs"],
        "self_blocked_rate": rework["self_blocked_rate"],
        "verify_rejection_rate": rework["verify_rejection_rate"],
        "risk_tier_skipped": rework["risk_tier_skipped"],
        "risk_tier_skip_rate": rework["risk_tier_skip_rate"],
        "risk_tier_sample_pass_rate": rework["risk_tier_sample_pass_rate"],
        "risk_tier_sample_fail_rate": rework["risk_tier_sample_fail_rate"],
        "inflight_peak": conc["overall_inflight"]["peak"],
        "inflight_active_avg": conc["overall_inflight"]["active_avg"],
        "inflight_window_avg": conc["overall_inflight"]["window_avg"],
        "exec_active_avg": conc["overall_exec"]["active_avg"],
        "update_steps_events_mean": usteps["events_mean"],
        "update_steps_events_p50": usteps["events_p50"],
        "update_steps_covered_n": usteps["events_covered_n"],
    }


def compute_time_buckets(all_jobs: list[dict], win_jobs: list[dict], reviews: list[dict], mode: str) -> list[dict]:
    """Build hourly or daily time-series rows."""
    buckets: dict[str, list[dict]] = defaultdict(list)
    for j in win_jobs:
        fin = j.get("finished_at")
        if not isinstance(fin, (int, float)):
            continue
        key = local_hour_key(fin) if mode == "hour" else local_day_key(fin)
        buckets[key].append(j)

    rows = []
    for key in sorted(buckets.keys()):
        items = buckets[key]
        if mode == "hour":
            b_start = datetime.strptime(key, "%Y-%m-%d %H:00").timestamp()
            b_end = b_start + 3600.0
        else:
            b_start = datetime.strptime(key, "%Y-%m-%d").timestamp()
            b_end = b_start + 86400.0
        s = compute_window_summary(key, all_jobs, items, reviews, b_start, b_end)
        s["bucket"] = key
        rows.append(s)
    return rows


def filter_jobs_by_window(jobs: list[dict], start_ts: float | None, end_ts: float | None) -> list[dict]:
    out = []
    for j in jobs:
        fin = j.get("finished_at")
        if not isinstance(fin, (int, float)):
            continue
        if start_ts is not None and fin < start_ts:
            continue
        if end_ts is not None and fin >= end_ts:
            continue
        out.append(j)
    return out


def version_label(job: dict) -> str:
    ver = job.get("dispatcher_version") or "unknown"
    rev = job.get("dispatcher_revision")
    if isinstance(rev, str) and rev:
        return f"{ver}@{rev[:8]}"
    return ver


def compute_compare(all_jobs: list[dict], reviews: list[dict], compare_args: list[str]) -> dict:
    """Compare two cohorts either by dispatcher version/revision or by two time ranges."""
    if len(compare_args) == 1 and compare_args[0] in ("version", "versions", "auto"):
        groups: dict[str, list[dict]] = defaultdict(list)
        for j in all_jobs:
            if j.get("dispatcher_version") or j.get("dispatcher_revision"):
                groups[version_label(j)].append(j)
        ordered = sorted(
            groups.items(),
            key=lambda kv: max((r.get("finished_at") or 0.0) for r in kv[1]),
        )
        if len(ordered) < 2:
            return {"mode": "version", "error": f"Need at least 2 dispatcher versions to compare; found {len(ordered)}."}
        (label_a, jobs_a), (label_b, jobs_b) = ordered[-2], ordered[-1]
        sum_a = compute_window_summary(label_a, all_jobs, jobs_a, reviews, None, None)
        sum_b = compute_window_summary(label_b, all_jobs, jobs_b, reviews, None, None)
        mode = "version"
    elif len(compare_args) == 2:
        spec_a, spec_b = compare_args
        range_a = parse_time_range(spec_a)
        range_b = parse_time_range(spec_b)
        if range_a is not None and range_b is not None:
            jobs_a = filter_jobs_by_window(all_jobs, range_a[0], range_a[1])
            jobs_b = filter_jobs_by_window(all_jobs, range_b[0], range_b[1])
            sum_a = compute_window_summary(spec_a, all_jobs, jobs_a, reviews, range_a[0], range_a[1])
            sum_b = compute_window_summary(spec_b, all_jobs, jobs_b, reviews, range_b[0], range_b[1])
            mode = "time_range"
        else:
            def match_ver(job: dict, token: str) -> bool:
                lbl = version_label(job)
                ver = job.get("dispatcher_version") or ""
                rev = job.get("dispatcher_revision") or ""
                return token == lbl or token == ver or (rev and rev.startswith(token))

            jobs_a = [j for j in all_jobs if match_ver(j, spec_a)]
            jobs_b = [j for j in all_jobs if match_ver(j, spec_b)]
            sum_a = compute_window_summary(spec_a, all_jobs, jobs_a, reviews, None, None)
            sum_b = compute_window_summary(spec_b, all_jobs, jobs_b, reviews, None, None)
            mode = "version"
    else:
        return {"mode": "invalid", "error": "--compare expects 'version' or two arguments (two time ranges or two versions)."}

    metrics_spec = [
        ("total", "Total terminal jobs", "int"),
        ("completed", "Completed jobs", "int"),
        ("exec_completed", "Exec completed", "int"),
        ("verify_completed", "Verify completed", "int"),
        ("exec_wall_p50_s", "Exec wall p50 (s)", "float"),
        ("exec_wall_p90_s", "Exec wall p90 (s)", "float"),
        ("exec_pure_p50_s", "Exec pure p50 (s)", "float"),
        ("exec_pure_p90_s", "Exec pure p90 (s)", "float"),
        ("verify_wall_p50_s", "Verify wall p50 (s)", "float"),
        ("verify_wall_p90_s", "Verify wall p90 (s)", "float"),
        ("verify_pure_p50_s", "Verify pure p50 (s)", "float"),
        ("completed_per_active_hour", "Throughput / active hr", "float"),
        ("failure_rate", "Failure rate (all)", "pct"),
        ("non_infra_failure_rate", "Non-infra failure rate", "pct"),
        ("queue_trigger_rate", "Queue trigger rate", "pct"),
        ("rework_job_rate", "Rework job rate", "pct"),
        ("true_rework_rate", "True rework rate", "pct"),
        ("continuation_rate", "Continuation rate", "pct"),
        ("self_blocked_rate", "Self-blocked rate", "pct"),
        ("verify_rejection_rate", "Verify rejection rate", "pct"),
        ("risk_tier_skipped", "riskTier skipped jobs", "int"),
        ("risk_tier_skip_rate", "riskTier skip rate", "pct"),
        ("risk_tier_sample_fail_rate", "riskTier sample fail rate", "pct"),
        ("risk_tier_sample_pass_rate", "riskTier sample pass rate", "pct"),
        ("inflight_active_avg", "In-flight active avg conc", "float"),
        ("update_steps_events_mean", "update_steps events mean", "float"),
    ]
    diffs = []
    for key, title, kind in metrics_spec:
        va = sum_a.get(key)
        vb = sum_b.get(key)
        delta = (vb - va) if (isinstance(va, (int, float)) and isinstance(vb, (int, float))) else None
        pct_change = (delta / va) if (delta is not None and va != 0) else None
        diffs.append({
            "metric": key,
            "title": title,
            "kind": kind,
            "baseline": va,
            "target": vb,
            "delta": round(delta, 4) if delta is not None else None,
            "pct_change": round(pct_change, 4) if pct_change is not None else None,
        })
    return {
        "mode": mode,
        "baseline_label": sum_a["label"],
        "target_label": sum_b["label"],
        "baseline": sum_a,
        "target": sum_b,
        "rows": diffs,
    }


def build_report(
    all_jobs: list[dict],
    reviews: list[dict],
    aliases: dict[str, str],
    *,
    now_ts: float,
    since_ts: float | None = None,
    until_ts: float | None = None,
    by: str = "both",
    compare_args: list[str] | None = None,
) -> dict:
    # 1. Fixed rolling overview windows (1h, 6h, 24h, 7d)
    overviews = []
    for label, hours in (("1h", 1), ("6h", 6), ("24h", 24), ("7d", 168)):
        w_start = now_ts - hours * 3600.0
        w_jobs = filter_jobs_by_window(all_jobs, w_start, now_ts)
        overviews.append(compute_window_summary(label, all_jobs, w_jobs, reviews, w_start, now_ts))

    # 2. Active analysis window
    win_start = since_ts if since_ts is not None else (now_ts - 24 * 3600.0)
    win_end = until_ts if until_ts is not None else now_ts
    win_jobs = filter_jobs_by_window(all_jobs, win_start, win_end)

    hourly = compute_time_buckets(all_jobs, win_jobs, reviews, "hour") if by in ("hour", "both") else []
    daily = compute_time_buckets(all_jobs, win_jobs, reviews, "day") if by in ("day", "both") else []

    report = {
        "generated_at": now_ts,
        "window": {
            "start_ts": win_start,
            "end_ts": win_end,
            "start_local": datetime.fromtimestamp(win_start).strftime("%Y-%m-%d %H:%M:%S"),
            "end_local": datetime.fromtimestamp(win_end).strftime("%Y-%m-%d %H:%M:%S"),
            "jobs_in_window": len(win_jobs),
            "jobs_total_loaded": len(all_jobs),
            "reviews_total_loaded": len(reviews),
        },
        "overviews": overviews,
        "window_summary": compute_window_summary("window", all_jobs, win_jobs, reviews, win_start, win_end),
        "hourly": hourly,
        "daily": daily,
        "duration_groups": compute_duration_groups(win_jobs),
        "queue": compute_queue_section(win_jobs),
        "failures": compute_failures_section(win_jobs),
        "concurrency": compute_concurrency_section(all_jobs, win_jobs, win_start, win_end),
        "accounts": compute_account_distribution(win_jobs, aliases),
        "update_steps": compute_update_steps_section(win_jobs),
        "rework": compute_rework_section(all_jobs, win_jobs, reviews),
    }
    if compare_args:
        report["compare"] = compute_compare(all_jobs, reviews, compare_args)
    return report


# ---------------------------------------------------------------------------
# Rendering (Rich when available, plain text fallback otherwise)
# ---------------------------------------------------------------------------

def _render_table(title: str, columns: list[tuple[str, str]], rows: list[list[str]], *, plain: bool = False) -> None:
    if HAS_RICH and not plain:
        console = Console(width=180)
        table = Table(title=title, box=box.SIMPLE_HEAVY, show_lines=False)
        for name, justify in columns:
            table.add_column(name, justify=justify)
        for row in rows:
            table.add_row(*row)
        console.print(table)
        return

    print(f"\n=== {title} ===")
    if not rows:
        print("(no data)")
        return
    headers = [c[0] for c in columns]
    widths = [len(h) for h in headers]
    for r in rows:
        for i, cell in enumerate(r):
            widths[i] = max(widths[i], len(cell))
    fmt_row = lambda cells: "  ".join(
        cells[i].rjust(widths[i]) if columns[i][1] == "right" else cells[i].ljust(widths[i])
        for i in range(len(columns))
    )
    print(fmt_row(headers))
    print("  ".join("-" * w for w in widths))
    for r in rows:
        print(fmt_row(r))


def render_report(report: dict, *, plain: bool = False) -> None:
    w = report["window"]
    print(f"Dispatch Stats | Window: {w['start_local']} .. {w['end_local']} | "
          f"Window jobs: {w['jobs_in_window']} (loaded: {w['jobs_total_loaded']}, reviews: {w['reviews_total_loaded']})")
    usage = report["window_summary"]
    print(f"Known tokens {usage['total_tokens']:,} | Jobs with unknown usage {usage['usage_unknown_jobs']}")
    print("Note: * marks groups with n < 10 (p90 has high variance); '-' means metric unavailable (e.g., cache backfill).")

    # 1. Rolling overviews (1h / 6h / 24h / 7d)
    _render_table(
        "Overview (1h / 6h / 24h / 7d)",
        [
            ("Window", "left"), ("Total", "right"), ("Comp", "right"), ("Exec", "right"), ("Ver", "right"),
            ("Exec Wall p50/p90", "right"), ("Exec Pure p50/p90", "right"),
            ("Ver Wall p50/p90", "right"), ("Comp/ActHr", "right"), ("Fail%", "right"),
            ("Queue%", "right"), ("TrueRw%", "right"), ("Cont%", "right"), ("SelfBlk%", "right"),
            ("Skip", "right"), ("SmpFail%", "right"), ("Conc Avg/Pk", "right"),
        ],
        [
            [
                o["label"], fmt_n(o["total"]), fmt_n(o["completed"]), fmt_n(o["exec_completed"]), fmt_n(o["verify_completed"]),
                f"{fmt_num(o['exec_wall_p50_s'])}/{fmt_num(o['exec_wall_p90_s'])}",
                f"{fmt_num(o['exec_pure_p50_s'])}/{fmt_num(o['exec_pure_p90_s'])}",
                f"{fmt_num(o['verify_wall_p50_s'])}/{fmt_num(o['verify_wall_p90_s'])}",
                fmt_num(o["completed_per_active_hour"], 2),
                fmt_pct(o["failure_rate"]),
                fmt_pct(o["queue_trigger_rate"]),
                fmt_pct(o["true_rework_rate"]),
                fmt_pct(o["continuation_rate"]),
                fmt_pct(o["self_blocked_rate"]),
                str(o["risk_tier_skipped"]),
                fmt_pct(o["risk_tier_sample_fail_rate"]),
                f"{fmt_num(o['inflight_active_avg'], 2)}/{o['inflight_peak']}",
            ]
            for o in report["overviews"]
        ],
        plain=plain,
    )

    # 2. Hourly table
    if report["hourly"]:
        _render_table(
            "By Hour (Local Time, Throughput & Latency)",
            [
                ("Hour", "left"), ("Tot", "right"), ("Comp", "right"), ("Exec", "right"), ("Ver", "right"),
                ("Fail", "right"), ("Exec Wall p50/p90", "right"), ("Exec Pure p50/p90", "right"),
                ("Ver Wall p50/p90", "right"), ("Queue%", "right"), ("Conc Act/Win/Pk", "right"),
            ],
            [
                [
                    h["bucket"], str(h["total"]), str(h["completed"]), fmt_n(h["exec_completed"]), fmt_n(h["verify_completed"]),
                    str(h["failed"]),
                    f"{fmt_num(h['exec_wall_p50_s'])}/{fmt_num(h['exec_wall_p90_s'])}",
                    f"{fmt_num(h['exec_pure_p50_s'])}/{fmt_num(h['exec_pure_p90_s'])}",
                    f"{fmt_num(h['verify_wall_p50_s'])}/{fmt_num(h['verify_wall_p90_s'])}",
                    fmt_pct(h["queue_trigger_rate"]),
                    f"{fmt_num(h['inflight_active_avg'], 2)}/{fmt_num(h['inflight_window_avg'], 2)}/{h['inflight_peak']}",
                ]
                for h in report["hourly"]
            ],
            plain=plain,
        )

    # 3. Daily table
    if report["daily"]:
        _render_table(
            "By Day (Local Time)",
            [
                ("Day", "left"), ("Tot", "right"), ("Comp", "right"), ("ActHr", "right"), ("Comp/ActHr", "right"),
                ("Exec Wall p50/p90", "right"), ("Exec Pure p50/p90", "right"),
                ("Ver Wall p50/p90", "right"), ("Fail%", "right"), ("TrueRw%", "right"), ("Cont%", "right"),
                ("SelfBlk%", "right"), ("Conc Act/Pk", "right"),
            ],
            [
                [
                    d["bucket"], str(d["total"]), str(d["completed"]), str(d["active_hours"]),
                    fmt_num(d["completed_per_active_hour"], 2),
                    f"{fmt_num(d['exec_wall_p50_s'])}/{fmt_num(d['exec_wall_p90_s'])}",
                    f"{fmt_num(d['exec_pure_p50_s'])}/{fmt_num(d['exec_pure_p90_s'])}",
                    f"{fmt_num(d['verify_wall_p50_s'])}/{fmt_num(d['verify_wall_p90_s'])}",
                    fmt_pct(d["failure_rate"]), fmt_pct(d["true_rework_rate"]),
                    fmt_pct(d["continuation_rate"]), fmt_pct(d["self_blocked_rate"]),
                    f"{fmt_num(d['inflight_active_avg'], 2)}/{d['inflight_peak']}",
                ]
                for d in report["daily"]
            ],
            plain=plain,
        )

    # 4. Duration by (engine, model, job_kind)
    _render_table(
        "Duration by Engine / Model / Kind (Completed Primary; All-Terminal Secondary)",
        [
            ("Engine", "left"), ("Model", "left"), ("Kind", "left"), ("Comp n", "right"),
            ("Wall p50", "right"), ("Wall p90", "right"), ("Pure n", "right"),
            ("Pure p50", "right"), ("Pure p90", "right"), ("All n", "right"), ("All Wall p50", "right"),
        ],
        [
            [
                g["engine"], g["model"], g["job_kind"], fmt_n(g["completed_n"]),
                fmt_num(g["wall_p50_s"]), fmt_num(g["wall_p90_s"]), fmt_n(g["exec_n"]),
                fmt_num(g["exec_p50_s"]), fmt_num(g["exec_p90_s"]), fmt_n(g["total_n"]),
                fmt_num(g["all_wall_p50_s"]),
            ]
            for g in report["duration_groups"]
        ],
        plain=plain,
    )

    # 5. Queueing
    q = report["queue"]
    _render_table(
        "Queue & Wait Times (from events.jsonl runner.phase)",
        [
            ("Wait Type", "left"), ("Covered n", "right"), ("Triggered n", "right"),
            ("Trigger%", "right"), ("Total Wait (s)", "right"), ("Total (hr)", "right"),
            ("Trig p50 (s)", "right"), ("Trig p90 (s)", "right"),
        ],
        [
            [
                name, str(q[name]["covered_n"]), fmt_n(q[name]["triggered_n"]),
                fmt_pct(q[name]["trigger_rate"]), fmt_num(q[name]["total_wait_s"], 1),
                fmt_num(q[name]["total_wait_hours"], 3),
                fmt_num(q[name]["p50_s"], 1), fmt_num(q[name]["p90_s"], 1),
            ]
            for name in ("lock_wait", "engine_wait", "retry_wait", "any_wait")
        ],
        plain=plain,
    )

    speculative = q["speculative_lock"]
    print(f"Speculative jobs waiting on locks: {speculative['triggered_n']}/{speculative['covered_n']} "
          f"({speculative['total_wait_s']} s, {fmt_pct(speculative['share'])} of all lock wait)")

    # 6. Failures by error_kind
    f = report["failures"]
    _render_table(
        f"Failures by error_kind (Fail: {f['failed_total']}/{f['total_terminal']} = {fmt_pct(f['failure_rate_all'])}, "
        f"non-infra: {fmt_pct(f['non_infra_failure_rate'])}, retry/switch: {f['retry_or_switch_jobs']} = {fmt_pct(f['retry_or_switch_rate'])})",
        [("error_kind", "left"), ("Total", "right"), ("Infra", "right"), ("Non-Infra", "right")],
        [[r["error_kind"], str(r["total"]), str(r["infra"]), str(r["non_infra"])] for r in f["by_error_kind"]],
        plain=plain,
    )

    # 7. Per-session concurrency
    c = report["concurrency"]
    ov = c["overall_inflight"]
    oe = c["overall_exec"]
    _render_table(
        f"Session Concurrency (Overall In-Flight: act_avg={fmt_num(ov['active_avg'], 2)}, "
        f"win_avg={fmt_num(ov['window_avg'], 2)}, peak={ov['peak']}; "
        f"Exec act_avg={fmt_num(oe['active_avg'], 2)}, peak={oe['peak']}; "
        f"Verify overlap={fmt_pct(c['verify_overlap_rate'])})",
        [
            ("Owner (Session)", "left"), ("Jobs", "right"),
            ("InFlight Pk", "right"), ("InFlight ActAvg", "right"), ("InFlight WinAvg", "right"),
            ("Exec Pk", "right"), ("Exec ActAvg", "right"), ("Active (s)", "right"),
        ],
        [
            [
                s["owner"], str(s["jobs"]), str(s["inflight_peak"]),
                fmt_num(s["inflight_active_avg"], 2), fmt_num(s["inflight_window_avg"], 2),
                str(s["exec_peak"]), fmt_num(s["exec_active_avg"], 2), fmt_num(s["active_seconds"], 0),
            ]
            for s in c["sessions"][:25]
        ],
        plain=plain,
    )

    # 8. Account distribution
    _render_table(
        "Account Distribution",
        [
            ("Engine", "left"), ("Account", "left"), ("Alias", "left"), ("Total", "right"),
            ("Share", "right"), ("Comp", "right"), ("Fail", "right"), ("Switches", "right"),
            ("Wall p50", "right"), ("Exec p50", "right"),
        ],
        [
            [
                a["engine"], a["account"], a["alias"] or "-", fmt_n(a["total"]),
                fmt_pct(a["engine_share"]), str(a["completed"]), str(a["failed"]),
                str(a["account_switches"]), fmt_num(a["wall_p50_s"]), fmt_num(a["exec_p50_s"]),
            ]
            for a in report["accounts"]
        ],
        plain=plain,
    )

    # 9. update_steps & Rework summary
    u = report["update_steps"]
    rw = report["rework"]
    _render_table(
        "Quality: update_steps & Rework",
        [("Metric", "left"), ("Value", "right"), ("Details", "left")],
        [
            ["update_steps_events (Gemini comp)", fmt_num(u["events_mean"], 2),
             f"n={fmt_n(u['events_covered_n'])}/{u['gemini_completed_total']}, p50={fmt_num(u['events_p50'])}, p90={fmt_num(u['events_p90'])}, >4={fmt_pct(u['events_gt4_rate'])}"],
            ["update_steps_calls (dedup)", fmt_num(u["calls_mean"], 2),
             f"n={fmt_n(u['calls_covered_n'])}, p50={fmt_num(u['calls_p50'])}, >2={fmt_pct(u['calls_gt2_rate'])}"],
            ["Rework job rate (all chained)", fmt_pct(rw["rework_job_rate"]),
             f"{rw['rework_jobs']}/{rw['exec_non_infra_jobs']} exec jobs (unclassified={rw['unclassified_rework_jobs']})"],
            ["True rework rate (rejected)", fmt_pct(rw["true_rework_rate"]),
             f"{rw['true_rework_jobs']}/{rw['exec_non_infra_jobs']} exec jobs (pred needs_changes/not_met or codex_review reject)"],
            ["Continuation rate (post-OK)", fmt_pct(rw["continuation_rate"]),
             f"{rw['continuation_jobs']}/{rw['exec_non_infra_jobs']} exec jobs (pred verified/accepted_deviations)"],
            ["Self-blocked rate (self_blocked%)", fmt_pct(rw["self_blocked_rate"]),
             f"{rw['self_blocked_jobs']}/{rw['exec_completed_jobs']} completed exec jobs (criteria_counts.blocked > 0)"],
            ["Mean rework rounds / chain", fmt_num(rw["mean_rework_rounds"], 2),
             f"{rw['closing_chain_jobs']} jobs across {rw['closing_chains']} closing chains"],
            ["Verify rejection rate (1st review)", fmt_pct(rw["verify_rejection_rate"]),
             f"{rw['first_review_rejected']}/{rw['reviewed_exec_jobs']} reviewed exec jobs"],
            ["riskTier skipped verifications", f"{rw['risk_tier_skipped']} ({fmt_pct(rw['risk_tier_skip_rate'])})",
             f"{rw['risk_tier_skipped']}/{rw['exec_completed_jobs']} completed exec jobs"],
            ["riskTier sample verify fail rate", fmt_pct(rw["risk_tier_sample_fail_rate"]),
             f"{rw['risk_tier_sample_failed']}/{rw['risk_tier_sample_verified']} sampled verify jobs"],
            ["riskTier sample verify pass rate", fmt_pct(rw["risk_tier_sample_pass_rate"]),
             f"{rw['risk_tier_sample_passed']}/{rw['risk_tier_sample_verified']} sampled verify jobs"],
        ],
        plain=plain,
    )

    # 10. Compare (optional)
    cmp_data = report.get("compare")
    if cmp_data:
        if cmp_data.get("error"):
            print(f"\n[Compare] {cmp_data['error']}")
        else:
            def _fmt_cmp(v, kind):
                if v is None:
                    return "-"
                if kind == "int":
                    return str(int(v))
                if kind == "pct":
                    return fmt_pct(v)
                return fmt_num(v, 2)

            def _fmt_delta(d, kind):
                if d is None:
                    return "-"
                sign = "+" if d > 0 else ""
                if kind == "int":
                    return f"{sign}{int(round(d))}"
                if kind == "pct":
                    return f"{sign}{d * 100:.1f}pp"
                return f"{sign}{d:.2f}"

            def _fmt_rel(p):
                if p is None:
                    return "-"
                sign = "+" if p > 0 else ""
                return f"{sign}{p * 100:.1f}%"

            _render_table(
                f"Compare ({cmp_data['mode']}): {cmp_data['baseline_label']}  ->  {cmp_data['target_label']}",
                [("Metric", "left"), ("Baseline", "right"), ("Target", "right"), ("Delta", "right"), ("Change%", "right")],
                [
                    [
                        r["title"], _fmt_cmp(r["baseline"], r["kind"]), _fmt_cmp(r["target"], r["kind"]),
                        _fmt_delta(r["delta"], r["kind"]), _fmt_rel(r["pct_change"]),
                    ]
                    for r in cmp_data["rows"]
                ],
                plain=plain,
            )


# ---------------------------------------------------------------------------
# Built-in self-test
# ---------------------------------------------------------------------------

def run_selftest() -> None:
    """Verify quantile p50/p90, throughput, concurrency, rework, queue, compare, and backfill."""
    speculative = compute_queue_section([
        {"lock_wait_s": 3, "speculative_on": ["upstream"]},
        {"lock_wait_s": 0, "speculative_on": ["upstream"]},
        {"lock_wait_s": 1}, {"lock_wait_s": None, "speculative_on": ["other"]},
    ])["speculative_lock"]
    assert speculative == {"covered_n": 2, "triggered_n": 1, "total_wait_s": 3, "share": 0.75}
    assert compute_queue_section([])["speculative_lock"]["share"] is None
    # 1. Quantile Type 7
    assert abs(quantile_type7([10, 20, 30, 40], 0.5) - 25.0) < 1e-9
    assert abs(quantile_type7([10, 20, 30, 40], 0.9) - 37.0) < 1e-9
    assert abs(quantile_type7([100, 200, 300], 0.5) - 200.0) < 1e-9

    # 2. Construct synthetic JSONL ledger across 2 versions & 2 time windows
    with tempfile.TemporaryDirectory() as tmp_str:
        tmp = Path(tmp_str)
        metrics_dir = tmp / "metrics"
        metrics_dir.mkdir()

        # Window A: 2026-12-04 10:00..11:00 (v0.9.242)
        # Window B: 2026-12-05 10:00..11:00 (v0.9.243)
        t_a = parse_local_ts("2026-12-04T10:00:00")
        t_b = parse_local_ts("2026-12-05T10:00:00")

        history = tmp / "usage-history"
        history.mkdir()
        base = {"thread_id": "same", "engine": "codex", "status": "completed", "source": "live"}
        rows = [
            {**base, "job_id": "first", "finished_at": t_a, "input_tokens": 100, "output_tokens": 10,
             "cache_read_tokens": 40, "thinking_tokens": 3},
            {**base, "job_id": "old", "finished_at": t_b, "usage_scope": "thread_total", "input_tokens": 140,
             "output_tokens": 16, "cache_read_tokens": 50, "thinking_tokens": 4},
            {**base, "job_id": "new", "finished_at": t_b + 1, "usage_scope": "turn", "input_tokens": 20,
             "output_tokens": 3, "thread_usage": {"input_tokens": 160, "output_tokens": 19}},
            {**base, "job_id": "drop", "finished_at": t_b + 2, "usage_scope": "thread_total", "input_tokens": 2},
            {**base, "job_id": "missing", "finished_at": t_b + 3},
            {**base, "job_id": "gap", "finished_at": t_b + 4, "usage_scope": "thread_total", "input_tokens": 90},
            {**base, "job_id": "fresh", "finished_at": t_b + 5, "thread_id": "different", "parent_job_id": "new",
             "input_tokens": 4, "output_tokens": 1},
        ]
        (history / "jobs-202612.jsonl").write_text("".join(json.dumps(row) + "\n" for row in reversed(rows)), "utf-8")
        normalized, _, _ = load_metrics(history)
        assert [row.get("input_tokens") for row in normalized] == [100, 40, 20, None, None, None, 4]
        assert (normalized[1]["cache_read_tokens"], normalized[1]["thinking_tokens"]) == (10, 1)
        assert normalized[1]["thread_usage"]["input_tokens"] == 140
        window = build_report(normalized, [], {}, since_ts=t_b, now_ts=t_b + 10)["window_summary"]
        assert (window["total_tokens"], window["usage_unknown_jobs"]) == (74, 3)
        resume_dir = tmp / "resumes" / "after-gap"
        resume_dir.mkdir(parents=True)
        (resume_dir / "result.json").write_text(json.dumps({
            **base, "started_at": t_b + 6, "finished_at": t_b + 7,
            "usage_scope": "thread_total", "usage": {"input_tokens": 110},
        }), "utf-8")
        run_backfill(resume_dir.parent, None, history)
        appended = json.loads((history / "jobs-202612.jsonl").read_text("utf-8").splitlines()[-1])
        assert (appended["input_tokens"], appended["thread_usage"]) == (20, {"input_tokens": 110})
        assert load_metrics(history)[0][-1]["input_tokens"] == 20

        jobs_fixture = [
            # Window A: 2 overlapping exec jobs for session-1 -> [0, 200] & [100, 300]:
            # sum=400s, union=300s -> active_avg = 400/300 = 1.333, peak = 2
            {
                "schema_v": 1, "job_id": "20261204-100000-000001", "source": "live",
                "owner": "session-1", "job_kind": "exec", "write": True,
                "engine": "gemini", "model": "gemini-4-neon-high", "agy_account": "acc_a",
                "account_switches": 0, "dispatcher_version": "0.9.242", "dispatcher_revision": "aaaa1111bbbb",
                "started_at": t_a, "finished_at": t_a + 200.0, "first_running_at": t_a + 20.0,
                "wall_duration_s": 200.0, "lock_wait_s": 10.0, "engine_wait_s": 10.0, "retry_wait_s": 0.0,
                "exec_duration_s": 180.0, "status": "completed", "infra_failure": False, "attempts": 1,
                "update_steps_events": 4, "update_steps_calls": None, "speculative_on": [],
            },
            {
                "schema_v": 1, "job_id": "20261204-100140-000002", "source": "live",
                "owner": "session-1", "job_kind": "exec", "write": True,
                "engine": "gemini", "model": "gemini-4-neon-high", "agy_account": "acc_a",
                "account_switches": 0, "dispatcher_version": "0.9.242", "dispatcher_revision": "aaaa1111bbbb",
                "parent_job_id": "20261204-100000-000001",
                "started_at": t_a + 100.0, "finished_at": t_a + 300.0, "first_running_at": t_a + 100.0,
                "wall_duration_s": 200.0, "lock_wait_s": 0.0, "engine_wait_s": 0.0, "retry_wait_s": 0.0,
                "exec_duration_s": 200.0, "status": "completed", "infra_failure": False, "attempts": 1,
                "update_steps_events": 6, "update_steps_calls": None, "speculative_on": [],
            },
            # Window B: 2 faster exec jobs (wall 100s, 140s -> p50 = 120s; exec 90s, 130s -> p50 = 110s)
            # + 1 verify job (wall 60s) overlapping the 2nd exec job
            {
                "schema_v": 1, "job_id": "20261205-100000-000003", "source": "live",
                "owner": "session-2", "job_kind": "exec", "write": True,
                "engine": "gemini", "model": "gemini-4-neon-high", "agy_account": "acc_b",
                "account_switches": 0, "dispatcher_version": "0.9.243", "dispatcher_revision": "cccc2222dddd",
                "started_at": t_b, "finished_at": t_b + 100.0, "first_running_at": t_b + 10.0,
                "wall_duration_s": 100.0, "lock_wait_s": 0.0, "engine_wait_s": 10.0, "retry_wait_s": 0.0,
                "exec_duration_s": 90.0, "status": "completed", "infra_failure": False, "attempts": 1,
                "update_steps_events": 2, "update_steps_calls": None, "speculative_on": [],
            },
            {
                "schema_v": 1, "job_id": "20261205-100200-000004", "source": "live",
                "owner": "session-2", "job_kind": "exec", "write": True,
                "engine": "gemini", "model": "gemini-4-neon-high", "agy_account": "acc_b",
                "account_switches": 1, "dispatcher_version": "0.9.243", "dispatcher_revision": "cccc2222dddd",
                "started_at": t_b + 120.0, "finished_at": t_b + 260.0, "first_running_at": t_b + 130.0,
                "wall_duration_s": 140.0, "lock_wait_s": 0.0, "engine_wait_s": 0.0, "retry_wait_s": 10.0,
                "exec_duration_s": 130.0, "status": "completed", "infra_failure": False, "attempts": 2,
                "update_steps_events": 2, "update_steps_calls": None, "speculative_on": [],
            },
            {
                "schema_v": 1, "job_id": "20261205-100210-000005", "source": "live",
                "owner": "session-2", "job_kind": "verify", "write": False,
                "verification_of": "20261205-100000-000003",
                "engine": "gemini", "model": "gemini-4-neon-high", "agy_account": "acc_b",
                "account_switches": 0, "dispatcher_version": "0.9.243", "dispatcher_revision": "cccc2222dddd",
                "started_at": t_b + 150.0, "finished_at": t_b + 210.0, "first_running_at": t_b + 150.0,
                "wall_duration_s": 60.0, "lock_wait_s": 0.0, "engine_wait_s": 0.0, "retry_wait_s": 0.0,
                "exec_duration_s": 60.0, "status": "completed", "infra_failure": False, "attempts": 1,
                "update_steps_events": 2, "update_steps_calls": None, "speculative_on": [],
            },
            {
                "schema_v": 1, "job_id": "20261205-100500-000006", "source": "live",
                "owner": "session-2", "job_kind": "exec", "write": True,
                "engine": "gemini", "model": "gemini-4-neon-high", "agy_account": "acc_b",
                "account_switches": 0, "dispatcher_version": "0.9.243", "dispatcher_revision": "cccc2222dddd",
                "started_at": t_b + 300.0, "finished_at": t_b + 320.0, "first_running_at": t_b + 300.0,
                "wall_duration_s": 20.0, "lock_wait_s": 0.0, "engine_wait_s": 0.0, "retry_wait_s": 0.0,
                "exec_duration_s": 20.0, "status": "failed", "error_kind": "rate_limit", "infra_failure": True,
                "attempts": 1, "update_steps_events": 0, "update_steps_calls": None, "speculative_on": [],
            },
        ]
        reviews_fixture = [
            {"schema_v": 1, "job_id": "20261204-100000-000001", "source": "live",
             "reviewed_at": t_a + 210.0, "reviewer": "session-1", "status": "needs_changes", "review_index": 1},
            {"schema_v": 1, "job_id": "20261205-100000-000003", "source": "live",
             "reviewed_at": t_b + 220.0, "reviewer": "session-2", "status": "verified", "review_index": 1},
        ]

        (metrics_dir / "jobs-202612.jsonl").write_text(
            "\n".join(json.dumps(r) for r in jobs_fixture) + "\n{corrupt line\n",
            encoding="utf-8",
        )
        (metrics_dir / "reviews-202612.jsonl").write_text(
            "\n".join(json.dumps(r) for r in reviews_fixture) + "\n",
            encoding="utf-8",
        )

        jobs, reviews, meta = load_metrics(metrics_dir)
        assert len(jobs) == 6 and len(reviews) == 2 and meta["malformed_lines"] == 1

        # Verify Window A concurrency, rework split, self_blocked, p50
        rep_a = build_report(jobs, reviews, {}, now_ts=t_a + 3600.0, since_ts=t_a, until_ts=t_a + 3600.0, by="hour")
        assert rep_a["window_summary"]["completed"] == 2
        assert rep_a["window_summary"]["exec_wall_p50_s"] == 200.0
        assert rep_a["window_summary"]["exec_pure_p50_s"] == 190.0
        assert rep_a["concurrency"]["overall_inflight"]["peak"] == 2
        assert abs(rep_a["concurrency"]["overall_inflight"]["active_avg"] - round(400.0 / 300.0, 3)) < 1e-6
        assert rep_a["rework"]["rework_jobs"] == 1
        assert abs(rep_a["rework"]["rework_job_rate"] - 0.5) < 1e-9
        assert rep_a["rework"]["true_rework_jobs"] == 1
        assert abs(rep_a["rework"]["true_rework_rate"] - 0.5) < 1e-9
        assert rep_a["rework"]["continuation_jobs"] == 0
        assert abs(rep_a["rework"]["continuation_rate"] - 0.0) < 1e-9
        assert rep_a["rework"]["self_blocked_jobs"] == 0
        assert abs(rep_a["rework"]["self_blocked_rate"] - 0.0) < 1e-9
        assert abs(rep_a["rework"]["verify_rejection_rate"] - 1.0) < 1e-9

        # Verify split of true_rework vs continuation & self_blocked across all branches
        t_c = parse_local_ts("2026-12-06T10:00:00")
        split_jobs = [
            # Chain 1: root1 (codex_review needs_changes, later closed accepted_deviations; self blocked=1) -> child1 (true_rework)
            {"schema_v": 1, "job_id": "20261206-100000-aa0001", "source": "live", "owner": "s", "job_kind": "exec",
             "status": "completed", "infra_failure": False, "dispatcher_version": "0.9.247",
             "started_at": t_c, "finished_at": t_c + 10.0, "wall_duration_s": 10.0,
             "criteria_counts": {"met": 1, "not_met": 0, "blocked": 1}},
            {"schema_v": 1, "job_id": "20261206-100020-aa0002", "source": "live", "owner": "s", "job_kind": "exec",
             "parent_job_id": "20261206-100000-aa0001", "status": "completed", "infra_failure": False,
             "dispatcher_version": "0.9.247", "started_at": t_c + 20.0, "finished_at": t_c + 30.0,
             "wall_duration_s": 10.0, "criteria_counts": {"met": 2, "not_met": 0, "blocked": 0}},
            # Chain 2: root2 (verified) -> child2 (continuation) -> child2b (after accepted_deviations -> continuation)
            {"schema_v": 1, "job_id": "20261206-100100-bb0001", "source": "live", "owner": "s", "job_kind": "exec",
             "status": "completed", "infra_failure": False, "dispatcher_version": "0.9.247",
             "started_at": t_c + 60.0, "finished_at": t_c + 70.0, "wall_duration_s": 10.0,
             "criteria_counts": {"met": 3, "not_met": 0, "blocked": 0}},
            {"schema_v": 1, "job_id": "20261206-100120-bb0002", "source": "live", "owner": "s", "job_kind": "exec",
             "parent_job_id": "20261206-100100-bb0001", "status": "completed", "infra_failure": False,
             "dispatcher_version": "0.9.247", "started_at": t_c + 80.0, "finished_at": t_c + 90.0,
             "wall_duration_s": 10.0, "criteria_counts": {"met": 2, "not_met": 0, "blocked": 1}},
            {"schema_v": 1, "job_id": "20261206-100140-bb0003", "source": "live", "owner": "s", "job_kind": "exec",
             "parent_job_id": "20261206-100120-bb0002", "status": "completed", "infra_failure": False,
             "dispatcher_version": "0.9.247", "started_at": t_c + 100.0, "finished_at": t_c + 110.0,
             "wall_duration_s": 10.0, "criteria_counts": {"met": 3, "not_met": 0, "blocked": 0}},
            # Chain 3: root3 (no review, verify job has not_met=1) -> child3 (true_rework)
            {"schema_v": 1, "job_id": "20261206-100200-cc0001", "source": "live", "owner": "s", "job_kind": "exec",
             "status": "completed", "infra_failure": False, "dispatcher_version": "0.9.247",
             "started_at": t_c + 120.0, "finished_at": t_c + 130.0, "wall_duration_s": 10.0,
             "criteria_counts": {"met": 3, "not_met": 0, "blocked": 0}},
            {"schema_v": 1, "job_id": "20261206-100210-cc00v1", "source": "live", "owner": "s", "job_kind": "verify",
             "write": False, "verification_of": "20261206-100200-cc0001", "status": "completed",
             "infra_failure": False, "dispatcher_version": "0.9.247",
             "started_at": t_c + 131.0, "finished_at": t_c + 135.0, "wall_duration_s": 4.0,
             "criteria_counts": {"met": 2, "not_met": 1, "blocked": 0}},
            {"schema_v": 1, "job_id": "20261206-100220-cc0002", "source": "live", "owner": "s", "job_kind": "exec",
             "parent_job_id": "20261206-100200-cc0001", "status": "completed", "infra_failure": False,
             "dispatcher_version": "0.9.247", "started_at": t_c + 140.0, "finished_at": t_c + 150.0,
             "wall_duration_s": 10.0, "criteria_counts": {"met": 3, "not_met": 0, "blocked": 0}},
        ]
        split_reviews = [
            {"schema_v": 1, "job_id": "20261206-100000-aa0001", "source": "live",
             "reviewed_at": t_c + 15.0, "reviewer": "s", "status": "needs_changes", "review_index": 1},
            {"schema_v": 1, "job_id": "20261206-100000-aa0001", "source": "live",
             "reviewed_at": t_c + 35.0, "reviewer": "s", "status": "accepted_deviations", "review_index": 2},
            {"schema_v": 1, "job_id": "20261206-100100-bb0001", "source": "live",
             "reviewed_at": t_c + 75.0, "reviewer": "s", "status": "verified", "review_index": 1},
            {"schema_v": 1, "job_id": "20261206-100120-bb0002", "source": "live",
             "reviewed_at": t_c + 95.0, "reviewer": "s", "status": "accepted_deviations", "review_index": 1},
        ]
        rep_split = build_report(
            split_jobs, split_reviews, {}, now_ts=t_c + 3600.0, since_ts=t_c, until_ts=t_c + 3600.0, by="day",
        )
        rw_s = rep_split["rework"]
        # 7 exec completed jobs: 4 chained (2 true_rework: aa0002, cc0002; 2 continuation: bb0002, bb0003); 2 self_blocked (aa0001, bb0002)
        assert rw_s["exec_non_infra_jobs"] == 7
        assert rw_s["rework_jobs"] == 4
        assert rw_s["true_rework_jobs"] == 2
        assert rw_s["continuation_jobs"] == 2
        assert rw_s["unclassified_rework_jobs"] == 0
        assert abs(rw_s["true_rework_rate"] - 2 / 7) < 1e-9
        assert abs(rw_s["continuation_rate"] - 2 / 7) < 1e-9
        assert rw_s["self_blocked_jobs"] == 2
        assert abs(rw_s["self_blocked_rate"] - 2 / 7) < 1e-9
        assert abs(rep_split["overviews"][0]["true_rework_rate"] - 2 / 7) < 1e-9
        assert abs(rep_split["overviews"][0]["continuation_rate"] - 2 / 7) < 1e-9
        assert abs(rep_split["overviews"][0]["self_blocked_rate"] - 2 / 7) < 1e-9

        # Verify Window B p50, throughput, verify overlap, failures
        rep_b = build_report(jobs, reviews, {}, now_ts=t_b + 3600.0, since_ts=t_b, until_ts=t_b + 3600.0, by="hour")
        assert rep_b["window_summary"]["completed"] == 3
        assert rep_b["window_summary"]["completed_per_active_hour"] == 3.0
        assert rep_b["window_summary"]["exec_wall_p50_s"] == 120.0
        assert rep_b["window_summary"]["exec_pure_p50_s"] == 110.0
        assert rep_b["window_summary"]["verify_wall_p50_s"] == 60.0
        assert abs(rep_b["concurrency"]["verify_overlap_rate"] - 1.0) < 1e-9
        assert rep_b["failures"]["failed_total"] == 1
        assert rep_b["failures"]["failed_infra"] == 1

        # Verify cross-day job started on 12-04 23:50 and finished on 12-05 00:10 does NOT leak 12-04 23:00 into 12-05 active_hours
        t_cross_start = parse_local_ts("2026-12-04T23:50:00")
        t_cross_end = parse_local_ts("2026-12-05T00:10:00")
        t_day_start = parse_local_ts("2026-12-05T00:00:00")
        t_day_end = parse_local_ts("2026-12-06T00:00:00")
        cross_job = {
            "schema_v": 1, "job_id": "20261204-235000-000099", "source": "live",
            "owner": "session-3", "job_kind": "exec", "write": True,
            "engine": "gemini", "model": "gemini-4-neon-high", "agy_account": "acc_b",
            "started_at": t_cross_start, "finished_at": t_cross_end,
            "wall_duration_s": 1200.0, "status": "completed", "infra_failure": False,
        }
        rep_cross = build_report(
            [cross_job], [], {}, now_ts=t_day_end, since_ts=t_day_start, until_ts=t_day_end, by="day",
        )
        assert rep_cross["daily"][0]["active_hours"] == 1, f"expected 1 active hour, got {rep_cross['daily'][0]['active_hours']}"

        # Verify --compare by version
        cmp_ver = compute_compare(jobs, reviews, ["version"])
        assert cmp_ver["mode"] == "version"
        assert cmp_ver["baseline_label"] == "0.9.242@aaaa1111"
        assert cmp_ver["target_label"] == "0.9.243@cccc2222"
        wall_row = next(r for r in cmp_ver["rows"] if r["metric"] == "exec_wall_p50_s")
        assert wall_row["baseline"] == 200.0 and wall_row["target"] == 120.0
        assert abs(wall_row["delta"] - (-80.0)) < 1e-9
        assert abs(wall_row["pct_change"] - (-0.4)) < 1e-9

        # Verify --compare by two time ranges
        cmp_time = compute_compare(jobs, reviews, ["2026-12-04T10:00..2026-12-04T11:00", "2026-12-05T10:00..2026-12-05T11:00"])
        assert cmp_time["mode"] == "time_range"
        pure_row = next(r for r in cmp_time["rows"] if r["metric"] == "exec_pure_p50_s")
        assert pure_row["baseline"] == 190.0 and pure_row["target"] == 110.0

        # Verify backfill from synthetic jobs/ + listing-cache/
        bf_jobs_dir = tmp / "jobs"
        bf_cache_dir = tmp / "listing-cache"
        bf_out_dir = tmp / "bf_metrics"
        j1 = bf_jobs_dir / "20261205-090000-111111"
        j1.mkdir(parents=True)
        (j1 / "args.json").write_text(json.dumps({
            "engine": "gemini", "model": "gemini-4-neon-high",
            "context": {"owner": "s1", "write": True, "dispatcher": {"version": "0.9.243", "revision": "abc12345"}},
        }), encoding="utf-8")
        (j1 / "result.json").write_text(json.dumps({
            "status": "completed", "duration_s": 50.0, "started_at": t_b - 50.0, "finished_at": t_b,
            "usage": {"input_tokens": 12, "output_tokens": 4, "cache_read_tokens": 0, "thinking_tokens": 0,
                      "cached_input_tokens": 6, "reasoning_output_tokens": 3},
        }), encoding="utf-8")
        (j1 / "events.jsonl").write_text(json.dumps({
            "type": "runner.phase", "attempt": 1, "phase": "gemini_running", "time": t_b - 50.0,
        }) + "\n", encoding="utf-8")
        bf_cache_dir.mkdir()
        cache_file = bf_cache_dir / "20261204-080000-222222.json"
        cache_file.write_text(json.dumps({
            "value": {"status": "completed", "duration_s": 80.0, "context": {"owner": "s1", "write": True}},
            "changed": {"job_id": "20261204-080000-222222", "started_at": t_a - 80.0, "finished_at": t_a,
                        "verification_version_reason": "after_timeout", "usage_scope": "turn", "thread_id": "cache-thread",
                        "thread_usage": {"input_tokens": 52, "output_tokens": 12},
                        "usage": {"input_tokens": 12, "output_tokens": 4, "cached_input_tokens": 6, "reasoning_output_tokens": 3}},
            "dropped": [],
        }), encoding="utf-8")
        bf_res = run_backfill(bf_jobs_dir, bf_cache_dir, bf_out_dir)
        assert bf_res["jobs_from_jobs_dir"] == 1 and bf_res["jobs_from_listing_cache"] == 1
        bf_jobs, _, _ = load_metrics(bf_out_dir)
        by_id = {j["job_id"]: j for j in bf_jobs}
        assert by_id["20261205-090000-111111"]["source"] == "backfill"
        assert by_id["20261205-090000-111111"]["exec_duration_s"] == 50.0
        original = by_id["20261205-090000-111111"]
        assert (original["cache_read_tokens"], original["thinking_tokens"]) == (0, 0)
        recovered = by_id["20261204-080000-222222"]
        assert (recovered["cache_read_tokens"], recovered["thinking_tokens"], recovered["usage_scope"]) == (6, 3, "turn")
        assert recovered["thread_usage"] == {"input_tokens": 52, "output_tokens": 12}
        assert recovered["verification_version_reason"] == "after_timeout"
        (j1 / "result.json").write_text(json.dumps({
            "status": "failed", "commands_run": 3, "verification_version_reason": "before_git_error",
            "usage": {"input_tokens": 12, "output_tokens": 4, "cached_input_tokens": 6, "reasoning_output_tokens": 3},
        }), encoding="utf-8")
        failed, _ = _build_record_from_job_dir(j1)
        assert (failed["commands_run"], failed["cache_read_tokens"], failed["thinking_tokens"]) == (3, 6, 3)
        assert failed["verification_version_reason"] == "before_git_error"
        # Cache-only record must NOT fabricate exec_duration_s or lock_wait_s
        assert by_id["20261204-080000-222222"]["source"] == "backfill"
        assert by_id["20261204-080000-222222"]["exec_duration_s"] is None
        assert by_id["20261204-080000-222222"]["lock_wait_s"] is None
        (j1 / "reviews.json").write_text(json.dumps({
            "history": [{"time": t_b, "reviewer": "tester", "status": "verified"}],
        }), encoding="utf-8")
        late = run_backfill(bf_jobs_dir, bf_cache_dir, bf_out_dir)
        assert late["jobs_total_new"] == 0 and late["reviews_total_new"] == 1
        cached = _safe_read_json(cache_file)
        cached["changed"]["verification"] = {"time": t_b, "reviewer": "tester", "status": "verified"}
        cache_file.write_text(json.dumps(cached), encoding="utf-8")
        late = run_backfill(bf_jobs_dir, bf_cache_dir, bf_out_dir)
        assert late["jobs_total_new"] == 0 and late["reviews_total_new"] == 1
        assert run_backfill(bf_jobs_dir, bf_cache_dir, bf_out_dir)["reviews_total_new"] == 0

    print("selftest OK: quantiles, throughput, concurrency, rework, queue, failures, compare (version & time), and backfill verified.")


# ---------------------------------------------------------------------------
# CLI Entrypoint
# ---------------------------------------------------------------------------

def main(argv: list[str] | None = None) -> int:
    argv = list(sys.argv[1:] if argv is None else argv)

    if argv and argv[0] == "selftest":
        run_selftest()
        return 0

    if argv and argv[0] == "backfill":
        p = argparse.ArgumentParser(prog="dispatch_stats.py backfill",
                                    description="Backfill metrics JSONL ledger from existing jobs/ and listing-cache/.")
        home_default = default_runner_home()
        p.add_argument("--home", type=Path, default=home_default, help="Runner state directory (default: ~/.local/state/codex-runner)")
        p.add_argument("--jobs-dir", type=Path, default=None, help="Override jobs/ directory")
        p.add_argument("--cache-dir", type=Path, default=None, help="Override listing-cache/ directory")
        p.add_argument("--out-dir", type=Path, default=None, help="Output metrics/ directory (default: <home>/metrics)")
        p.add_argument("--dry-run", action="store_true", help="Scan and summarize without writing files")
        p.add_argument("--json", action="store_true", help="Print JSON summary")
        opts = p.parse_args(argv[1:])
        jobs_dir = opts.jobs_dir if opts.jobs_dir is not None else (opts.home / "jobs")
        cache_dir = opts.cache_dir if opts.cache_dir is not None else (opts.home / "listing-cache")
        out_dir = opts.out_dir if opts.out_dir is not None else (opts.home / "metrics")
        summary = run_backfill(jobs_dir, cache_dir, out_dir, dry_run=opts.dry_run)
        if opts.json:
            print(json.dumps(summary, ensure_ascii=False, indent=2))
        else:
            print(f"Backfill {'(dry-run) ' if opts.dry_run else ''}complete -> {summary['out_dir']}")
            print(f"  new jobs: {summary['jobs_total_new']} (jobs/: {summary['jobs_from_jobs_dir']}, listing-cache/: {summary['jobs_from_listing_cache']})")
            print(f"  new reviews: {summary['reviews_total_new']}, skipped existing: {summary['skipped_existing']}")
            print(f"  job months: {', '.join(summary['job_months']) or '-'}")
        return 0

    if argv and argv[0] == "report":
        argv = argv[1:]

    p = argparse.ArgumentParser(
        prog="dispatch_stats.py",
        description="Fixed-definition dispatch speed & quality report (subcommands: report [default], backfill, selftest).",
    )
    p.add_argument("--metrics-dir", type=Path, default=default_runner_home() / "metrics",
                   help="Directory containing jobs-*.jsonl and reviews-*.jsonl")
    p.add_argument("--pool-json", type=Path, default=None,
                   help="Optional read-only pool.json path to resolve agy account aliases")
    p.add_argument("--since", default=None, help="Window start (local time: YYYY-MM-DD, MM-DD, YYYY-MM-DDTHH:MM, or epoch)")
    p.add_argument("--until", default=None, help="Window end (local time; YYYY-MM-DD includes that whole day)")
    p.add_argument("--hours", type=float, default=None, help="Shortcut window length in hours ending at --now/--until")
    p.add_argument("--days", type=float, default=None, help="Shortcut window length in days ending at --now/--until")
    p.add_argument("--now", default=None, help="Override reference 'now' timestamp for reproducible reports")
    p.add_argument("--by", choices=("hour", "day", "both", "none"), default="both", help="Time-series table granularity")
    p.add_argument("--compare", nargs="+", default=None,
                   help="Compare 'version' (auto latest 2 versions), '<verA> <verB>', or '<startA..endA> <startB..endB>'")
    p.add_argument("--json", action="store_true", help="Output full structured JSON")
    p.add_argument("--plain", action="store_true", help="Render plain ASCII tables even if rich is installed")
    opts = p.parse_args(argv)

    now_ts = parse_local_ts(opts.now) if opts.now else time.time()
    until_ts = parse_local_ts(opts.until, end_of_day=bool(opts.until and re.fullmatch(r"(\d{4}-)?\d{2}-\d{2}", opts.until.strip()))) if opts.until else now_ts
    if opts.since:
        since_ts = parse_local_ts(opts.since, end_of_day=False)
    elif opts.hours is not None:
        since_ts = until_ts - opts.hours * 3600.0
    elif opts.days is not None:
        since_ts = until_ts - opts.days * 86400.0
    else:
        since_ts = until_ts - 24 * 3600.0

    jobs, reviews, meta = load_metrics(opts.metrics_dir)
    aliases = load_account_aliases(opts.pool_json)
    report = build_report(
        jobs, reviews, aliases,
        now_ts=now_ts, since_ts=since_ts, until_ts=until_ts,
        by=opts.by, compare_args=opts.compare,
    )
    report["loader"] = meta
    if opts.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        render_report(report, plain=opts.plain)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
