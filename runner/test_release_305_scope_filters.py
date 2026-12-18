import os
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import codex_runner as cr


class Release305ScopeFiltersTest(unittest.TestCase):
    def test_agy_scratch_event_path_filters_only_own_conversation_brain(self):
        with tempfile.TemporaryDirectory() as tmp:
            cwd = Path(tmp) / "worktree"
            cwd.mkdir()
            agy_home = Path(tmp) / "agy-home"
            own_conv = "75517fed-1e1c-455f-88e6-dc5727b1693b"
            other_conv = "11111111-2222-3333-4444-555555555555"
            own_scratch = agy_home / ".gemini" / "antigravity-cli" / "brain" / own_conv / "scratch"
            other_scratch = agy_home / ".gemini" / "antigravity-cli" / "brain" / other_conv / "scratch"
            own_scratch.mkdir(parents=True)
            other_scratch.mkdir(parents=True)

            own_file = own_scratch / "run_ev.py"
            own_file.write_text("print('ok')\n", encoding="utf-8")
            deleted_file = own_scratch / "removed.py"
            other_file = other_scratch / "other.py"
            other_file.write_text("print('other')\n", encoding="utf-8")
            outside_file = Path(tmp) / "outside.py"
            outside_file.write_text("secret\n", encoding="utf-8")
            escape_link = own_scratch / "escape.py"
            os.symlink(outside_file, escape_link)

            roots = {str(agy_home / ".gemini" / "antigravity-cli" / "brain" / own_conv)}

            self.assertTrue(cr.agy_scratch_event_path(str(cwd), str(own_file), roots))
            self.assertTrue(cr.agy_scratch_event_path(str(cwd), str(deleted_file), roots))
            self.assertFalse(cr.agy_scratch_event_path(str(cwd), str(other_file), roots))
            self.assertFalse(cr.agy_scratch_event_path(str(cwd), str(outside_file), roots))
            self.assertFalse(cr.agy_scratch_event_path(str(cwd), str(escape_link), roots))
            self.assertFalse(cr.agy_scratch_event_path(str(cwd), str(own_file), set()))

    def test_strip_remote_host_annotation_handles_prefix_and_suffix_safely(self):
        self.assertEqual(
            cr._strip_remote_host_annotation("kali-ai-v2:/usr/local/bin/opsec-emergency-watch.sh"),
            "/usr/local/bin/opsec-emergency-watch.sh",
        )
        self.assertEqual(
            cr._strip_remote_host_annotation("/opt/tiangeai/config.yaml (kali-ai-v2)"),
            "/opt/tiangeai/config.yaml",
        )
        # Single-letter Windows drives, URLs, and relative files with parens remain untouched
        self.assertEqual(cr._strip_remote_host_annotation("C:/Users/apple/a.txt"), "C:/Users/apple/a.txt")
        self.assertEqual(cr._strip_remote_host_annotation("https://example.com/a"), "https://example.com/a")
        self.assertEqual(cr._strip_remote_host_annotation("tools/note (1).md"), "tools/note (1).md")

    def test_files_changed_and_out_of_scope_paths_respect_remote_annotations(self):
        with tempfile.TemporaryDirectory() as tmp:
            cwd = Path(tmp) / "repo"
            (cwd / "tools" / "local").mkdir(parents=True)
            (cwd / "tools" / "local" / "report.md").write_text("ok\n", encoding="utf-8")
            scope_paths = [
                str(cwd / "tools" / "local"),
                "/usr/local/bin/opsec-emergency-watch.sh",
                "/opt/tiangeai/config.yaml",
            ]
            reported = [
                "tools/local/report.md",
                "kali-ai-v2:/usr/local/bin/opsec-emergency-watch.sh",
                "/opt/tiangeai/config.yaml (kali-ai-v2)",
                "kali-ai-v2:/etc/shadow",
                "/etc/passwd (kali-ai-v2)",
            ]
            res = cr.files_changed(
                str(cwd),
                before={},
                event_changes=[],
                reported=reported,
                scope_paths=scope_paths,
            )
            oos = res.get("out_of_scope", [])
            self.assertNotIn("kali-ai-v2:/usr/local/bin/opsec-emergency-watch.sh", oos)
            self.assertNotIn("/opt/tiangeai/config.yaml (kali-ai-v2)", oos)
            self.assertIn("kali-ai-v2:/etc/shadow", oos)
            self.assertIn("/etc/passwd (kali-ai-v2)", oos)

            # Historical out_of_scope_paths check
            hist_oos = cr.out_of_scope_paths({
                "cwd": str(cwd),
                "scope_paths": scope_paths,
                "files_changed": [
                    {"path": "kali-ai-v2:/usr/local/bin/opsec-emergency-watch.sh", "change": "modified"},
                    {"path": "/opt/tiangeai/config.yaml (kali-ai-v2)", "change": "modified"},
                    {"path": "kali-ai-v2:/etc/shadow", "change": "modified"},
                ],
            })
            self.assertEqual(hist_oos, ["kali-ai-v2:/etc/shadow"])


if __name__ == "__main__":
    unittest.main()
