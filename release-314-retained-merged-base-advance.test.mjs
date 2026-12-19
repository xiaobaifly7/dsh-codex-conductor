// node --test --test-timeout=60000 release-314-retained-merged-base-advance.test.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { acquireJobWorktree, ensureIntentBranch, mergeJobToIntent, openWorktree } from './worktree.mjs';

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' });

function makeRepo(t, name) {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), `conductor-r314-${name}-`)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = path.join(dir, 'repo');
  git(dir, 'init', '-q', '-b', 'main', repo);
  git(repo, 'config', 'user.email', 'test@example.com');
  git(repo, 'config', 'user.name', 'Test');
  writeFileSync(path.join(repo, 'README.md'), 'init\n');
  git(repo, 'add', 'README.md');
  git(repo, 'commit', '-q', '-m', 'init');
  return { dir, repo };
}

test('retained dirty slot whose recorded commit is already merged into intent branch advances base on pinned and auto reuse', async (t) => {
  const { repo } = makeRepo(t, 'merged');
  const conv = await openWorktree({ repo, owner: 'session-r3140001-0', maxUntracked: 10 });
  const intent = await ensureIntentBranch({ repo, convBranch: conv.branch, intentId: 'I13', baseBranch: 'main' });

  const slot = await acquireJobWorktree({
    repo,
    convBranch: conv.branch,
    baseCommit: intent.head,
    jobBranch: 'job/r3140001/j1',
    existingSlots: [],
  });
  // Prior job commits cleanly and merges into intent branch, but leaves an untracked file so slot stays retained:dirty.
  writeFileSync(path.join(slot.path, 'delivered.txt'), 'ok\n');
  git(slot.path, 'add', 'delivered.txt');
  git(slot.path, 'commit', '-q', '-m', 'job commit');
  const jobCommit = git(slot.path, 'rev-parse', 'HEAD').trim();
  writeFileSync(path.join(slot.path, 'leftover.tmp'), 'untracked\n');

  const merged = await mergeJobToIntent({
    repo,
    intentBranch: intent.branch,
    jobBranch: slot.branch,
    jobCommit,
    baseCommit: slot.base,
    jobId: '20261219-174631-7eecc2',
  });
  assert.equal(merged.status, 'merged');

  const retainedSlot = {
    slot_id: slot.slot_id,
    path: slot.path,
    repo,
    status: 'retained',
    retained_reason: 'dirty',
    owner: 'j-prev',
    branch: slot.branch,
    base: slot.base, // still pre-commit base!
    commit: jobCommit,
    intent_branch: intent.branch,
    conv_branch: conv.branch,
    inherited_commits: [],
    merge_status: null, // even if a prior failed probe cleared merge_status
  };

  // 1) Pinned reuse (codex_run targeting this retained slot) advances base to HEAD so runner baseline matches.
  const pinned = await acquireJobWorktree({
    repo,
    convBranch: conv.branch,
    baseCommit: intent.head,
    jobBranch: 'job/r3140001/j2',
    existingSlots: [retainedSlot],
    reuseSlot: retainedSlot,
    expectedOwner: 'j-prev',
    autoReuse: false,
  });
  assert.equal(pinned.reused_retained, true);
  assert.equal(pinned.slot_id, slot.slot_id);
  assert.equal(pinned.base, jobCommit);
  assert.equal(pinned.merged_head_rebased, true);
  assert.deepEqual(pinned.inherited_commits, []);

  // 2) autoReuse also advances base instead of skipping the merged-but-dirty slot.
  const auto = await acquireJobWorktree({
    repo,
    convBranch: conv.branch,
    baseCommit: intent.head,
    jobBranch: 'job/r3140001/j3',
    existingSlots: [retainedSlot],
    reuseSlot: retainedSlot,
    expectedOwner: 'j-prev',
    autoReuse: true,
  });
  assert.equal(auto.reused_retained, true);
  assert.equal(auto.base, jobCommit);
  assert.equal(auto.merged_head_rebased, true);
});

test('retained slot with unmerged commit or rogue HEAD != slot.commit is rejected on pinned reuse (while autoResolve stays allowed)', async (t) => {
  const { repo } = makeRepo(t, 'unmerged');
  const conv = await openWorktree({ repo, owner: 'session-r3140002-0', maxUntracked: 10 });
  const intent = await ensureIntentBranch({ repo, convBranch: conv.branch, intentId: 'I13', baseBranch: 'main' });

  const slot = await acquireJobWorktree({
    repo,
    convBranch: conv.branch,
    baseCommit: intent.head,
    jobBranch: 'job/r3140002/j1',
    existingSlots: [],
  });
  writeFileSync(path.join(slot.path, 'unmerged.txt'), 'draft\n');
  git(slot.path, 'add', 'unmerged.txt');
  git(slot.path, 'commit', '-q', '-m', 'unmerged commit');
  const unmergedCommit = git(slot.path, 'rev-parse', 'HEAD').trim();

  const unmergedSlot = {
    slot_id: slot.slot_id,
    path: slot.path,
    repo,
    status: 'retained',
    retained_reason: 'unmerged',
    owner: 'j-unmerged',
    branch: slot.branch,
    base: slot.base,
    commit: unmergedCommit,
    intent_branch: intent.branch,
    conv_branch: conv.branch,
    inherited_commits: [],
  };

  // 1) Pinned non-continuation reuse fails fast instead of passing mismatched base to runner.
  await assert.rejects(
    acquireJobWorktree({
      repo,
      convBranch: conv.branch,
      baseCommit: intent.head,
      jobBranch: 'job/r3140002/j2',
      existingSlots: [unmergedSlot],
      reuseSlot: unmergedSlot,
      expectedOwner: 'j-unmerged',
      autoReuse: false,
    }),
    /偏离登记基线.*尚未并入目标分支/,
  );

  // 2) autoResolve keeps original base without rejecting.
  const ar = await acquireJobWorktree({
    repo,
    convBranch: conv.branch,
    baseCommit: intent.head,
    jobBranch: 'job/r3140002/j3',
    existingSlots: [unmergedSlot],
    reuseSlot: unmergedSlot,
    expectedOwner: 'j-unmerged',
    autoReuse: false,
    autoResolve: true,
  });
  assert.equal(ar.reused_retained, true);
  assert.equal(ar.base, slot.base);
  assert.equal(ar.merged_head_rebased, undefined);

  // 3) Even if merged into intent branch, a rogue HEAD that does not match slot.commit is rejected.
  const merged = await mergeJobToIntent({
    repo,
    intentBranch: intent.branch,
    jobBranch: slot.branch,
    jobCommit: unmergedCommit,
    baseCommit: slot.base,
    jobId: '20261219-180000-rogue0',
  });
  assert.equal(merged.status, 'merged');
  const rogueSlot = { ...unmergedSlot, commit: null };
  await assert.rejects(
    acquireJobWorktree({
      repo,
      convBranch: conv.branch,
      baseCommit: intent.head,
      jobBranch: 'job/r3140002/j4',
      existingSlots: [rogueSlot],
      reuseSlot: rogueSlot,
      expectedOwner: 'j-unmerged',
      autoReuse: false,
    }),
    /偏离登记基线.*尚未并入目标分支/,
  );
});
