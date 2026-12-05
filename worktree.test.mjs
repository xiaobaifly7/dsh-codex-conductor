import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  acquireJobWorktree, checkoutVerifyWorktree, clearIgnoredCache, closeWorktree, jobWorktreeStatus,
  mergeJobToConv, mergeWorktree, openWorktree, recycleJobWorktree, relocate, relocateText, repoFor,
  sharedIgnoredOverlap, slotState, syncIgnored, worktreeStatus,
} from './worktree.mjs';

const tmp = realpathSync(mkdtempSync(path.join(tmpdir(), 'conductor-worktree-test-')));
after(() => rmSync(tmp, { recursive: true, force: true }));
const git = (dir, ...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' });
const commitAll = (dir, message) => { git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', message); };

function repo(name) {
  const root = path.join(tmp, name, 'repo');
  mkdirSync(path.join(root, 'src'), { recursive: true });
  mkdirSync(path.join(root, 'vm'), { recursive: true });
  // Ignore shared directories by name so POSIX symlinks match the Windows junction fixture.
  writeFileSync(path.join(root, '.gitignore'), 'vm\nsrc/dump\n*.bin\n');
  writeFileSync(path.join(root, 'src', 'a.txt'), 'one\ntwo\n');
  writeFileSync(path.join(root, 'vm', 'disk.vhdx'), 'shared material\n');
  writeFileSync(path.join(root, 'src', 'blob.bin'), 'ignored file\n');
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'core.autocrlf', 'false');
  commitAll(root, 'base');
  return root;
}

test('paths and task text move from the repository into the worktree, and nothing else does', () => {
  assert.equal(repoFor(['D:\\work\\opsec'], ['d:/WORK/opsec/10-audit']), 'D:\\work\\opsec');
  assert.equal(repoFor(['D:\\work\\opsec'], ['D:\\work\\opsec2', '/mnt/d/work/other']), undefined);
  assert.equal(repoFor(['D:\\work\\opsec'], ['/mnt/d/work/opsec/x']), 'D:\\work\\opsec');
  const text = '改 D:\\work\\opsec\\a.py 和 D:/work/opsec/b.md，读 /mnt/d/work/opsec/c；不碰 D:\\work\\opsec2\\d 与 D:\\work\\opsec。';
  assert.equal(relocateText(text, 'D:\\work\\opsec', 'D:\\work\\worktree-space\\opsec\\abcd1234'),
    '改 D:\\work\\worktree-space\\opsec\\abcd1234\\a.py 和 D:/work/worktree-space/opsec/abcd1234/b.md，读 /mnt/d/work/worktree-space/opsec/abcd1234/c；' +
    '不碰 D:\\work\\opsec2\\d 与 D:\\work\\worktree-space\\opsec\\abcd1234。');
  const root = path.join(tmp, 'r');
  assert.equal(relocate(path.join(root, 'src', 'x.py'), root, path.join(tmp, 'w')), path.join(tmp, 'w', 'src', 'x.py'));
  assert.equal(relocate(path.join(tmp, 'elsewhere'), root, path.join(tmp, 'w')), path.join(tmp, 'elsewhere'));
});

test('a conversation worktree shares ignored material, merges back after a trial merge, and closes without touching the material', async () => {
  const root = repo('flow');
  const first = await openWorktree({ repo: root, owner: 'session-aaaa1111-0000', maxUntracked: 10 });
  assert.equal(first.branch, 'conv/aaaa1111');
  assert.equal(first.base_branch, 'main');
  assert.equal(first.path, path.join(tmp, 'flow', 'conversation-worktrees', 'repo', 'aaaa1111'));
  assert.deepEqual(first.links, ['vm']);
  // Also verify the runner's explicit link exclusions, independent of the fixture's .gitignore.
  const excludes = path.join(root, '.git', 'worktrees', 'aaaa1111', 'conversation-links.exclude');
  assert.equal(readFileSync(excludes, 'utf8'), '/vm\n');
  git(first.path, '-c', `core.excludesFile=${excludes}`, 'check-ignore', '-q', 'vm');
  assert.equal(first.hardlinks, 1);
  // Material is shared, not copied: a write through the link lands in the main checkout.
  writeFileSync(path.join(first.path, 'vm', 'out.log'), 'from the worktree\n');
  assert.equal(readFileSync(path.join(root, 'vm', 'out.log'), 'utf8'), 'from the worktree\n');
  writeFileSync(path.join(first.path, 'src', 'a.txt'), 'one\nTWO\n');
  writeFileSync(path.join(first.path, 'src', 'new.txt'), 'new\n');
  commitAll(first.path, 'work');
  assert.deepEqual(git(first.path, 'show', '--name-only', '--format=', 'HEAD').trim().split('\n').sort(), ['src/a.txt', 'src/new.txt']);

  // A second conversation edits the same line: the first merges, the second gets the conflict in its own worktree.
  const second = await openWorktree({ repo: root, owner: 'session-bbbb2222-0000', maxUntracked: 10 });
  writeFileSync(path.join(second.path, 'src', 'a.txt'), 'one\nzwei\n');
  commitAll(second.path, 'other work');
  const before = git(root, 'rev-parse', 'HEAD').trim();
  const tip = git(root, 'rev-parse', first.branch).trim();
  const merged = await mergeWorktree({ repo: root, ...first });
  assert.equal(merged.status, 'merged');
  assert.equal(merged.commits, 1);
  // A real merge commit (built from the trial tree, then fast-forwarded to): the old main first, the conversation second.
  assert.equal(git(root, 'rev-parse', 'HEAD').trim(), merged.commit);
  assert.deepEqual(git(root, 'rev-list', '--parents', '-n', '1', 'HEAD').trim().split(' ').slice(1),
    [before, tip]);
  assert.equal(git(root, 'log', '-1', '--format=%s').trim(), '合并对话 worktree conv/aaaa1111（1 个提交）');
  assert.equal(git(root, 'status', '--porcelain').trim(), '', 'index and files follow the merge');
  assert.equal(readFileSync(path.join(root, 'src', 'new.txt'), 'utf8'), 'new\n');
  assert.equal(merged.synced, true);
  const conflict = await mergeWorktree({ repo: root, ...second });
  assert.deepEqual([conflict.status, conflict.files], ['conflict', ['src/a.txt']]);
  assert.equal(readFileSync(path.join(root, 'src', 'a.txt'), 'utf8'), 'one\nTWO\n', 'the main checkout is untouched by the conflict');
  assert.match(readFileSync(path.join(second.path, 'src', 'a.txt'), 'utf8'), /^<{7} /m);
  assert.equal((await mergeWorktree({ repo: root, ...second })).pending, true);
  writeFileSync(path.join(second.path, 'src', 'a.txt'), 'one\nTWO zwei\n');
  git(second.path, 'add', '-A');
  git(second.path, 'commit', '-q', '--no-edit');

  // Uncommitted edits in the main checkout that overlap the incoming files block the merge; unrelated ones do not.
  writeFileSync(path.join(root, 'src', 'a.txt'), 'local edit\n');
  const blocked = await mergeWorktree({ repo: root, ...second });
  assert.deepEqual([blocked.status, blocked.reason, blocked.files], ['blocked', 'checkout_dirty_overlap', ['src/a.txt']]);
  git(root, 'checkout', '--', 'src/a.txt');
  writeFileSync(path.join(root, 'notes.md'), 'unrelated, untracked\n');
  const again = await mergeWorktree({ repo: root, ...second });
  assert.equal(again.status, 'merged');
  assert.equal(readFileSync(path.join(root, 'src', 'a.txt'), 'utf8'), 'one\nTWO zwei\n');
  assert.equal(readFileSync(path.join(root, 'notes.md'), 'utf8'), 'unrelated, untracked\n');

  // Nothing left to merge; close drops the links (never the material), the worktree and the merged branch.
  assert.equal((await mergeWorktree({ repo: root, ...first })).status, 'nothing');
  assert.deepEqual((await worktreeStatus({ repo: root, ...first })), { exists: true, dirty: 0, ahead: 0, merging: false });
  const closed = await closeWorktree({ repo: root, ...first });
  assert.deepEqual([closed.status, closed.branch_deleted], ['closed', true]);
  assert.equal(existsSync(first.path), false);
  assert.equal(readFileSync(path.join(root, 'vm', 'disk.vhdx'), 'utf8'), 'shared material\n');
  assert.equal(readFileSync(path.join(root, 'vm', 'out.log'), 'utf8'), 'from the worktree\n');
  assert.ok(lstatSync(path.join(second.path, 'vm')).isSymbolicLink());
});

test('a main checkout full of untracked files, a detached HEAD or another branch keeps the conversation in the main checkout', async () => {
  const root = repo('guards');
  for (let i = 0; i < 3; i++) writeFileSync(path.join(root, `loose-${i}.txt`), 'x\n');
  assert.match((await openWorktree({ repo: root, owner: 'session-cccc3333-0', maxUntracked: 2 })).shared, /3 个文件既没纳入 git/);
  const opened = await openWorktree({ repo: root, owner: 'session-cccc3333-0', maxUntracked: 5 });
  writeFileSync(path.join(opened.path, 'src', 'b.txt'), 'b\n');
  commitAll(opened.path, 'b');
  git(root, 'checkout', '-q', '-b', 'side');
  const elsewhere = await mergeWorktree({ repo: root, ...opened });
  assert.deepEqual([elsewhere.status, elsewhere.reason, elsewhere.current], ['blocked', 'target_not_checked_out', 'side']);
  git(root, 'checkout', '-q', '--detach');
  assert.match((await openWorktree({ repo: root, owner: 'session-dddd4444-0', maxUntracked: 5 })).shared, /分离 HEAD/);
  git(root, 'checkout', '-q', 'main');
  writeFileSync(path.join(opened.path, 'src', 'b.txt'), 'uncommitted\n');
  assert.deepEqual((await mergeWorktree({ repo: root, ...opened })).reason, 'worktree_dirty');
  assert.equal((await closeWorktree({ repo: root, ...opened })).reason, 'worktree_dirty');
});

test('closing moves output only the worktree holds back into the main checkout, and stops rather than overwrite a different copy', async () => {
  const root = repo('keep');
  const opened = await openWorktree({ repo: root, owner: 'session-eeee5555-0', maxUntracked: 10 });
  // git worktree remove deletes ignored files with the worktree; these exist only there.
  writeFileSync(path.join(opened.path, 'src', 'scan.bin'), 'scan output\n');
  mkdirSync(path.join(opened.path, 'src', 'dump'));
  writeFileSync(path.join(opened.path, 'src', 'dump', 'one.bin'), 'dump\n');
  const closed = await closeWorktree({ repo: root, ...opened });
  assert.deepEqual([closed.status, closed.moved_back], ['closed', 2]);
  assert.equal(readFileSync(path.join(root, 'src', 'scan.bin'), 'utf8'), 'scan output\n');
  assert.equal(readFileSync(path.join(root, 'src', 'dump', 'one.bin'), 'utf8'), 'dump\n');
  assert.equal(readFileSync(path.join(root, 'src', 'blob.bin'), 'utf8'), 'ignored file\n', 'the untouched hard link is the same file');

  // A tool that rewrites the hard-linked file by replacing it leaves two different copies: keep both, close nothing.
  const other = await openWorktree({ repo: root, owner: 'session-ffff6666-0', maxUntracked: 10 });
  assert.ok(lstatSync(path.join(other.path, 'src', 'dump')).isSymbolicLink(), 'a directory ignored by a file rule is linked whole');
  rmSync(path.join(other.path, 'src', 'blob.bin'));
  writeFileSync(path.join(other.path, 'src', 'blob.bin'), 'rewritten in the worktree\n');
  const blocked = await closeWorktree({ repo: root, ...other });
  assert.deepEqual([blocked.status, blocked.reason, blocked.files], ['blocked', 'ignored_clash', ['src/blob.bin']]);
  assert.equal(readFileSync(path.join(other.path, 'src', 'blob.bin'), 'utf8'), 'rewritten in the worktree\n');
  assert.equal(readFileSync(path.join(root, 'src', 'blob.bin'), 'utf8'), 'ignored file\n');
  rmSync(path.join(other.path, 'src', 'blob.bin'));
  assert.equal((await closeWorktree({ repo: root, ...other })).status, 'closed');
});

test('T1: two non-overlapping per-job worktrees commit independently, merge into conv branch cleanly, and recycle/reuse pool slots', async () => {
  const root = repo('perjob-t1');
  const conv = await openWorktree({ repo: root, owner: 'session-1111aaaa-0', maxUntracked: 10 });
  const convHead0 = git(root, 'rev-parse', conv.branch).trim();

  const slot1 = await acquireJobWorktree({
    repo: root, convBranch: conv.branch, baseCommit: convHead0, jobBranch: 'job/1111aaaa/j1', existingSlots: [],
  });
  const slot2 = await acquireJobWorktree({
    repo: root, convBranch: conv.branch, baseCommit: convHead0, jobBranch: 'job/1111aaaa/j2', existingSlots: [slot1],
  });
  assert.equal(slot1.slot_id, '_j/1');
  assert.equal(slot2.slot_id, '_j/2');
  assert.notEqual(slot1.path, slot2.path);
  assert.ok(lstatSync(path.join(slot1.path, 'vm')).isSymbolicLink());
  assert.ok(lstatSync(path.join(slot2.path, 'vm')).isSymbolicLink());

  // Parallel edits in separate slots: commits do not contaminate each other.
  writeFileSync(path.join(slot1.path, 'src', 'a.txt'), 'one\nA-edit\n');
  commitAll(slot1.path, 'job1: edit a');
  writeFileSync(path.join(slot2.path, 'src', 'b.txt'), 'B-new\n');
  commitAll(slot2.path, 'job2: add b');

  assert.deepEqual(git(slot1.path, 'show', '--name-only', '--format=', 'HEAD').trim().split('\n'), ['src/a.txt']);
  assert.deepEqual(git(slot2.path, 'show', '--name-only', '--format=', 'HEAD').trim().split('\n'), ['src/b.txt']);

  // Merge 1 (fast-forward), then Merge 2 (diverged -> merge-tree + 2-parent merge commit).
  const m1 = await mergeJobToConv({
    repo: root, convPath: conv.path, convBranch: conv.branch,
    jobPath: slot1.path, jobBranch: slot1.branch, jobId: 'J-1', jobBase: slot1.base,
  });
  assert.equal(m1.status, 'merged');
  assert.equal(m1.fast_forward, true);

  const m2 = await mergeJobToConv({
    repo: root, convPath: conv.path, convBranch: conv.branch,
    jobPath: slot2.path, jobBranch: slot2.branch, jobId: 'J-2', jobBase: slot2.base,
  });
  assert.equal(m2.status, 'merged');
  assert.equal(m2.fast_forward, false);
  assert.equal(git(root, 'rev-list', '--parents', '-n', '1', conv.branch).trim().split(' ').slice(1).length, 2);

  // Conversation worktree has both changes intact and clean.
  assert.equal(readFileSync(path.join(conv.path, 'src', 'a.txt'), 'utf8'), 'one\nA-edit\n');
  assert.equal(readFileSync(path.join(conv.path, 'src', 'b.txt'), 'utf8'), 'B-new\n');
  assert.equal(git(conv.path, 'status', '--porcelain').trim(), '');

  // Recycle both slots and verify LRU hot reuse + incremental syncIgnored.
  const r1 = await recycleJobWorktree({
    repo: root, slotPath: slot1.path, convBranch: conv.branch, jobBranch: slot1.branch, links: slot1.links,
  });
  const r2 = await recycleJobWorktree({
    repo: root, slotPath: slot2.path, convBranch: conv.branch, jobBranch: slot2.branch, links: slot2.links,
  });
  assert.equal(r1.status, 'idle');
  assert.equal(r2.status, 'idle');

  // Add a new ignored dir in repo, clear cache, hot-acquire should pick LRU (_j/1) and link new ignored dir.
  mkdirSync(path.join(root, 'src', 'dump'), { recursive: true });
  writeFileSync(path.join(root, 'src', 'dump', 'x.bin'), 'ignored-dir\n');
  clearIgnoredCache(root);
  const idlePool = [
    { ...slot1, status: 'idle', updated_at: '2026-01-01T00:00:01Z' },
    { ...slot2, status: 'idle', updated_at: '2026-01-01T00:00:02Z' },
  ];
  const slot3 = await acquireJobWorktree({
    repo: root, convBranch: conv.branch, jobBranch: 'job/1111aaaa/j3', existingSlots: idlePool,
  });
  assert.equal(slot3.slot_id, '_j/1', 'LRU idle slot is reused first');
  assert.equal(slot3.reused, true);
  assert.equal(readFileSync(path.join(slot3.path, 'src', 'a.txt'), 'utf8'), 'one\nA-edit\n');
  assert.equal(readFileSync(path.join(slot3.path, 'src', 'b.txt'), 'utf8'), 'B-new\n');
  assert.ok(lstatSync(path.join(slot3.path, 'vm')).isSymbolicLink(), 'existing junction survives clean -fd');
  assert.ok(lstatSync(path.join(slot3.path, 'src', 'dump')).isSymbolicLink(), 'new ignored dir is incrementally linked');

  // Shared ignored dir overlap helper detects junction targets and ignores normal tracked paths.
  assert.deepEqual(sharedIgnoredOverlap(root, conv.path, ['vm/out.log', 'src/a.txt'], slot3.links), ['vm']);
  assert.deepEqual(sharedIgnoredOverlap(root, conv.path, ['src/a.txt', 'src/b.txt'], slot3.links), []);
});

test('T3: merge conflict preserves conv_wt and job slot without losing any changes, and merges cleanly after resolution; dirty conv_wt blocks safely', async () => {
  const root = repo('perjob-t3');
  const conv = await openWorktree({ repo: root, owner: 'session-3333cccc-0', maxUntracked: 10 });
  const base = git(root, 'rev-parse', conv.branch).trim();

  const slot1 = await acquireJobWorktree({
    repo: root, convBranch: conv.branch, baseCommit: base, jobBranch: 'job/3333cccc/j1', existingSlots: [],
  });
  const slot2 = await acquireJobWorktree({
    repo: root, convBranch: conv.branch, baseCommit: base, jobBranch: 'job/3333cccc/j2', existingSlots: [slot1],
  });

  writeFileSync(path.join(slot1.path, 'src', 'a.txt'), 'one\nfrom-A\n');
  commitAll(slot1.path, 'A edits line 2');
  writeFileSync(path.join(slot2.path, 'src', 'a.txt'), 'one\nfrom-B\n');
  commitAll(slot2.path, 'B edits line 2');

  const m1 = await mergeJobToConv({
    repo: root, convPath: conv.path, convBranch: conv.branch,
    jobPath: slot1.path, jobBranch: slot1.branch, jobId: 'J-A', jobBase: base,
  });
  assert.equal(m1.status, 'merged');

  const m2 = await mergeJobToConv({
    repo: root, convPath: conv.path, convBranch: conv.branch,
    jobPath: slot2.path, jobBranch: slot2.branch, jobId: 'J-B', jobBase: base,
  });
  assert.equal(m2.status, 'conflict');
  assert.deepEqual(m2.files, ['src/a.txt']);
  // conv_wt is completely untouched and clean.
  assert.equal(readFileSync(path.join(conv.path, 'src', 'a.txt'), 'utf8'), 'one\nfrom-A\n');
  assert.equal(git(conv.path, 'status', '--porcelain').trim(), '');
  // slot2 holds MERGE_HEAD and conflict markers.
  assert.match(readFileSync(path.join(slot2.path, 'src', 'a.txt'), 'utf8'), /^<{7} /m);
  assert.equal((await jobWorktreeStatus({ repo: root, path: slot2.path, conv_branch: conv.branch, branch: slot2.branch })).merging, true);
  // Repeating merge while unresolved stays conflict(pending: true).
  const pending = await mergeJobToConv({
    repo: root, convPath: conv.path, convBranch: conv.branch,
    jobPath: slot2.path, jobBranch: slot2.branch, jobId: 'J-B', jobBase: base,
  });
  assert.equal(pending.status, 'conflict');
  assert.equal(pending.pending, true);

  // Resolve conflict in slot2 and commit.
  writeFileSync(path.join(slot2.path, 'src', 'a.txt'), 'one\nfrom-A + from-B\n');
  git(slot2.path, 'add', '-A');
  git(slot2.path, 'commit', '-q', '--no-edit');

  // If conv_wt has uncommitted edits, merge blocks without losing anything.
  writeFileSync(path.join(conv.path, 'src', 'uncommitted.txt'), 'keep me\n');
  const blocked = await mergeJobToConv({
    repo: root, convPath: conv.path, convBranch: conv.branch,
    jobPath: slot2.path, jobBranch: slot2.branch, jobId: 'J-B', jobBase: base,
  });
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.reason, 'conv_dirty');
  assert.equal(readFileSync(path.join(conv.path, 'src', 'uncommitted.txt'), 'utf8'), 'keep me\n');

  // Clean up the stray file in conv_wt, then merge succeeds preserving both edits.
  rmSync(path.join(conv.path, 'src', 'uncommitted.txt'));
  const m2Resolved = await mergeJobToConv({
    repo: root, convPath: conv.path, convBranch: conv.branch,
    jobPath: slot2.path, jobBranch: slot2.branch, jobId: 'J-B', jobBase: base,
  });
  assert.equal(m2Resolved.status, 'merged');
  assert.equal(readFileSync(path.join(conv.path, 'src', 'a.txt'), 'utf8'), 'one\nfrom-A + from-B\n');
});

test('T4 (worktree): checkoutVerifyWorktree reads exact job commit on fast path and slow detached path unaffected by later writes', async () => {
  const root = repo('perjob-t4');
  const conv = await openWorktree({ repo: root, owner: 'session-4444dddd-0', maxUntracked: 10 });
  const slot1 = await acquireJobWorktree({
    repo: root, convBranch: conv.branch, jobBranch: 'job/4444dddd/j1', existingSlots: [],
  });
  writeFileSync(path.join(slot1.path, 'src', 'a.txt'), 'commit-A\n');
  commitAll(slot1.path, 'A');
  const commitA = git(slot1.path, 'rev-parse', 'HEAD').trim();
  await mergeJobToConv({
    repo: root, convPath: conv.path, convBranch: conv.branch,
    jobPath: slot1.path, jobBranch: slot1.branch, jobId: 'J-A', jobBase: slot1.base,
  });

  // Fast path: preferredSlot is still on commitA.
  const fast = await checkoutVerifyWorktree({
    repo: root, commit: commitA, existingSlots: [{ ...slot1, status: 'idle' }], preferredSlot: { ...slot1, status: 'idle' },
  });
  assert.equal(fast.reused_in_place, true);
  assert.equal(fast.path, slot1.path);
  assert.equal(readFileSync(path.join(fast.path, 'src', 'a.txt'), 'utf8'), 'commit-A\n');

  // Recycle slot1 and advance conv with commit B.
  await recycleJobWorktree({
    repo: root, slotPath: slot1.path, convBranch: conv.branch, jobBranch: slot1.branch, links: slot1.links,
  });
  const slotB = await acquireJobWorktree({
    repo: root, convBranch: conv.branch, jobBranch: 'job/4444dddd/j2', existingSlots: [{ ...slot1, status: 'idle' }],
  });
  writeFileSync(path.join(slotB.path, 'src', 'a.txt'), 'commit-B\n');
  commitAll(slotB.path, 'B');
  await mergeJobToConv({
    repo: root, convPath: conv.path, convBranch: conv.branch,
    jobPath: slotB.path, jobBranch: slotB.branch, jobId: 'J-B', jobBase: slotB.base,
  });

  // Slow path: slot1 now holds commit B (and is in_use), so verify checks out commitA in a detached slot.
  const slow = await checkoutVerifyWorktree({
    repo: root, commit: commitA, existingSlots: [{ ...slotB, status: 'in_use' }], preferredSlot: { ...slotB, status: 'in_use' },
  });
  assert.equal(slow.reused_in_place, false);
  assert.notEqual(slow.path, slotB.path);
  assert.equal(git(slow.path, 'rev-parse', 'HEAD').trim(), commitA);
  assert.equal(readFileSync(path.join(slow.path, 'src', 'a.txt'), 'utf8'), 'commit-A\n');
  assert.equal(readFileSync(path.join(conv.path, 'src', 'a.txt'), 'utf8'), 'commit-B\n');
});

test('T5: recycleJobWorktree enforces all 5 safety invariants and never drops uncommitted or unmerged work', async () => {
  const root = repo('perjob-t5');
  const conv = await openWorktree({ repo: root, owner: 'session-5555eeee-0', maxUntracked: 10 });
  const slot = await acquireJobWorktree({
    repo: root, convBranch: conv.branch, jobBranch: 'job/5555eeee/j1', existingSlots: [],
  });

  // 1. Running job -> retained(running)
  const rRun = await recycleJobWorktree({
    repo: root, slotPath: slot.path, convBranch: conv.branch, jobBranch: slot.branch, links: slot.links, isRunning: true,
  });
  assert.deepEqual([rRun.status, rRun.reason], ['retained', 'running']);

  // 2. Active verification -> retained(verifying)
  const rVer = await recycleJobWorktree({
    repo: root, slotPath: slot.path, convBranch: conv.branch, jobBranch: slot.branch, links: slot.links, activeVerifications: ['V-1'],
  });
  assert.deepEqual([rVer.status, rVer.reason], ['retained', 'verifying']);

  // 3. Uncommitted dirty file -> retained(dirty)
  writeFileSync(path.join(slot.path, 'src', 'uncommitted.txt'), 'precious\n');
  const rDirty = await recycleJobWorktree({
    repo: root, slotPath: slot.path, convBranch: conv.branch, jobBranch: slot.branch, links: slot.links, remove: true,
  });
  assert.deepEqual([rDirty.status, rDirty.reason], ['retained', 'dirty']);
  assert.equal(existsSync(path.join(slot.path, 'src', 'uncommitted.txt')), true);

  // 4. Committed but not merged into conv branch -> retained(unmerged)
  commitAll(slot.path, 'unmerged commit');
  const rUnmerged = await recycleJobWorktree({
    repo: root, slotPath: slot.path, convBranch: conv.branch, jobBranch: slot.branch, links: slot.links, remove: true,
  });
  assert.deepEqual([rUnmerged.status, rUnmerged.reason, rUnmerged.ahead], ['retained', 'unmerged', 1]);
  assert.equal(existsSync(slot.path), true);

  // Merge into conv branch, then test invariant 5: replaced ignored file is safely saved aside (no stateDir -> never overwrites) and slot removes cleanly.
  await mergeJobToConv({
    repo: root, convPath: conv.path, convBranch: conv.branch,
    jobPath: slot.path, jobBranch: slot.branch, jobId: 'J-5', jobBase: slot.base,
  });
  rmSync(path.join(slot.path, 'src', 'blob.bin'));
  writeFileSync(path.join(slot.path, 'src', 'blob.bin'), 'different ignored copy\n');
  const rOk = await recycleJobWorktree({
    repo: root, slotPath: slot.path, convBranch: conv.branch, jobBranch: slot.branch, links: slot.links, remove: true, jobId: 'J-5',
  });
  assert.deepEqual([rOk.status, rOk.branch_deleted], ['removed', true]);
  assert.equal(existsSync(slot.path), false);
  assert.equal(readFileSync(path.join(root, 'src', 'blob.bin'), 'utf8'), 'ignored file\n', 'repo copy preserved without overwriting');
  assert.equal(readFileSync(path.join(root, 'src', 'blob.bin.job-J-5'), 'utf8'), 'different ignored copy\n', 'slot copy saved aside');
  assert.equal(readFileSync(path.join(root, 'vm', 'disk.vhdx'), 'utf8'), 'shared material\n');
});

test('Review #2 (worktree): acquireJobWorktree rejects stale reuseSlot when current slot is already in_use or owner mismatches', async () => {
  const root = repo('perjob-r2');
  const conv = await openWorktree({ repo: root, owner: 'session-r2000001-0', maxUntracked: 10 });
  const convHead = git(root, 'rev-parse', conv.branch).trim();
  const slot1 = await acquireJobWorktree({
    repo: root, convBranch: conv.branch, baseCommit: convHead, jobBranch: 'job/r2000001/j1', existingSlots: [],
  });
  const staleConflictSlot = { ...slot1, status: 'conflict', owner: 'j-owner1' };
  const liveInUseSlot = { ...slot1, status: 'in_use', owner: 'j-owner2' };
  await assert.rejects(
    acquireJobWorktree({
      repo: root, convBranch: conv.branch, baseCommit: convHead, jobBranch: 'job/r2000001/j2',
      existingSlots: [liveInUseSlot], reuseSlot: staleConflictSlot, expectedOwner: 'j-owner1',
    }),
    /占用|归属|状态|in_use|owner/i,
  );
});

test('Review #5 (worktree): slotState treats non-zero git status exit as unknown/unclean and blocks recycle and reuse', async () => {
  const root = repo('perjob-r5');
  const conv = await openWorktree({ repo: root, owner: 'session-r5000001-0', maxUntracked: 10 });
  const convHead = git(root, 'rev-parse', conv.branch).trim();
  const slot1 = await acquireJobWorktree({
    repo: root, convBranch: conv.branch, baseCommit: convHead, jobBranch: 'job/r5000001/j1', existingSlots: [],
  });
  // Write uncommitted changes AND corrupt the slot git index so `git status` exits non-zero (128).
  writeFileSync(path.join(slot1.path, 'src', 'a.txt'), 'precious-uncommitted\n');
  const slotGitDir = git(slot1.path, 'rev-parse', '--absolute-git-dir').trim();
  writeFileSync(path.join(slotGitDir, 'index'), 'CORRUPT-INDEX-BYTES');

  const st = await slotState(root, slot1.path, { convBranch: conv.branch, jobBranch: slot1.branch });
  assert.equal(st.unknown, true, 'corrupted git status must mark slot state unknown');
  assert.notEqual(st.dirty, 0, 'corrupted git status must NOT report dirty === 0');

  const rec = await recycleJobWorktree({
    repo: root, slotPath: slot1.path, convBranch: conv.branch, jobBranch: slot1.branch, links: slot1.links,
  });
  assert.equal(rec.status, 'retained', 'recycle must refuse when git status fails');
  assert.equal(readFileSync(path.join(slot1.path, 'src', 'a.txt'), 'utf8'), 'precious-uncommitted\n');

  // Even if JSON mistakenly shows idle, acquireJobWorktree must refuse to reuse the broken slot and allocate _j/2.
  const next = await acquireJobWorktree({
    repo: root, convBranch: conv.branch, baseCommit: convHead, jobBranch: 'job/r5000001/j2',
    existingSlots: [{ ...slot1, status: 'idle', owner: null, conv_branch: conv.branch }],
  });
  assert.notEqual(next.slot_id, slot1.slot_id, 'broken slot must not be reused');
  assert.equal(readFileSync(path.join(slot1.path, 'src', 'a.txt'), 'utf8'), 'precious-uncommitted\n');
});

test('Review #10a (worktree): checkoutVerifyWorktree fast-path rejects preferredSlot that is in_use even when clean and HEAD matches', async () => {
  const root = repo('perjob-r10a');
  const conv = await openWorktree({ repo: root, owner: 'session-r10a0001-0', maxUntracked: 10 });
  const convHead = git(root, 'rev-parse', conv.branch).trim();
  const slot1 = await acquireJobWorktree({
    repo: root, convBranch: conv.branch, baseCommit: convHead, jobBranch: 'job/r10a0001/j1', existingSlots: [],
  });
  writeFileSync(path.join(slot1.path, 'src', 'a.txt'), 'A-committed\n');
  commitAll(slot1.path, 'A');
  const commitA = git(slot1.path, 'rev-parse', 'HEAD').trim();

  // Suppose another writer B is actively using slot1 (clean so far, HEAD === commitA, status === 'in_use').
  const busySlot1 = { ...slot1, status: 'in_use', owner: 'j-writerB' };
  const verified = await checkoutVerifyWorktree({
    repo: root, commit: commitA, existingSlots: [busySlot1], preferredSlot: busySlot1,
  });
  assert.notEqual(verified.slot_id, slot1.slot_id, 'verify fast-path must not hijack an in_use slot');
  assert.equal(verified.reused_in_place, false);
  assert.equal(git(verified.path, 'rev-parse', 'HEAD').trim(), commitA);
});

test('ignored_clash: hardlink broken by temp-write + rename when repo file unchanged overwrites with backup and recycles slot', async () => {
  const root = repo('perjob-clash-unchanged');
  const stateDir = path.join(tmp, 'perjob-clash-unchanged-state');
  const conv = await openWorktree({ repo: root, owner: 'session-c1000001-0', maxUntracked: 10 });
  const slot = await acquireJobWorktree({
    repo: root, convBranch: conv.branch, jobBranch: 'job/c1000001/j1', existingSlots: [],
  });

  // Verify hardlink initially shares inode with repo.
  const slotBlob = path.join(slot.path, 'src', 'blob.bin');
  const repoBlob = path.join(root, 'src', 'blob.bin');
  const stSlot0 = lstatSync(slotBlob, { bigint: true });
  const stRepo0 = lstatSync(repoBlob, { bigint: true });
  assert.equal(stSlot0.ino, stRepo0.ino, 'initially hardlinked');

  // Simulate atomic tool write: write temp file then rename over hardlinked path, breaking hardlink.
  const tmpWrite = path.join(slot.path, 'src', 'blob.bin.tmp');
  writeFileSync(tmpWrite, 'updated by tool in slot\n');
  renameSync(tmpWrite, slotBlob);
  assert.notEqual(lstatSync(slotBlob, { bigint: true }).ino, lstatSync(repoBlob, { bigint: true }).ino, 'rename broke hardlink');

  // Commit normal tracked change and merge into conv branch.
  writeFileSync(path.join(slot.path, 'src', 'a.txt'), 'tracked-change\n');
  commitAll(slot.path, 'job1 tracked');
  await mergeJobToConv({
    repo: root, convPath: conv.path, convBranch: conv.branch,
    jobPath: slot.path, jobBranch: slot.branch, jobId: '20261206-030806-0ed71a', jobBase: slot.base,
  });

  // Recycle with stateDir & jobId: repo version was NOT modified after syncIgnored -> backup + overwrite + idle.
  const rec = await recycleJobWorktree({
    repo: root, slotPath: slot.path, convPath: conv.path, convBranch: conv.branch, jobBranch: slot.branch,
    links: slot.links, stateDir, jobId: '20261206-030806-0ed71a', slotId: slot.slot_id,
  });
  assert.equal(rec.status, 'idle', `slot should recycle cleanly after resolving clash, got: ${JSON.stringify(rec)}`);
  assert.equal(readFileSync(repoBlob, 'utf8'), 'updated by tool in slot\n', 'repo file overwritten with slot version');
  const backupPath = path.join(stateDir, 'ignored-backups', '20261206-030806-0ed71a', 'src', 'blob.bin');
  assert.equal(existsSync(backupPath), true, `original repo file must be backed up at ${backupPath}`);
  assert.equal(readFileSync(backupPath, 'utf8'), 'ignored file\n', 'backup preserves original repo content');
  assert.equal(rec.ignored_overwritten?.length, 1);
  assert.equal(rec.ignored_overwritten[0].rel, 'src/blob.bin');
});

test('ignored_clash: both sides modified saves slot version as .job-<shortId> without overwriting repo file and recycles slot', async () => {
  const root = repo('perjob-clash-both');
  const stateDir = path.join(tmp, 'perjob-clash-both-state');
  const conv = await openWorktree({ repo: root, owner: 'session-c2000002-0', maxUntracked: 10 });
  const slot = await acquireJobWorktree({
    repo: root, convBranch: conv.branch, jobBranch: 'job/c2000002/j1', existingSlots: [],
  });

  // Slot breaks hardlink via atomic temp-write + rename.
  const slotBlob = path.join(slot.path, 'src', 'blob.bin');
  const repoBlob = path.join(root, 'src', 'blob.bin');
  const tmpWrite = path.join(slot.path, 'src', 'blob.bin.tmp');
  writeFileSync(tmpWrite, 'slot version\n');
  renameSync(tmpWrite, slotBlob);

  // Repo version is ALSO modified (even in-place with exact same byte length as 'ignored file\n'!).
  writeFileSync(repoBlob, 'REPO-EDITED!\n');

  writeFileSync(path.join(slot.path, 'src', 'a.txt'), 'tracked-change\n');
  commitAll(slot.path, 'job2 tracked');
  await mergeJobToConv({
    repo: root, convPath: conv.path, convBranch: conv.branch,
    jobPath: slot.path, jobBranch: slot.branch, jobId: '20261206-031019-f79d5d', jobBase: slot.base,
  });

  const rec = await recycleJobWorktree({
    repo: root, slotPath: slot.path, convPath: conv.path, convBranch: conv.branch, jobBranch: slot.branch,
    links: slot.links, stateDir, jobId: '20261206-031019-f79d5d', slotId: slot.slot_id,
  });
  assert.equal(rec.status, 'idle', `slot should recycle cleanly after saving aside, got: ${JSON.stringify(rec)}`);
  assert.equal(readFileSync(repoBlob, 'utf8'), 'REPO-EDITED!\n', 'repo version MUST NOT be overwritten');
  const sidePath = path.join(root, 'src', 'blob.bin.job-f79d5d');
  assert.equal(existsSync(sidePath), true, `slot version must be saved aside at ${sidePath}`);
  assert.equal(readFileSync(sidePath, 'utf8'), 'slot version\n');
  assert.equal(rec.ignored_saved_aside?.length, 1);
  assert.equal(rec.ignored_saved_aside[0].saved_as, 'src/blob.bin.job-f79d5d');
  assert.equal(existsSync(path.join(stateDir, 'ignored-backups', '20261206-031019-f79d5d', 'src', 'blob.bin')), false,
    'must not create overwrite backup when repo was not overwritten');
});

test('ignored_clash: legacy slot without baseline record saves as .job-<shortId> and never overwrites repo file', async () => {
  const root = repo('perjob-clash-legacy');
  const stateDir = path.join(tmp, 'perjob-clash-legacy-state');
  const conv = await openWorktree({ repo: root, owner: 'session-c3000003-0', maxUntracked: 10 });
  const slot = await acquireJobWorktree({
    repo: root, convBranch: conv.branch, jobBranch: 'job/c3000003/j1', existingSlots: [],
  });

  // Remove baseline file from slot gitDir to simulate a legacy slot created before baseline tracking.
  const slotGitDir = git(slot.path, 'rev-parse', '--absolute-git-dir').trim();
  rmSync(path.join(slotGitDir, 'ignored-hardlinks.json'), { force: true });

  // Slot replaces blob.bin via temp+rename while repo blob.bin is untouched.
  const slotBlob = path.join(slot.path, 'src', 'blob.bin');
  const repoBlob = path.join(root, 'src', 'blob.bin');
  const tmpWrite = path.join(slot.path, 'src', 'blob.bin.tmp');
  writeFileSync(tmpWrite, 'legacy slot rewrite\n');
  renameSync(tmpWrite, slotBlob);

  const rec = await recycleJobWorktree({
    repo: root, slotPath: slot.path, convPath: conv.path, convBranch: conv.branch, jobBranch: slot.branch,
    links: slot.links, stateDir, jobId: '20261206-032223-9d2934', slotId: slot.slot_id,
  });
  assert.equal(rec.status, 'idle', `legacy slot should recycle after save-aside, got: ${JSON.stringify(rec)}`);
  assert.equal(readFileSync(repoBlob, 'utf8'), 'ignored file\n', 'legacy slot without baseline MUST NEVER overwrite repo file');
  const sidePath = path.join(root, 'src', 'blob.bin.job-9d2934');
  assert.equal(existsSync(sidePath), true, `legacy slot version must be saved aside at ${sidePath}`);
  assert.equal(readFileSync(sidePath, 'utf8'), 'legacy slot rewrite\n');
  assert.equal(rec.ignored_saved_aside?.length, 1);
  assert.equal(rec.ignored_saved_aside[0].saved_as, 'src/blob.bin.job-9d2934');
});
