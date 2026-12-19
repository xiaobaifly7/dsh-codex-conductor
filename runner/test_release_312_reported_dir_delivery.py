import os
import shutil
import unittest

import test_codex_runner as _tcr


@unittest.skipUnless(shutil.which("git"), "needs git")
class Release312ReportedDirDeliveryTests(unittest.TestCase):
    def setUp(self):
        self._helper = _tcr.RunnerTests(methodName="setUp")
        self._helper.setUp()
        self.addCleanup(self._helper.tearDown)
        self.addCleanup(self._helper.doCleanups)

    def _setup_backup_branch(self, root, git, rel_files):
        base = git("rev-parse", "HEAD")
        git("checkout", "-b", "backup/slot-test")
        for rel, body in rel_files.items():
            target = root / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(body)
        git("add", "-A")
        git("commit", "-m", "backup snapshot")
        git("checkout", "-")
        self.assertEqual(git("rev-parse", "HEAD"), base)
        return base

    def test_private_worktree_git_checkout_with_reported_dir_commits_without_ambiguous_index(self):
        for case, dir_entry in [
            ("plain_dir", "tools/recover/"),
            ("annotated_dir", "tools/recover/ (3 files restored from backup/slot-test; manifest in evidence/04.txt)"),
        ]:
            with self.subTest(case=case):
                root, _sub, git = self._helper.git_repo(f"r312-{case}")
                restored = {
                    "tools/recover/a.py": b"print('a')\n",
                    "tools/recover/b.ps1": b"Write-Host 'b'\n",
                    "tools/recover/evidence/manifest.json": b'{"ok":true}\n',
                }
                self._setup_backup_branch(root, git, restored)
                # Preexisting untracked file in the same directory must stay preserved, not committed.
                prior = root / "tools/recover/evidence/00_prior.out"
                prior.parent.mkdir(parents=True, exist_ok=True)
                prior.write_bytes(b"prior-untracked")

                def edit():
                    git("checkout", "backup/slot-test", "--", *restored.keys())
                    (root / "tools/recover/RECOVER.md").write_bytes(b"# recovered\n")

                result = self._helper.delivery_job(
                    root, git, edit, cwd=root, gemini=True,
                    scope=["tools/recover/"],
                    command="python3 -c 'import subprocess; subprocess.run([\"git\", \"checkout\", \"backup/slot-test\", \"--\", \"...\"])'",
                    reported=["tools/recover/RECOVER.md", dir_entry],
                    routing={"worktree_job_id": "job"},
                )
                self.assertNotIn("worktree_commit_error", result)
                self.assertTrue(result.get("worktree_commit"), f"{case}: expected automatic worktree_commit")
                committed = set(git("diff", "--name-only", "HEAD^", "HEAD").splitlines())
                self.assertEqual(committed, set(restored.keys()) | {"tools/recover/RECOVER.md"})
                self.assertIn("tools/recover/evidence/00_prior.out", result.get("worktree_preserved_untracked", []))

    def test_reported_dir_guards_root_wildcards_unreported_siblings_hardlinks_and_shared_worktrees(self):
        # 1) Root wildcards ('.', './') must NOT declare unreported files in private worktree.
        root, _sub, git = self._helper.git_repo("r312-root-wildcard")

        def edit_root():
            (root / "tools").mkdir(exist_ok=True)
            (root / "tools/ok.md").write_bytes(b"ok")
            (root / "tools/unreported.md").write_bytes(b"sneaky")

        result = self._helper.delivery_job(
            root, git, edit_root, cwd=root, gemini=True,
            scope=["tools/"], command="Get-Content README",
            reported=[".", "./", "./ (all files)", "tools/ok.md"],
            routing={"worktree_job_id": "job"},
        )
        self.assertEqual(git("diff", "--name-only", "HEAD^", "HEAD").splitlines(), ["tools/ok.md"])
        self.assertEqual(result["worktree_delivery_paths"], ["tools/ok.md"])

        # 2) Sibling file outside reported dir and hardlinked file inside reported dir stay excluded.
        root2, _sub2, git2 = self._helper.git_repo("r312-sibling-hardlink")
        outside_src = root2.parent / "outside-hardlink-src"
        outside_src.write_bytes(b"external")

        def edit_sib():
            (root2 / "tools/declared").mkdir(parents=True)
            (root2 / "tools/other").mkdir(parents=True)
            (root2 / "tools/declared/kept.txt").write_bytes(b"kept")
            os.link(outside_src, root2 / "tools/declared/linked.txt")
            (root2 / "tools/other/nope.txt").write_bytes(b"nope")

        result2 = self._helper.delivery_job(
            root2, git2, edit_sib, cwd=root2, gemini=True,
            scope=["tools/"], command="Get-Content README",
            reported=["tools/declared/ (1 file)"],
            routing={"worktree_job_id": "job"},
        )
        self.assertEqual(git2("diff", "--name-only", "HEAD^", "HEAD").splitlines(), ["tools/declared/kept.txt"])
        self.assertEqual(result2["worktree_delivery_paths"], ["tools/declared/kept.txt"])

        # 3) Shared worktree (no worktree_job_id) must NOT auto-deliver from reported dir without command/patch evidence.
        root3, _sub3, git3 = self._helper.git_repo("r312-shared")

        def edit_shared():
            (root3 / "tools/declared").mkdir(parents=True)
            (root3 / "tools/declared/unverified.txt").write_bytes(b"shared")

        result3 = self._helper.delivery_job(
            root3, git3, edit_shared, cwd=root3, gemini=True,
            scope=["tools/"], command="Get-Content README",
            reported=["tools/declared/"],
            routing={},
        )
        self.assertNotIn("worktree_commit", result3)
        self.assertEqual(result3["worktree_delivery_paths"], [])


if __name__ == "__main__":
    unittest.main()
