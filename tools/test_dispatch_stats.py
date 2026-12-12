import json
from pathlib import Path
import tempfile
import unittest

import dispatch_stats as stats
import codex_runner as runner


class DispatchUsageTest(unittest.TestCase):
    def test_live_and_backfill_separate_unterminated_ledger_records(self):
        timestamp = 1_800_000_000
        month = stats._month_for_ts(timestamp)
        for live in (True, False):
            for complete in (False, True):
                with self.subTest(live=live, complete=complete), tempfile.TemporaryDirectory() as directory:
                    root = Path(directory)
                    metrics = root / "metrics"
                    metrics.mkdir()
                    tail = b'{"job_id":"prior"}' if complete else b'{"job_id":"unfinished'
                    for kind in ("jobs", "reviews"):
                        (metrics / f"{kind}-{month}.jsonl").write_bytes(tail)
                    job = root / "jobs" / "next"
                    job.mkdir(parents=True)
                    result = {"job_id": job.name, "status": "completed", "finished_at": timestamp}
                    review = {"status": "verified", "time": timestamp}
                    if live:
                        runner.append_job_metrics(job, result)
                        runner.append_review_metrics(job, job.name, review, 1)
                    else:
                        (job / "result.json").write_text(json.dumps(result), encoding="utf-8")
                        (job / "reviews.json").write_text(json.dumps({"history": [review]}), encoding="utf-8")
                        stats.run_backfill(job.parent, None, metrics)
                    jobs, reviews, info = stats.load_metrics(metrics)
                    expected = ["prior", "next"] if complete else ["next"]
                    self.assertEqual([row["job_id"] for row in jobs], expected)
                    self.assertEqual([row["job_id"] for row in reviews], expected)
                    self.assertEqual(info["malformed_lines"], 0 if complete else 2)
                    for kind in ("jobs", "reviews"):
                        self.assertTrue((metrics / f"{kind}-{month}.jsonl").read_bytes().startswith(tail + b"\n"))

    def test_fresh_retry_keeps_original_thread_baseline_in_metrics(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            jobs, cache, metrics = root / "jobs", root / "cache", root / "metrics"
            cache.mkdir()
            base = {"status": "completed", "thread_id": "original", "engine": "codex"}
            for index, (name, tokens) in enumerate((("first", 100), ("retry", 10), ("resumed", 130),
                                                   ("other", 5), ("continued", 160))):
                row = {**base, "finished_at": 1000 + index, "usage": {"input_tokens": tokens}}
                if name in ("resumed", "continued"):
                    row["usage_scope"] = "thread_total"
                if name in ("retry", "other"):
                    row["usage_thread_id"] = name
                if name == "other":
                    (cache / "other.json").write_text(json.dumps({"value": row}), encoding="utf-8")
                else:
                    job = jobs / name
                    job.mkdir(parents=True)
                    (job / "result.json").write_text(json.dumps(row), encoding="utf-8")
            stats.run_backfill(jobs, cache, metrics)
            rows, _, _ = stats.load_metrics(metrics)
            self.assertEqual([row["input_tokens"] for row in rows], [100, 10, 30, 5, 30])
            self.assertEqual([row["thread_id"] for row in rows], ["original"] * 5)
            self.assertEqual([row.get("usage_thread_id") for row in rows], [None, "retry", None, "other", None])

    def test_sparse_history_does_not_inflate_a_known_turn(self):
        base = {"source": "backfill", "thread_id": "same", "usage_scope": "turn"}
        rows = [
            {"thread_id": "same", "input_tokens": 100},
            {**base, "thread_usage": {"input_tokens": 300}, "input_tokens": 120},
            {**base, "input_tokens": 15},
            {**base, "thread_usage": {"input_tokens": 350}, "input_tokens": 35},
        ]
        stats.normalize_thread_usage(rows)
        self.assertEqual([row["input_tokens"] for row in rows], [100, 120, 15, 35])

    def test_rebases_old_backfill_without_replacing_reported_turns(self):
        base = {"source": "backfill", "thread_id": "same", "usage_scope": "turn"}
        snapshot = {"input_tokens": 300, "total_tokens": 330, "cached_input_tokens": 90,
                    "reasoning_output_tokens": 12}
        rows = [
            {**base, "usage_scope": "thread_total", "input_tokens": 180, "total_tokens": 198,
             "cache_read_tokens": 50, "thinking_tokens": 7},
            {**base, "thread_usage": snapshot, "input_tokens": 200, "total_tokens": 220,
             "cache_read_tokens": 65, "thinking_tokens": 9},
            {**base, "source": "live", "input_tokens": 10, "thread_usage": {"input_tokens": 350}},
            {**base, "input_tokens": 15},
        ]
        for _ in range(2):
            stats.normalize_thread_usage(rows)
            self.assertEqual([row["input_tokens"] for row in rows], [None, 120, 10, 15])
            self.assertEqual((rows[1]["total_tokens"], rows[1]["cache_read_tokens"], rows[1]["thinking_tokens"]),
                             (132, 40, 5))
            self.assertEqual(rows[1]["thread_usage"], snapshot)

    def test_late_backfill_rebases_successor_before_window_filter(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            jobs, cache, metrics = root / "jobs", root / "cache", root / "metrics"
            middle = stats.parse_local_ts("2026-12-01T00:00:00")
            base = {"status": "completed", "thread_id": "same", "engine": "codex"}
            for name, finished, tokens in (("first", middle - 60, 100), ("third", middle + 60, 300)):
                job = jobs / name
                job.mkdir(parents=True)
                result = {**base, "finished_at": finished, "usage": {"input_tokens": tokens}}
                if name == "third":
                    result["usage_scope"] = "thread_total"
                (job / "result.json").write_text(json.dumps(result), encoding="utf-8")

            self.assertEqual(stats.run_backfill(jobs, None, metrics)["jobs_total_new"], 2)
            rows, _, _ = stats.load_metrics(metrics)
            self.assertEqual([row["input_tokens"] for row in rows], [100, 200])

            cache.mkdir()
            second = {**base, "finished_at": middle, "usage_scope": "thread_total", "usage": {"input_tokens": 180}}
            (cache / "second.json").write_text(json.dumps({"value": second}), encoding="utf-8")
            self.assertEqual(stats.run_backfill(jobs, cache, metrics)["jobs_total_new"], 1)
            rows, _, _ = stats.load_metrics(metrics)
            for start, end, expected in ((-60, 61, 300), (0, 60, 80), (60, 61, 120)):
                with self.subTest(start=start):
                    report = stats.build_report(rows, [], {}, since_ts=middle + start, until_ts=middle + end,
                                                now_ts=middle + 61)
                    self.assertEqual(report["window_summary"]["total_tokens"], expected)
            self.assertEqual([row["input_tokens"] for row in rows], [100, 80, 120])
            self.assertEqual([(row["usage_scope"], row["thread_usage"]) for row in rows[1:]],
                             [("turn", {"input_tokens": 180}), ("turn", {"input_tokens": 300})])
            self.assertEqual(stats.run_backfill(jobs, cache, metrics)["jobs_total_new"], 0)
            self.assertEqual(stats.load_metrics(metrics)[0], rows)


if __name__ == "__main__":
    unittest.main()
