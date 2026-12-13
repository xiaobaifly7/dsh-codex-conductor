import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as nodeFs from 'node:fs';
import {
  acquireJobWorktree, checkSharedIgnoredScope, checkoutVerifyWorktree, clearIgnoredCache, closeWorktree, findJunctionEscapes, findUnexpectedDeletions, jobWorktreeStatus,
  findCrossRepoMainCheckoutWrite, loadRawFs, mainRepoGitWrite, mergeJobToConv, mergeJobToIntent, mergeWorktree, openWorktree, pruneStaleJunctions, recycleJobWorktree, relocate, relocateText, repoFor,
  configureRawFs, realPathKey, sameRealPath, sharedIgnoredOverlap, slotState, syncIgnored, worktreeStatus,
} from './worktree.mjs';

const tmp = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'conductor-worktree-test-')));
after(() => rmSync(tmp, { recursive: true, force: true }));
const git = (dir, ...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' });
const commitAll = (dir, message) => { git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', message); };

function legacyLinks(root, tree, ...paths) {
  for (const rel of paths) {
    const source = path.join(root, rel);
    const dest = path.join(tree.path, rel);
    mkdirSync(path.dirname(dest), { recursive: true });
    if (lstatSync(source).isDirectory()) {
      symlinkSync(source, dest, 'junction');
      tree.links.push(rel);
      const gitDir = git(tree.path, 'rev-parse', '--absolute-git-dir').trim();
      nodeFs.appendFileSync(path.join(gitDir, 'conversation-links.exclude'), `/${rel}\n`);
    } else {
      nodeFs.linkSync(source, dest);
    }
  }
}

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

for (const kind of ['fast-forward', 'merge commit']) {
  test(`an aborted conversation merge does not start the checkout merge (${kind})`, async () => {
    const root = repo(`abort-conv-${kind.replace(' ', '-')}`);
    const conv = await openWorktree({ repo: root, owner: 'session-2222bbbb-0', maxUntracked: 10 });
    const base = git(root, 'rev-parse', conv.branch).trim();
    const slot1 = await acquireJobWorktree({ repo: root, convBranch: conv.branch, baseCommit: base, jobBranch: 'job/2222bbbb/j1', existingSlots: [] });
    const slot2 = await acquireJobWorktree({ repo: root, convBranch: conv.branch, baseCommit: base, jobBranch: 'job/2222bbbb/j2', existingSlots: [slot1] });
    writeFileSync(path.join(slot1.path, 'src', 'a.txt'), 'one\nA-edit\n');
    commitAll(slot1.path, 'job1');
    writeFileSync(path.join(slot2.path, 'src', 'b.txt'), 'B-new\n');
    commitAll(slot2.path, 'job2');
    const merge = (slot, extra = {}) => mergeJobToConv({
      repo: root, convPath: conv.path, convBranch: conv.branch,
      jobPath: slot.path, jobBranch: slot.branch, jobId: slot.branch, jobBase: slot.base, ...extra,
    });
    if (kind === 'merge commit') assert.equal((await merge(slot1)).status, 'merged');
    const before = git(root, 'rev-parse', conv.branch).trim();
    await assert.rejects(merge(kind === 'merge commit' ? slot2 : slot1, { signal: AbortSignal.abort() }), { name: 'AbortError' });
    assert.equal(git(root, 'rev-parse', conv.branch).trim(), before, 'the conversation branch is not moved');
    assert.equal(git(conv.path, 'status', '--porcelain').trim(), '');
  });
}

for (const kind of ['fast-forward', 'merge commit']) {
  test(`review278 M1: disposal landing during the intent update-ref still returns merged with merged_commits (${kind})`, async () => {
    const root = repo(`abort-after-ref-${kind.replace(' ', '-')}`);
    const base = git(root, 'rev-parse', 'HEAD').trim();
    git(root, 'branch', 'intent/3333cccc/I1', base);
    if (kind === 'merge commit') {
      const other = path.join(tmp, `abort-after-ref-${kind.replace(' ', '-')}`, 'intent');
      git(root, 'worktree', 'add', '-q', other, 'intent/3333cccc/I1');
      writeFileSync(path.join(other, 'src', 'intent.txt'), 'intent side\n');
      commitAll(other, 'intent side');
    }
    const intentBefore = git(root, 'rev-parse', 'intent/3333cccc/I1').trim();
    const job = path.join(tmp, `abort-after-ref-${kind.replace(' ', '-')}`, 'job');
    git(root, 'worktree', 'add', '-q', '-b', 'job/3333cccc/j1', job, base);
    writeFileSync(path.join(job, 'src', 'b.txt'), 'job\n');
    commitAll(job, 'job');
    const tip = git(job, 'rev-parse', 'HEAD').trim();
    // The abort lands right after git moved the intent ref.
    const signal = { aborted: false, throwIfAborted() {
      if (git(root, 'rev-parse', 'intent/3333cccc/I1').trim() !== intentBefore) {
        this.aborted = true;
        throw new DOMException('aborted', 'AbortError');
      }
    } };
    const result = await mergeJobToIntent({
      repo: root, intentBranch: 'intent/3333cccc/I1', baseBranch: 'main', jobPath: job, jobBranch: 'job/3333cccc/j1',
      jobId: 'j1', jobBase: base, expectedCommit: tip, requireExpectedCommit: true, scope: [], cwd: job, signal,
    });
    assert.equal(result.status, 'merged');
    assert.deepEqual(result.merged_commits, [tip]);
    assert.equal(git(root, 'rev-parse', 'intent/3333cccc/I1').trim(), result.commit);
    assert.equal(signal.aborted, false, 'the moved ref is reported, not swallowed by the abort');
  });
}

test('audit271: merge preserves ignored main files', async () => {
  const root = repo('ignored-merge');
  const tree = await openWorktree({ repo: root, owner: 'session-aaaa1111-0000' });
  const home = path.join(root, 'local.bin');
  writeFileSync(home, 'original');
  writeFileSync(path.join(tree.path, 'local.bin'), 'incoming');
  git(tree.path, 'add', '-f', 'local.bin');
  git(tree.path, 'commit', '-qm', 'incoming');
  const result = await mergeWorktree({ ...tree, repo: root });
  assert.deepEqual([result.status, readFileSync(home, 'utf8')], ['blocked', 'original']);
});

test('main update refuses to replace an ignored parent file with a directory', async () => {
  const root = repo('ignored-parent');
  const tree = await openWorktree({ repo: root, owner: 'session-aaaa1111-0000' });
  const head = git(root, 'rev-parse', 'HEAD');
  const file = path.join(root, 'local.bin');
  writeFileSync(file, 'only copy');
  mkdirSync(path.join(tree.path, 'local.bin'));
  writeFileSync(path.join(tree.path, 'local.bin', 'new'), 'incoming');
  git(tree.path, 'add', '-f', 'local.bin/new');
  git(tree.path, 'commit', '-qm', 'incoming');
  const result = await mergeWorktree({ ...tree, repo: root });
  assert.equal(result.status, 'blocked');
  assert.equal(result.reason, 'checkout_dirty_overlap');
  assert.equal(git(root, 'rev-parse', 'HEAD'), head);
  assert.equal(readFileSync(file, 'utf8'), 'only copy');
});

test('audit271: recycle stops on unreadable destination', async () => {
  const root = repo('ignored-stat');
  const slotPath = path.join(tmp, 'ignored-stat', 'slot');
  git(root, 'worktree', 'add', '-q', '-b', 'job/test', slotPath, 'main');
  const home = path.join(root, 'local.bin');
  const incoming = path.join(slotPath, 'local.bin');
  writeFileSync(home, 'original');
  writeFileSync(incoming, 'incoming');
  const result = await recycleJobWorktree({ repo: root, slotPath, convPath: root, convBranch: 'main', jobBranch: 'job/test',
    _lstatSync(file, options) {
      if (file === home) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      return lstatSync(file, options);
    } });
  assert.deepEqual([result.status, result.reason, readFileSync(home, 'utf8')], ['retained', 'ignored_clash', 'original']);
  assert.equal(readFileSync(incoming, 'utf8'), 'incoming');
});

test('audit271: merge refuses switched conversation branch', async () => {
  const root = repo('switched-conv');
  const tree = await openWorktree({ repo: root, owner: 'session-aaaa1111-0000' });
  git(tree.path, 'switch', '-q', '-c', 'other');
  const before = git(root, 'rev-parse', 'other');
  git(root, 'commit', '--allow-empty', '-qm', 'advance');
  const result = await mergeWorktree({ ...tree, repo: root });
  assert.equal(result.status, 'blocked');
  assert.equal(git(root, 'rev-parse', 'other'), before);
});

test('audit271: retained slot requires registered branch', async () => {
  const root = repo('switched-retained');
  const slot = await acquireJobWorktree({ repo: root, convBranch: 'main', jobBranch: 'job/test' });
  const reuseSlot = { ...slot, status: 'retained', owner: 'job-test' };
  const reuse = () => acquireJobWorktree({ repo: root, reuseSlot, existingSlots: [reuseSlot], expectedOwner: reuseSlot.owner });
  git(slot.path, 'switch', '-q', '-c', 'other');
  await assert.rejects(reuse, /分支/);
  git(slot.path, 'switch', '-q', '--detach');
  await assert.rejects(reuse, /分支/);
});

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

test('self_blocked gate #3: mainRepoGitWrite detects git write commands on repo variants and ignores read-only or prohibited ones', () => {
  const mainRepo = 'D:\\work\\opsec';
  assert.ok(mainRepoGitWrite(['执行 git -C D:/work/opsec merge --ff-only conv/1234'], mainRepo));
  assert.ok(mainRepoGitWrite(['git -C "D:\\work\\opsec" checkout main'], mainRepo));
  assert.ok(mainRepoGitWrite(['git -C /mnt/d/work/opsec reset --hard HEAD'], mainRepo));
  assert.ok(mainRepoGitWrite(['git -c user.name=bot -C D:/work/opsec commit -m "x"'], mainRepo));
  assert.ok(mainRepoGitWrite(['git -C D:/work/opsec cherry-pick abc123'], mainRepo));
  assert.ok(mainRepoGitWrite(['git -C D:/work/opsec rebase main'], mainRepo));
  assert.ok(mainRepoGitWrite(['git -C D:/work/opsec pull'], mainRepo));
  assert.ok(mainRepoGitWrite(['cd D:/work/opsec && git merge conv/1234'], mainRepo));
  assert.equal(mainRepoGitWrite(['git -C D:/work/opsec status', 'git -C D:/work/opsec log -n 5'], mainRepo), null);
  assert.equal(mainRepoGitWrite(['git -C D:/work/opsec2 merge main'], mainRepo), null);
  assert.equal(mainRepoGitWrite(['禁止执行 git -C D:/work/opsec merge'], mainRepo), null);
});

test('review: Windows drive-relative root paths retain main-checkout protections', { skip: process.platform !== 'win32' }, () => {
  const root = repo('main-drive-root');
  const driveRootPath = root.slice(2).replace(/\\/g, '/');
  const previousCwd = process.cwd();
  try {
    // A drive-less root path belongs to the process's current drive, not the checkout's drive.
    process.chdir(root);
    assert.ok(sameRealPath(path.resolve(driveRootPath), root));
    assert.ok(mainRepoGitWrite([`git -C "${driveRootPath}" commit -m x`], root));
    assert.ok(findCrossRepoMainCheckoutWrite({ cwd: tmp, scope: [`${driveRootPath}/src/a.txt`],
      repos: [root], currentRepo: path.join(tmp, 'other') }));
  } finally {
    process.chdir(previousCwd);
  }
});

test('a conversation worktree isolates ignored material, merges back and delivers new output at close', async () => {
  const root = repo('flow');
  const first = await openWorktree({ repo: root, owner: 'session-aaaa1111-0000', maxUntracked: 10 });
  assert.equal(first.branch, 'conv/aaaa1111');
  assert.equal(first.base_branch, 'main');
  assert.equal(first.path, path.join(tmp, 'flow', 'conversation-worktrees', 'repo', 'aaaa1111'));
  assert.deepEqual(first.links, []);
  const excludes = path.join(root, '.git', 'worktrees', 'aaaa1111', 'conversation-links.exclude');
  assert.equal(readFileSync(excludes, 'utf8'), '');
  assert.equal(first.hardlinks, 0);
  assert.equal(existsSync(path.join(first.path, 'src', 'blob.bin')), false);
  mkdirSync(path.join(first.path, 'vm'));
  writeFileSync(path.join(first.path, 'vm', 'out.log'), 'from the worktree\n');
  assert.equal(existsSync(path.join(root, 'vm', 'out.log')), false);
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
  assert.equal(existsSync(path.join(second.path, 'vm')), false);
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
  assert.equal(readFileSync(path.join(root, 'src', 'blob.bin'), 'utf8'), 'ignored file\n');

  const other = await openWorktree({ repo: root, owner: 'session-ffff6666-0', maxUntracked: 10 });
  assert.equal(existsSync(path.join(other.path, 'src', 'dump')), false);
  await syncIgnored(root, other.path, other.links, { inputPaths: ['src/blob.bin'] });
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
  assert.equal(existsSync(path.join(slot1.path, 'vm')), false);
  assert.equal(existsSync(path.join(slot2.path, 'vm')), false);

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
  assert.equal(existsSync(path.join(slot3.path, 'vm')), false);
  assert.equal(existsSync(path.join(slot3.path, 'src', 'dump')), false);
  assert.deepEqual(slot3.links, []);

  // Shared ignored dir overlap helper detects junction targets and ignores normal tracked paths.
  legacyLinks(root, slot3, 'vm');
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

  // Merge into conv branch, then test invariant 5: ignored_clash
  await mergeJobToConv({
    repo: root, convPath: conv.path, convBranch: conv.branch,
    jobPath: slot.path, jobBranch: slot.branch, jobId: 'J-5', jobBase: slot.base,
  });
  await syncIgnored(root, slot.path, slot.links, { inputPaths: ['src/blob.bin'] });
  writeFileSync(path.join(slot.path, 'src', 'blob.bin'), 'different ignored copy\n');
  const rClash = await recycleJobWorktree({
    repo: root, slotPath: slot.path, convBranch: conv.branch, jobBranch: slot.branch, links: slot.links, remove: true,
  });
  assert.deepEqual([rClash.status, rClash.reason, rClash.files], ['retained', 'ignored_clash', ['src/blob.bin']]);
  assert.equal(readFileSync(path.join(slot.path, 'src', 'blob.bin'), 'utf8'), 'different ignored copy\n');

  // Clear clash; now recycle with remove: true succeeds, removes slot and deletes merged branch without touching repo/vm.
  rmSync(path.join(slot.path, 'src', 'blob.bin'));
  const rOk = await recycleJobWorktree({
    repo: root, slotPath: slot.path, convBranch: conv.branch, jobBranch: slot.branch, links: slot.links, remove: true,
  });
  assert.deepEqual([rOk.status, rOk.branch_deleted], ['removed', true]);
  assert.equal(existsSync(slot.path), false);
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

test('ignored_clash (.asar & original-fs): untouched .asar hardlink recycles cleanly; Electron degraded rawFs logs warning and conservatively retains slot', async () => {
  const root = repo('perjob-asar-rawfs');
  writeFileSync(path.join(root, '.gitignore'), 'vm\nsrc/dump\n*.bin\n*.asar\n');
  writeFileSync(path.join(root, 'src', 'app.asar'), 'fake-asar-archive-bytes\n');
  commitAll(root, 'ignore asar');

  const conv = await openWorktree({ repo: root, owner: 'session-a5a00001-0', maxUntracked: 10 });
  const slot = await acquireJobWorktree({
    repo: root, convBranch: conv.branch, jobBranch: 'job/a5a00001/j1', existingSlots: [],
  });
  const slotAsar = path.join(slot.path, 'src', 'app.asar');
  const repoAsar = path.join(root, 'src', 'app.asar');
  nodeFs.linkSync(repoAsar, slotAsar);
  assert.equal(lstatSync(slotAsar, { bigint: true }).ino, lstatSync(repoAsar, { bigint: true }).ino, '.asar file is hardlinked');

  // 1. Degraded Electron fallback: loadRawFs logs warning and marks degraded=true when original-fs cannot be loaded.
  const warnings = [];
  const degradedRes = loadRawFs({
    versions: { electron: '44.7.0' },
    requireFn() { throw new Error('simulated original-fs load failure'); },
    warn(msg) { warnings.push(msg); },
  });
  assert.equal(degradedRes.degraded, true);
  assert.match(warnings.join('\n'), /original-fs/);

  // When degraded, recycleJobWorktree must log warning and conservatively retain as ignored_clash without moving/deleting files.
  writeFileSync(path.join(slot.path, 'src', 'new-out.bin'), 'new-ignored-output\n');
  const recycleWarns = [];
  const rDegraded = await recycleJobWorktree({
    repo: root, slotPath: slot.path, convPath: conv.path, convBranch: conv.branch, jobBranch: slot.branch,
    cwd: slot.path, scope: ['src'], deliveryPaths: ['src/new-out.bin'],
    links: slot.links, _rawFsDegraded: true, _logger: { warn(msg) { recycleWarns.push(msg); } },
  });
  assert.equal(rDegraded.status, 'retained');
  assert.equal(rDegraded.reason, 'ignored_clash');
  assert.match(recycleWarns.join('\n'), /original-fs/);
  assert.equal(existsSync(path.join(root, 'src', 'new-out.bin')), false, 'degraded path must not move files');

  // 2. Normal rawFs path: untouched .asar hardlink recycles cleanly to idle and moves new-out.bin back.
  const rOk = await recycleJobWorktree({
    repo: root, slotPath: slot.path, convPath: conv.path, convBranch: conv.branch, jobBranch: slot.branch,
    cwd: slot.path, scope: ['src'], deliveryPaths: ['src/new-out.bin'],
    links: slot.links,
  });
  assert.equal(rOk.status, 'idle');
  assert.equal(readFileSync(path.join(root, 'src', 'new-out.bin'), 'utf8'), 'new-ignored-output\n');
  assert.equal(readFileSync(repoAsar, 'utf8'), 'fake-asar-archive-bytes\n');
});

test('junction-tracked-overlap #1: stale junction on dir that later gains tracked files is unlinked before checkout without writing to main repo', async () => {
  const root = repo('junction-overlap-1');
  // Stage 1: T172-work is ignored (matching POSIX symlink fixture convention) and only contains an ignored file (*.bin).
  writeFileSync(path.join(root, '.gitignore'), 'vm\nsrc/dump\n*.bin\nT172-work\n');
  commitAll(root, 'ignore T172-work initially');
  mkdirSync(path.join(root, 'T172-work'), { recursive: true });
  writeFileSync(path.join(root, 'T172-work', 'backup.bin'), 'precious-ignored-backup\n');
  clearIgnoredCache(root);

  const conv = await openWorktree({ repo: root, owner: 'session-junc0001-0', maxUntracked: 10 });
  const base0 = git(root, 'rev-parse', conv.branch).trim();
  const slot1 = await acquireJobWorktree({
    repo: root, convBranch: conv.branch, baseCommit: base0, jobBranch: 'job/junc0001/j1', existingSlots: [],
  });
  legacyLinks(root, conv, 'T172-work');
  legacyLinks(root, slot1, 'T172-work');
  assert.ok(lstatSync(path.join(slot1.path, 'T172-work')).isSymbolicLink(), 'T172-work starts as junction when no tracked files exist');

  // Recycle slot1 to idle (still sitting at base0 with T172-work junction intact).
  const rec1 = await recycleJobWorktree({
    repo: root, slotPath: slot1.path, convPath: conv.path, convBranch: conv.branch, jobBranch: slot1.branch, links: slot1.links,
  });
  assert.equal(rec1.status, 'idle');

  // Stage 2: Another branch/commit C1 un-ignores T172-work and adds tracked files inside T172-work/ (NOT yet merged into main repo).
  const slot2 = await acquireJobWorktree({
    repo: root, convBranch: conv.branch, baseCommit: base0, jobBranch: 'job/junc0001/j2',
    existingSlots: [{ ...slot1, status: 'in_use', owner: 'temp-hold' }],
  });
  assert.equal(existsSync(path.join(slot2.path, 'T172-work')), false);
  writeFileSync(path.join(slot2.path, '.gitignore'), 'vm\nsrc/dump\n*.bin\n');
  mkdirSync(path.join(slot2.path, 'T172-work'), { recursive: true });
  writeFileSync(path.join(slot2.path, 'T172-work', '01-baseline.txt'), 'tracked-file-1\n');
  writeFileSync(path.join(slot2.path, 'T172-work', '02-audit.txt'), 'tracked-file-2\n');
  commitAll(slot2.path, 'add tracked files in T172-work');
  const commitC1 = git(slot2.path, 'rev-parse', 'HEAD').trim();
  // Ensure main repo T172-work still ONLY has backup.bin (not the tracked files).
  assert.equal(existsSync(path.join(root, 'T172-work', '01-baseline.txt')), false);

  // Stage 3: Hot-reuse idle slot1 (which STILL has T172-work junction) to check out commitC1!
  clearIgnoredCache(root);
  const reused = await acquireJobWorktree({
    repo: root, convBranch: conv.branch, baseCommit: commitC1, jobBranch: 'job/junc0001/j3',
    existingSlots: [{ ...slot1, status: 'idle', owner: null, updated_at: '2026-01-01T00:00:01Z' }],
  });
  assert.equal(reused.slot_id, slot1.slot_id, 'should reuse idle slot1');
  assert.equal(existsSync(path.join(root, 'T172-work', '01-baseline.txt')), false,
    'checkout in slot1 MUST NOT write tracked files through stale junction into main repo');
  assert.equal(existsSync(path.join(root, 'T172-work', '02-audit.txt')), false,
    'main repo must remain completely clean of slot tracked files');
  assert.equal(readFileSync(path.join(root, 'T172-work', 'backup.bin'), 'utf8'), 'precious-ignored-backup\n',
    'unlinking junction must NOT touch main repo target directory or its ignored files');
  assert.equal(lstatSync(path.join(reused.path, 'T172-work')).isSymbolicLink(), false,
    'slot T172-work must now be a real directory, not a junction');
  assert.equal(readFileSync(path.join(reused.path, 'T172-work', '01-baseline.txt'), 'utf8'), 'tracked-file-1\n');
  assert.equal(reused.links.includes('T172-work'), false, 'T172-work must not remain in links');

  // Stage 4: mergeJobToConv before checking status/merging must also prune stale junctions on conv_wt and job slot.
  const merged2 = await mergeJobToConv({
    repo: root, convPath: conv.path, convBranch: conv.branch,
    jobPath: slot2.path, jobBranch: slot2.branch, jobId: 'J-2', jobBase: base0,
    scope: ['T172-work', '.gitignore'],
  });
  assert.equal(merged2.status, 'merged', `mergeJobToConv must prune stale junction on conv_wt before ff-merge, got: ${JSON.stringify(merged2)}`);
  assert.equal(existsSync(path.join(root, 'T172-work', '01-baseline.txt')), false,
    'mergeJobToConv ff-merge into conv_wt MUST NOT write through stale conv_wt junction into main repo');
  assert.equal(lstatSync(path.join(conv.path, 'T172-work')).isSymbolicLink(), false,
    'conv_wt T172-work must be a real directory after merge');
  assert.equal(readFileSync(path.join(root, 'T172-work', 'backup.bin'), 'utf8'), 'precious-ignored-backup\n');
});

test('junction-tracked-overlap #5: perJob=false conversation worktree prunes stale junction before mergeWorktree and syncIgnored without contaminating main repo', async () => {
  const root = repo('junction-overlap-5-conv');
  writeFileSync(path.join(root, '.gitignore'), 'vm\nsrc/dump\n*.bin\nevidence\n');
  commitAll(root, 'ignore evidence initially');
  mkdirSync(path.join(root, 'evidence'), { recursive: true });
  writeFileSync(path.join(root, 'evidence', 'raw.bin'), 'ignored-evidence\n');
  clearIgnoredCache(root);

  // Conversation A & B open conv_wt while evidence/ only has ignored raw.bin -> junction created on both conv_wts.
  const convA = await openWorktree({ repo: root, owner: 'session-conv5555-0', maxUntracked: 10 });
  const convB = await openWorktree({ repo: root, owner: 'session-conv6666-0', maxUntracked: 10 });
  legacyLinks(root, convA, 'evidence');
  legacyLinks(root, convB, 'evidence');
  assert.ok(lstatSync(path.join(convA.path, 'evidence')).isSymbolicLink(), 'convA starts with evidence junction');
  assert.ok(lstatSync(path.join(convB.path, 'evidence')).isSymbolicLink(), 'convB starts with evidence junction');

  // Conversation A commits an unrelated edit on src/a.txt before main gets evidence/report.md.
  writeFileSync(path.join(convA.path, 'src', 'a.txt'), 'one\nconvA-edit\n');
  commitAll(convA.path, 'convA edits src/a.txt');

  // Meanwhile main un-ignores evidence/ and gains tracked files inside evidence/ (e.g. merged from another conversation).
  writeFileSync(path.join(root, '.gitignore'), 'vm\nsrc/dump\n*.bin\n');
  writeFileSync(path.join(root, 'evidence', 'report.md'), 'main-tracked-report\n');
  commitAll(root, 'main adds evidence/report.md');
  clearIgnoredCache(root);

  // Case 5A: mergeWorktree on convA must prune stale junction before status/ff-sync (no worktree_dirty, no writing through junction).
  const merged = await mergeWorktree({ repo: root, ...convA });
  assert.equal(merged.status, 'merged', `mergeWorktree must prune stale junction and succeed, got: ${JSON.stringify(merged)}`);
  assert.equal(lstatSync(path.join(convA.path, 'evidence')).isSymbolicLink(), false,
    'convA evidence must no longer be a junction after tracked files appeared');
  assert.equal(readFileSync(path.join(convA.path, 'evidence', 'report.md'), 'utf8'), 'main-tracked-report\n');
  assert.equal(readFileSync(path.join(root, 'evidence', 'raw.bin'), 'utf8'), 'ignored-evidence\n',
    'main repo ignored file must remain untouched');
  assert.equal(readFileSync(path.join(root, 'evidence', 'report.md'), 'utf8'), 'main-tracked-report\n');

  // Case 5B: syncIgnored on convB (called before dispatching next write job in perJob=false) prunes stale junction cleanly.
  const syncedB = await syncIgnored(root, convB.path, convB.links, { targetRef: convB.branch, inputPaths: ['evidence/raw.bin'] });
  assert.equal(syncedB.links.includes('evidence'), false, 'evidence must be removed from convB links');
  assert.equal(lstatSync(path.join(convB.path, 'evidence')).isSymbolicLink(), false, 'convB evidence must no longer be a junction');
  assert.deepEqual(syncedB.copyPaths, ['evidence/raw.bin']);
  writeFileSync(path.join(convB.path, 'evidence', 'raw.bin'), 'local change\n');
  assert.equal(git(convB.path, 'status', '--porcelain').trim(), '', 'convB must be clean after stale junction removal');
  assert.equal(readFileSync(path.join(root, 'evidence', 'raw.bin'), 'utf8'), 'ignored-evidence\n');
});

test('junction-tracked-overlap #2: mergeJobToConv and mergeWorktree block with unexpected_deletions when tracked files outside scope are deleted', async () => {
  const root = repo('unexpected-del-wt');
  mkdirSync(path.join(root, 'keepdir'), { recursive: true });
  writeFileSync(path.join(root, 'keepdir', 'important.txt'), 'keep me\n');
  commitAll(root, 'add keepdir/important.txt');

  const conv = await openWorktree({ repo: root, owner: 'session-del00001-0', maxUntracked: 10 });
  const base0 = git(root, 'rev-parse', conv.branch).trim();
  const slot = await acquireJobWorktree({
    repo: root, convBranch: conv.branch, baseCommit: base0, jobBranch: 'job/del00001/j1', existingSlots: [],
  });

  // Job edits src/a.txt (in scope) BUT also deletes keepdir/important.txt (outside scope!).
  writeFileSync(path.join(slot.path, 'src', 'a.txt'), 'one\nedited\n');
  rmSync(path.join(slot.path, 'keepdir', 'important.txt'));
  commitAll(slot.path, 'accidental deletion outside scope');

  const blockedJob = await mergeJobToConv({
    repo: root, convPath: conv.path, convBranch: conv.branch,
    jobPath: slot.path, jobBranch: slot.branch, jobId: 'J-del', jobBase: base0,
    scope: ['src/a.txt'],
  });
  assert.equal(blockedJob.status, 'blocked', `expected blocked, got: ${JSON.stringify(blockedJob)}`);
  assert.equal(blockedJob.reason, 'unexpected_deletions');
  assert.deepEqual(blockedJob.files, ['keepdir/important.txt']);
  assert.equal(existsSync(path.join(conv.path, 'keepdir', 'important.txt')), true, 'conv_wt must remain untouched');

  // Same deletion check in mergeWorktree (conv -> main):
  rmSync(path.join(conv.path, 'keepdir', 'important.txt'));
  commitAll(conv.path, 'conv deletes keepdir/important.txt outside scope');
  const blockedConv = await mergeWorktree({ repo: root, ...conv }, { scope: ['src/a.txt'] });
  assert.equal(blockedConv.status, 'blocked', `expected blocked, got: ${JSON.stringify(blockedConv)}`);
  assert.equal(blockedConv.reason, 'unexpected_deletions');
  assert.deepEqual(blockedConv.files, ['keepdir/important.txt']);
  assert.equal(existsSync(path.join(root, 'keepdir', 'important.txt')), true, 'main repo must remain untouched');

  // When keepdir is explicitly in scope, mergeWorktree allows the deletion.
  const allowedConv = await mergeWorktree({ repo: root, ...conv }, { scope: ['keepdir'] });
  assert.equal(allowedConv.status, 'merged', `expected merged when deletion is in scope, got: ${JSON.stringify(allowedConv)}`);
});

test('junction-tracked-overlap #3: keepIgnored recursively verifies hardlinks in collapsed dirs and detects content divergence or 0n dev/ino', async () => {
  const root = repo('collapsed-dir-hardlink');
  // Main repo tracks a file AND has an ignored file directly in mixdir/ (and mixdir/ is in .git/info/exclude),
  // matching a legacy slot with a real mixdir/ and hardlinked mixdir/secret.bin,
  // while git ls-files --directory inside a slot at baseBeforeMix (0 tracked files in mixdir/) collapses mixdir/!
  mkdirSync(path.join(root, 'mixdir'), { recursive: true });
  writeFileSync(path.join(root, 'mixdir', 'tracked.txt'), 'tracked\n');
  writeFileSync(path.join(root, 'mixdir', 'secret.bin'), 'same-hardlink-content\n');
  commitAll(root, 'add mixdir tracked file');
  writeFileSync(path.join(root, '.git', 'info', 'exclude'), 'mixdir/\n');
  const mainWithMix = git(root, 'rev-parse', 'HEAD').trim();
  const baseBeforeMix = git(root, 'rev-parse', 'HEAD~1').trim();
  clearIgnoredCache(root);

  const conv = await openWorktree({ repo: root, owner: 'session-col00001-0', maxUntracked: 10 });
  const slot = await acquireJobWorktree({
    repo: root, convBranch: conv.branch, baseCommit: baseBeforeMix, jobBranch: 'job/col00001/j1', existingSlots: [],
  });
  legacyLinks(root, slot, 'mixdir/secret.bin');
  assert.equal(lstatSync(path.join(slot.path, 'mixdir')).isSymbolicLink(), false, 'mixdir is a real dir in slot');
  assert.equal(
    lstatSync(path.join(slot.path, 'mixdir', 'secret.bin'), { bigint: true }).ino,
    lstatSync(path.join(root, 'mixdir', 'secret.bin'), { bigint: true }).ino,
    'secret.bin is hardlinked to main repo',
  );
  // Confirm git ls-files --directory inside slot collapses mixdir/ without listing mixdir/secret.bin.
  const slotIgnored = git(slot.path, 'ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory')
    .split('\0').filter(Boolean);
  assert.ok(slotIgnored.includes('mixdir/'), `expected mixdir/ to be collapsed, got: ${JSON.stringify(slotIgnored)}`);
  assert.equal(slotIgnored.some(e => e.startsWith('mixdir/') && e !== 'mixdir/'), false,
    `expected no child entries under collapsed mixdir/, got: ${JSON.stringify(slotIgnored)}`);

  // Case 1: All files inside collapsed mixdir/ are identical hardlinks -> recycle MUST NOT report ignored_clash!
  const rSame = await recycleJobWorktree({
    repo: root, slotPath: slot.path, convPath: conv.path, convBranch: conv.branch, jobBranch: slot.branch,
    links: slot.links,
  });
  assert.equal(rSame.status, 'idle', `collapsed dir with identical hardlinks must recycle cleanly, got: ${JSON.stringify(rSame)}`);

  // Case 2: Re-acquire slot at baseBeforeMix, replace one file inside collapsed dir with different content -> MUST clash!
  const slot2 = await acquireJobWorktree({
    repo: root, convBranch: conv.branch, baseCommit: baseBeforeMix, jobBranch: 'job/col00001/j2',
    existingSlots: [{ ...slot, status: 'idle', owner: null }],
  });
  assert.equal(existsSync(path.join(slot2.path, 'mixdir', 'secret.bin')), false);
  writeFileSync(path.join(slot2.path, 'mixdir', 'secret.bin'), 'DIFFERENT-CONTENT\n');
  const rDiff = await recycleJobWorktree({
    repo: root, slotPath: slot2.path, convPath: conv.path, convBranch: conv.branch, jobBranch: slot2.branch,
    links: slot2.links,
  });
  assert.equal(rDiff.status, 'retained', `collapsed dir with modified file must retain, got: ${JSON.stringify(rDiff)}`);
  assert.equal(rDiff.reason, 'ignored_clash');
  assert.ok(rDiff.files.includes('mixdir/secret.bin'), `clashing file must be listed, got: ${JSON.stringify(rDiff.files)}`);

  // Case 3: Restore hardlink, but simulate 0n ino/dev from rawFs -> MUST be treated as unconfirmable clash!
  rmSync(path.join(slot2.path, 'mixdir', 'secret.bin'));
  legacyLinks(root, slot2, 'mixdir/secret.bin');
  const rZeroIno = await recycleJobWorktree({
    repo: root, slotPath: slot2.path, convPath: conv.path, convBranch: conv.branch, jobBranch: slot2.branch,
    links: slot2.links,
    _lstatSync: (p, opts) => {
      const st = lstatSync(p, opts);
      if (st.isFile() && String(p).endsWith('secret.bin')) {
        return { isSymbolicLink: () => false, isDirectory: () => false, isFile: () => true, dev: st.dev, ino: 0n };
      }
      return st;
    },
  });
  assert.equal(rZeroIno.status, 'retained', '0n ino must be treated as unconfirmable ignored_clash');
  assert.equal(rZeroIno.reason, 'ignored_clash');
  assert.ok(mainWithMix.length > 0);
});

test('review195 #1: unlinking junction overlapping WORKTREE_HEAD restores tracked files cleanly and falls back conservatively on restore failure', async () => {
  const { symlinkSync } = await import('node:fs');
  const root = repo('review195-r1-restore');
  mkdirSync(path.join(root, 'T172-work'), { recursive: true });
  writeFileSync(path.join(root, 'T172-work', 'a.txt'), 'tracked-a\n');
  writeFileSync(path.join(root, 'T172-work', 'b.txt'), 'tracked-b\n');
  commitAll(root, 'add T172-work tracked files');
  clearIgnoredCache(root);

  // Reproduce pre-fix legacy state: worktree HEAD tracks T172-work/{a,b}.txt, while on disk T172-work is a plugin junction -> repo/T172-work.
  const conv = await openWorktree({ repo: root, owner: 'session-r1950001-0', maxUntracked: 10 });
  rmSync(path.join(conv.path, 'T172-work'), { recursive: true, force: true });
  symlinkSync(path.join(root, 'T172-work'), path.join(conv.path, 'T172-work'), 'junction');
  const gitDir = git(conv.path, 'rev-parse', '--absolute-git-dir').trim();
  writeFileSync(path.join(gitDir, 'conversation-links.exclude'), '/T172-work\n/vm\n');
  if (process.platform === 'win32') {
    assert.equal(git(conv.path, 'status', '--porcelain').trim(), '', 'pre-condition: Windows git status is clean through junction');
  }

  // Case 1a: pruneStaleJunctions unlinks junction AND immediately restores HEAD tracked files -> 0 D deletions!
  const pruned = await pruneStaleJunctions(root, conv.path, ['T172-work', 'vm'], {
    targetRefs: [conv.branch, 'HEAD', 'WORKTREE_HEAD'],
    checkMainRepo: true,
    cacheMs: 0,
  });
  assert.equal(pruned.ok, true, `expected ok=true after restore, got: ${JSON.stringify(pruned)}`);
  assert.equal(lstatSync(path.join(conv.path, 'T172-work')).isSymbolicLink(), false, 'T172-work must be a real dir now');
  assert.equal(git(conv.path, 'status', '--porcelain').trim(), '',
    `unlinking junction overlapping WORKTREE_HEAD must NOT leave D deletions, got: ${git(conv.path, 'status', '--porcelain')}`);
  assert.equal(readFileSync(path.join(conv.path, 'T172-work', 'a.txt'), 'utf8'), 'tracked-a\n');
  assert.equal(readFileSync(path.join(conv.path, 'T172-work', 'b.txt'), 'utf8'), 'tracked-b\n');
  assert.equal(readFileSync(path.join(root, 'T172-work', 'a.txt'), 'utf8'), 'tracked-a\n');

  // Case 1b: restore failure -> pruneStaleJunctions returns ok=false (restoreFailed=true) and acquireJobWorktree refuses to borrow that slot.
  const slot1 = await acquireJobWorktree({
    repo: root, convBranch: conv.branch, jobBranch: 'job/r1950001/j1', existingSlots: [],
  });
  const rec = await recycleJobWorktree({
    repo: root, slotPath: slot1.path, convPath: conv.path, convBranch: conv.branch, jobBranch: slot1.branch, links: slot1.links,
  });
  assert.equal(rec.status, 'idle');
  rmSync(path.join(slot1.path, 'T172-work'), { recursive: true, force: true });
  symlinkSync(path.join(root, 'T172-work'), path.join(slot1.path, 'T172-work'), 'junction');
  const slotGitDir = git(slot1.path, 'rev-parse', '--absolute-git-dir').trim();
  writeFileSync(path.join(slotGitDir, 'conversation-links.exclude'), '/T172-work\n/vm\n');

  const failingGitRun = async (dir, args, opts) => {
    if (args[0] === 'checkout' && args[1] === 'HEAD' && args[2] === '--') {
      return { code: 1, stdout: '', stderr: 'simulated checkout HEAD restore failure' };
    }
    const { gitRun: realGitRun } = await import('./worktree.mjs');
    return realGitRun(dir, args, opts);
  };
  const next = await acquireJobWorktree({
    repo: root, convBranch: conv.branch, jobBranch: 'job/r1950001/j2',
    existingSlots: [{ ...slot1, status: 'idle', owner: null, links: ['T172-work', 'vm'] }],
    _gitRun: failingGitRun,
  });
  assert.notEqual(next.slot_id, slot1.slot_id, 'must NOT reuse idle slot when junction restore fails');
});

test('review195 #2/#3/#4: deletion guardrail rejects root scope (ba679ec4 shape), no-scope, and ignores task/report/files_changed text', async () => {
  const root = repo('review195-r234-strict');
  mkdirSync(path.join(root, 'T172-work'), { recursive: true });
  for (let i = 1; i <= 11; i++) {
    writeFileSync(path.join(root, 'T172-work', `f${String(i).padStart(2, '0')}.txt`), `content-${i}\n`);
  }
  commitAll(root, 'add 11 files in T172-work');

  const conv = await openWorktree({ repo: root, owner: 'session-r1950234-0', maxUntracked: 10 });
  const base0 = git(root, 'rev-parse', conv.branch).trim();
  const slot = await acquireJobWorktree({
    repo: root, convBranch: conv.branch, baseCommit: base0, jobBranch: 'job/r1950234/j1', existingSlots: [],
  });
  for (let i = 1; i <= 11; i++) {
    rmSync(path.join(slot.path, 'T172-work', `f${String(i).padStart(2, '0')}.txt`));
  }
  commitAll(slot.path, '20261206-062802-09fbc1: accidental deletion of 11 T172-work files');

  // ba679ec4 shape: scope is the slot root (and also test '.' and conv root) -> MUST be blocked with all 11 files!
  for (const rootScope of [[slot.path], ['.'], [conv.path], [root]]) {
    const blocked = await mergeJobToConv({
      repo: root, convPath: conv.path, convBranch: conv.branch,
      jobPath: slot.path, jobBranch: slot.branch, jobId: '20261206-062802-09fbc1', jobBase: base0,
      scope: rootScope, cwd: slot.path,
    });
    assert.equal(blocked.status, 'blocked', `root scope ${JSON.stringify(rootScope)} must be blocked, got: ${JSON.stringify(blocked)}`);
    assert.equal(blocked.reason, 'unexpected_deletions');
    assert.equal(blocked.count, 11);
  }

  // No scope + task/report/files_changed mentioning T172-work and "clean" -> MUST STILL be blocked (no text matching)!
  const blockedNoScope = await findUnexpectedDeletions(root, conv.branch, slot.branch, {
    worktreePath: slot.path,
    convPath: conv.path,
    cwd: slot.path,
    scope: [],
    writableRoots: [],
    taskText: '参考 T172-work 目录，删除 T172-work/f01.txt，不要删其他文件',
    reportText: JSON.stringify({ summary: 'git status is clean', files_changed: [{ path: 'T172-work/f01.txt', change: 'delete' }] }),
  });
  assert.equal(blockedNoScope.length, 11, `text mentions and files_changed must NEVER authorize deletions, got: ${JSON.stringify(blockedNoScope)}`);
});

test('review195 #5: pruneStaleJunctions and syncIgnored never unlink user manual external junctions or git-tracked symlinks, logging only', async () => {
  const { symlinkSync } = await import('node:fs');
  const root = repo('review195-r5-symlinks');
  mkdirSync(path.join(root, 'keepdir'), { recursive: true });
  writeFileSync(path.join(root, 'keepdir', 'tracked.txt'), 'tracked\n');
  commitAll(root, 'add keepdir/tracked.txt');
  const baseBeforeKeep = git(root, 'rev-parse', 'HEAD~1').trim();
  const mainWithKeep = git(root, 'rev-parse', 'HEAD').trim();

  const conv = await openWorktree({ repo: root, owner: 'session-r1950005-0', maxUntracked: 10 });
  const slot = await acquireJobWorktree({
    repo: root, convBranch: conv.branch, baseCommit: baseBeforeKeep, jobBranch: 'job/r1950005/j1', existingSlots: [],
  });

  // 1. User manually creates an external junction keepdir -> external-user-dir (NOT in links/exclude, target outside repo).
  const externalDir = path.join(tmp, 'review195-r5-external');
  mkdirSync(externalDir, { recursive: true });
  writeFileSync(path.join(externalDir, 'user.txt'), 'user-external-data\n');
  symlinkSync(externalDir, path.join(slot.path, 'keepdir'), 'junction');

  // 2. Also create a git-tracked symlink (mode 120000) in slot HEAD pointing to an inside-repo dir while main tracks a file under it.
  const symTargetBlob = execFileSync('git', ['-C', slot.path, 'hash-object', '-w', '--stdin'], { input: 'src', encoding: 'utf8' }).trim();
  git(slot.path, 'update-index', '--add', '--cacheinfo', `120000,${symTargetBlob},trackedlink`);
  git(slot.path, 'commit', '-q', '-m', 'add git-tracked symlink trackedlink');
  mkdirSync(path.join(root, 'trackedlink'), { recursive: true });
  writeFileSync(path.join(root, 'trackedlink', 'real.txt'), 'real-file\n');
  commitAll(root, 'main adds trackedlink/real.txt');
  if (!existsSync(path.join(slot.path, 'trackedlink'))) {
    symlinkSync(path.join(root, 'trackedlink'), path.join(slot.path, 'trackedlink'), 'junction');
  }
  // Even if trackedlink were listed in links, git-tracked 120000 symlink must NEVER be unlinked!
  const warnings = [];
  const logger = { warn: (msg) => warnings.push(String(msg)) };
  const pruned = await pruneStaleJunctions(root, slot.path, ['trackedlink', ...slot.links], {
    targetRefs: [mainWithKeep, 'HEAD', 'WORKTREE_HEAD'],
    checkMainRepo: true,
    cacheMs: 0,
    logger,
  });
  assert.ok(lstatSync(path.join(slot.path, 'keepdir')).isSymbolicLink(), 'user manual external junction MUST NOT be unlinked');
  assert.ok(lstatSync(path.join(slot.path, 'trackedlink')).isSymbolicLink(), 'git-tracked symlink MUST NOT be unlinked');
  assert.equal(pruned.removed.includes('keepdir'), false);
  assert.equal(pruned.removed.includes('trackedlink'), false);
  assert.ok(warnings.some(w => w.includes('keepdir')), `expected warning log for external junction, got: ${JSON.stringify(warnings)}`);
  assert.ok(warnings.some(w => w.includes('trackedlink')), `expected warning log for git-tracked symlink, got: ${JSON.stringify(warnings)}`);
  assert.equal(readFileSync(path.join(externalDir, 'user.txt'), 'utf8'), 'user-external-data\n');
});

test('review195 #6: relative scope resolves against job cwd (subdirectory), blocking root deletion and allowing subdir deletion', async () => {
  const root = repo('review195-r6-relscope');
  mkdirSync(path.join(root, 'subdir'), { recursive: true });
  writeFileSync(path.join(root, 'a.txt'), 'root-a\n');
  writeFileSync(path.join(root, 'subdir', 'a.txt'), 'subdir-a\n');
  commitAll(root, 'add root a.txt and subdir/a.txt');

  const conv = await openWorktree({ repo: root, owner: 'session-r1950006-0', maxUntracked: 10 });
  const base0 = git(root, 'rev-parse', conv.branch).trim();
  const slot = await acquireJobWorktree({
    repo: root, convBranch: conv.branch, baseCommit: base0, jobBranch: 'job/r1950006/j1', existingSlots: [],
  });

  // Delete BOTH root a.txt (out of scope!) and subdir/a.txt (in scope when cwd = slot/subdir and scope = ['a.txt']).
  rmSync(path.join(slot.path, 'a.txt'));
  rmSync(path.join(slot.path, 'subdir', 'a.txt'));
  commitAll(slot.path, 'delete root a.txt and subdir/a.txt');

  const unexpected = await findUnexpectedDeletions(root, conv.branch, slot.branch, {
    worktreePath: slot.path,
    convPath: conv.path,
    cwd: path.join(slot.path, 'subdir'),
    scope: ['a.txt'],
    writableRoots: [],
  });
  assert.deepEqual(unexpected, ['a.txt'],
    `cwd=slot/subdir + scope=['a.txt'] must block root a.txt and allow subdir/a.txt, got: ${JSON.stringify(unexpected)}`);
});

test('perjob asar removal (Electron simulation): Electron-patched fs fails halfway on .asar leaving .git gone; degraded rawFs retains conservatively; rawFs/rawFsp cleans hardlinked .asar and single slot metadata', async () => {
  const wt = await import('./worktree.mjs');
  assert.equal(typeof wt.cleanupBrokenHardlinkSlot, 'function', 'cleanupBrokenHardlinkSlot must be exported from worktree.mjs');
  assert.ok(wt.rawFs && typeof wt.rawFs.lstatSync === 'function', 'rawFs must be exported from worktree.mjs');
  assert.ok(wt.rawFsp && typeof wt.rawFsp.unlink === 'function', 'rawFsp must be exported from worktree.mjs');

  const root = repo('perjob-asar-half-removed');
  writeFileSync(path.join(root, '.gitignore'), 'vm\nsrc/dump\n*.bin\n*.asar\n');
  mkdirSync(path.join(root, '409-work', 'gates-before'), { recursive: true });
  mkdirSync(path.join(root, '409-work', 'gates-before-r2'), { recursive: true });
  writeFileSync(path.join(root, '409-work', 'gates-before', 'config.yaml'), 'tracked: 1\n');
  writeFileSync(path.join(root, '409-work', 'gates-before-r2', 'config.yaml'), 'tracked: 2\n');
  writeFileSync(path.join(root, '409-work', 'gates-before', 'app.asar'), 'asar-v1-bytes\n');
  writeFileSync(path.join(root, '409-work', 'gates-before-r2', 'app.asar'), 'asar-v2-bytes\n');
  commitAll(root, 'ignore asar files');

  const conv = await openWorktree({ repo: root, owner: 'session-a5a00002-0', maxUntracked: 10 });
  const slot1 = await acquireJobWorktree({
    repo: root, convBranch: conv.branch, jobBranch: 'job/a5a00002/j1', existingSlots: [],
  });
  const slot2 = await acquireJobWorktree({
    repo: root, convBranch: conv.branch, jobBranch: 'job/a5a00002/j2',
    existingSlots: [{ slot_id: slot1.slot_id, path: slot1.path, status: 'in_use', owner: 'j-1' }],
  });

  for (const tree of [slot1, slot2]) legacyLinks(root, tree, '409-work/gates-before/app.asar', '409-work/gates-before-r2/app.asar');
  const meta1 = path.join(root, '.git', 'worktrees', '1');
  const meta2 = path.join(root, '.git', 'worktrees', '2');
  assert.equal(existsSync(meta1), true);
  assert.equal(existsSync(meta2), true);
  const slot2Asar1 = path.join(slot2.path, '409-work', 'gates-before', 'app.asar');
  const slot2Asar2 = path.join(slot2.path, '409-work', 'gates-before-r2', 'app.asar');
  const repoAsar1 = path.join(root, '409-work', 'gates-before', 'app.asar');
  const repoAsar2 = path.join(root, '409-work', 'gates-before-r2', 'app.asar');
  assert.equal(lstatSync(slot2Asar1, { bigint: true }).ino, lstatSync(repoAsar1, { bigint: true }).ino);
  assert.equal(lstatSync(slot2Asar2, { bigint: true }).ino, lstatSync(repoAsar2, { bigint: true }).ino);

  // Merge/remove job branch for slot2 so only the half-deleted working tree + metadata remain.
  const r2 = await recycleJobWorktree({
    repo: root, slotPath: slot2.path, convPath: conv.path, convBranch: conv.branch, jobBranch: slot2.branch, links: slot2.links,
  });
  assert.equal(r2.status, 'idle');

  // Simulate Electron ASAR-patched fs deleting slot2 halfway: deletes .git and tracked files/junctions,
  // then fails with EISDIR/EPERM when attempting to unlink *.asar.
  let fakeIno = 900000n;
  const electronPatchedRemoveHalfway = async (dir) => {
    for (const rel of slot2.links ?? []) {
      const at = path.join(dir, ...rel.split('/'));
      try {
        if (lstatSync(at).isSymbolicLink()) rmSync(at, { recursive: true, force: true });
      } catch {}
    }
    let firstError = null;
    const walkRemove = (cur) => {
      for (const name of wt.rawFs.readdirSync(cur)) {
        const p = path.join(cur, name);
        const st = lstatSync(p);
        if (st.isDirectory()) {
          walkRemove(p);
          try { wt.rawFs.rmdirSync(p); } catch {}
        } else if (name.endsWith('.asar')) {
          if (!firstError) {
            const err = new Error(`EISDIR: illegal operation on a directory, unlink '${p}'`);
            err.code = 'EISDIR';
            firstError = err;
          }
        } else {
          rmSync(p, { force: true });
        }
      }
    };
    walkRemove(dir);
    return firstError;
  };
  const halfErr = await electronPatchedRemoveHalfway(slot2.path);
  assert.equal(halfErr?.code, 'EISDIR', 'simulated Electron ASAR deletion must fail halfway on .asar');
  assert.equal(existsSync(path.join(slot2.path, '.git')), false, '.git is gone after half-deletion');
  assert.equal(existsSync(slot2Asar1), true, 'app.asar #1 remains behind');
  assert.equal(existsSync(slot2Asar2), true, 'app.asar #2 remains behind');

  // 1. Degraded original-fs: MUST retain conservatively, log warning, delete NOTHING.
  const degradedWarns = [];
  const degradedRes = await wt.cleanupBrokenHardlinkSlot({
    repo: root, slotId: slot2.slot_id, slotPath: slot2.path, convPath: conv.path, convBranch: conv.branch,
    _rawFsDegraded: true, _logger: { warn(m) { degradedWarns.push(String(m)); } },
  });
  assert.equal(degradedRes.status, 'retained');
  assert.equal(degradedRes.reason, 'broken_slot_rawfs_degraded');
  assert.match(degradedWarns.join('\n'), /original-fs/);
  assert.equal(existsSync(slot2Asar1), true);
  assert.equal(existsSync(meta2), true);

  // 2. Simulated Electron-patched fs (treats .asar as virtual directory / unreadable file ID): MUST retain, delete NOTHING.
  const patchedFs = {
    ...wt.rawFs,
    lstatSync(p, opts) {
      if (String(p).endsWith('.asar')) {
        return {
          isFile: () => false,
          isDirectory: () => true,
          isSymbolicLink: () => false,
          ino: ++fakeIno,
          dev: 1n,
          nlink: 1n,
        };
      }
      return wt.rawFs.lstatSync(p, opts);
    },
    readdirSync(p, opts) {
      if (String(p).endsWith('.asar')) {
        const err = new Error('EACCES: virtual asar archive cannot be listed');
        err.code = 'EACCES';
        throw err;
      }
      return wt.rawFs.readdirSync(p, opts);
    },
  };
  const statFailWarns = [];
  const statFailRes = await wt.cleanupBrokenHardlinkSlot({
    repo: root, slotId: slot2.slot_id, slotPath: slot2.path, convPath: conv.path, convBranch: conv.branch,
    _rawFs: patchedFs, _rawFsp: wt.rawFsp, _logger: { warn(m) { statFailWarns.push(String(m)); } },
  });
  assert.equal(statFailRes.status, 'retained');
  assert.equal(statFailRes.reason, 'broken_slot_stat_failed');
  assert.equal(existsSync(slot2Asar1), true, 'must delete nothing when stat/readdir fails');
  assert.equal(existsSync(meta2), true);

  // 3. Real rawFs / rawFsp: verifies hardlinks via file ID, removes hardlinks + empty dirs + ONLY slot2 metadata.
  const cleaned = await wt.cleanupBrokenHardlinkSlot({
    repo: root, slotId: slot2.slot_id, slotPath: slot2.path, convPath: conv.path, convBranch: conv.branch,
    _rawFs: wt.rawFs, _rawFsp: wt.rawFsp, _logger: { warn() {}, info() {} },
  });
  assert.equal(cleaned.status, 'cleaned', `expected cleaned, got: ${JSON.stringify(cleaned)}`);
  assert.equal(cleaned.removed_files, 2);
  assert.equal(existsSync(slot2.path), false, 'broken slot directory must be removed');
  assert.equal(existsSync(meta2), false, 'slot2 .git/worktrees/2 metadata must be removed');
  assert.equal(existsSync(meta1), true, 'sibling slot1 .git/worktrees/1 metadata MUST remain untouched');
  assert.equal(existsSync(slot1.path), true, 'sibling slot1 directory MUST remain untouched');
  assert.equal(readFileSync(repoAsar1, 'utf8'), 'asar-v1-bytes\n', 'repo original app.asar #1 must remain intact');
  assert.equal(readFileSync(repoAsar2, 'utf8'), 'asar-v2-bytes\n', 'repo original app.asar #2 must remain intact');
});

test('Review194 #1 (TOCTOU & dev=0n): file replaced with independent copy or parent dir swapped to junction during unlink window must not be deleted and stays retained', async () => {
  const { symlinkSync } = await import('node:fs');
  const wt = await import('./worktree.mjs');

  // --- Sub-case 1: File replaced with independent non-hardlink copy during EBUSY retry window ---
  const root1 = repo('perjob-toctou-replace');
  writeFileSync(path.join(root1, '.gitignore'), 'vm\nsrc/dump\n*.bin\n*.asar\n');
  mkdirSync(path.join(root1, '409-work', 'gates-before'), { recursive: true });
  mkdirSync(path.join(root1, '409-work', 'gates-before-r2'), { recursive: true });
  writeFileSync(path.join(root1, '409-work', 'gates-before', 'config.yaml'), 'tracked: 1\n');
  writeFileSync(path.join(root1, '409-work', 'gates-before-r2', 'config.yaml'), 'tracked: 2\n');
  writeFileSync(path.join(root1, '409-work', 'gates-before', 'a.asar'), 'orig-a\n');
  writeFileSync(path.join(root1, '409-work', 'gates-before-r2', 'b.asar'), 'orig-b\n');
  commitAll(root1, 'setup toctou replace');

  const conv1 = await openWorktree({ repo: root1, owner: 'session-t0c00001-0', maxUntracked: 10 });
  const slot1 = await acquireJobWorktree({
    repo: root1, convBranch: conv1.branch, jobBranch: 'job/t0c00001/j1', existingSlots: [],
  });
  legacyLinks(root1, slot1, '409-work/gates-before/a.asar', '409-work/gates-before-r2/b.asar');
  const rec1 = await recycleJobWorktree({
    repo: root1, slotPath: slot1.path, convPath: conv1.path, convBranch: conv1.branch, jobBranch: slot1.branch, links: slot1.links,
  });
  assert.equal(rec1.status, 'idle');
  // Unlink junctions and break slot1 so only hardlinked a.asar and b.asar remain (no .git), keeping .git/worktrees/1 metadata.
  for (const rel of slot1.links ?? []) {
    const at = path.join(slot1.path, ...rel.split('/'));
    try { if (lstatSync(at).isSymbolicLink()) rmSync(at, { recursive: true, force: true }); } catch {}
  }
  rmSync(path.join(slot1.path, '.git'), { force: true });
  rmSync(path.join(slot1.path, '.gitignore'), { force: true });
  rmSync(path.join(slot1.path, 'src'), { recursive: true, force: true });
  rmSync(path.join(slot1.path, '409-work', 'gates-before', 'config.yaml'), { force: true });
  rmSync(path.join(slot1.path, '409-work', 'gates-before-r2', 'config.yaml'), { force: true });

  const slot1A = path.join(slot1.path, '409-work', 'gates-before', 'a.asar');
  const slot1B = path.join(slot1.path, '409-work', 'gates-before-r2', 'b.asar');
  const meta1 = path.join(root1, '.git', 'worktrees', '1');
  let firedReplace = false;
  const fspWithReplaceRace = {
    ...wt.rawFsp,
    async unlink(p) {
      if (!firedReplace && path.resolve(p) === path.resolve(slot1A)) {
        firedReplace = true;
        // During retry window, replace b.asar with a fresh independent non-hardlinked file!
        rmSync(slot1B, { force: true });
        writeFileSync(slot1B, 'NEW-INDEPENDENT-USER-DATA\n');
        const err = new Error(`EBUSY: resource busy or locked, unlink '${p}'`);
        err.code = 'EBUSY';
        throw err;
      }
      return wt.rawFsp.unlink(p);
    },
  };
  const warns1 = [];
  const res1 = await wt.cleanupBrokenHardlinkSlot({
    repo: root1, slotId: slot1.slot_id, slotPath: slot1.path, convPath: conv1.path, convBranch: conv1.branch,
    _rawFs: wt.rawFs, _rawFsp: fspWithReplaceRace, _logger: { warn(m) { warns1.push(String(m)); } },
  });
  assert.equal(firedReplace, true, 'EBUSY race hook must have fired');
  assert.equal(res1.status, 'retained', `TOCTOU file replacement must keep slot retained, got: ${JSON.stringify(res1)}`);
  assert.equal(existsSync(slot1B), true, 'newly written independent b.asar MUST NOT be deleted');
  assert.equal(readFileSync(slot1B, 'utf8'), 'NEW-INDEPENDENT-USER-DATA\n');
  assert.equal(existsSync(meta1), true, '.git/worktrees/1 metadata must stay intact when slot stays retained');
  assert.equal(readFileSync(path.join(root1, '409-work', 'gates-before', 'a.asar'), 'utf8'), 'orig-a\n');
  assert.equal(readFileSync(path.join(root1, '409-work', 'gates-before-r2', 'b.asar'), 'utf8'), 'orig-b\n');

  // --- Sub-case 2: Parent dir swapped to a junction/symlink pointing into main repo during unlink window ---
  const root2 = repo('perjob-toctou-junction');
  writeFileSync(path.join(root2, '.gitignore'), 'vm\nsrc/dump\n*.bin\n*.asar\n');
  mkdirSync(path.join(root2, '409-work', 'gates-before'), { recursive: true });
  mkdirSync(path.join(root2, '409-work', 'gates-before-r2'), { recursive: true });
  writeFileSync(path.join(root2, '409-work', 'gates-before', 'config.yaml'), 'tracked: 1\n');
  writeFileSync(path.join(root2, '409-work', 'gates-before-r2', 'config.yaml'), 'tracked: 2\n');
  writeFileSync(path.join(root2, '409-work', 'gates-before', 'a.asar'), 'orig-a2\n');
  writeFileSync(path.join(root2, '409-work', 'gates-before-r2', 'b.asar'), 'orig-b2\n');
  commitAll(root2, 'setup toctou junction');

  const conv2 = await openWorktree({ repo: root2, owner: 'session-t0c00002-0', maxUntracked: 10 });
  const slot2 = await acquireJobWorktree({
    repo: root2, convBranch: conv2.branch, jobBranch: 'job/t0c00002/j1', existingSlots: [],
  });
  legacyLinks(root2, slot2, '409-work/gates-before/a.asar', '409-work/gates-before-r2/b.asar');
  const rec2 = await recycleJobWorktree({
    repo: root2, slotPath: slot2.path, convPath: conv2.path, convBranch: conv2.branch, jobBranch: slot2.branch, links: slot2.links,
  });
  assert.equal(rec2.status, 'idle');
  for (const rel of slot2.links ?? []) {
    const at = path.join(slot2.path, ...rel.split('/'));
    try { if (lstatSync(at).isSymbolicLink()) rmSync(at, { recursive: true, force: true }); } catch {}
  }
  rmSync(path.join(slot2.path, '.git'), { force: true });
  rmSync(path.join(slot2.path, '.gitignore'), { force: true });
  rmSync(path.join(slot2.path, 'src'), { recursive: true, force: true });
  rmSync(path.join(slot2.path, '409-work', 'gates-before', 'config.yaml'), { force: true });
  rmSync(path.join(slot2.path, '409-work', 'gates-before-r2', 'config.yaml'), { force: true });

  const slot2A = path.join(slot2.path, '409-work', 'gates-before', 'a.asar');
  const slot2DirR2 = path.join(slot2.path, '409-work', 'gates-before-r2');
  const repoDirR2 = path.join(root2, '409-work', 'gates-before-r2');
  const repoB2 = path.join(repoDirR2, 'b.asar');
  const meta2 = path.join(root2, '.git', 'worktrees', '1');
  let firedJunction = false;
  const fspWithJunctionRace = {
    ...wt.rawFsp,
    async unlink(p) {
      if (!firedJunction && path.resolve(p) === path.resolve(slot2A)) {
        firedJunction = true;
        // Replace gates-before-r2 directory with a junction/symlink pointing directly to main repo's directory!
        rmSync(slot2DirR2, { recursive: true, force: true });
        symlinkSync(repoDirR2, slot2DirR2, process.platform === 'win32' ? 'junction' : 'dir');
        const err = new Error(`EBUSY: resource busy or locked, unlink '${p}'`);
        err.code = 'EBUSY';
        throw err;
      }
      return wt.rawFsp.unlink(p);
    },
  };
  const warns2 = [];
  const res2 = await wt.cleanupBrokenHardlinkSlot({
    repo: root2, slotId: slot2.slot_id, slotPath: slot2.path, convPath: conv2.path, convBranch: conv2.branch,
    _rawFs: wt.rawFs, _rawFsp: fspWithJunctionRace, _logger: { warn(m) { warns2.push(String(m)); } },
  });
  assert.equal(firedJunction, true, 'EBUSY junction race hook must have fired');
  assert.equal(res2.status, 'retained', `TOCTOU parent-dir junction swap must keep slot retained, got: ${JSON.stringify(res2)}`);
  assert.equal(existsSync(repoB2), true, 'main repo b.asar MUST NOT be deleted through swapped junction!');
  assert.equal(readFileSync(repoB2, 'utf8'), 'orig-b2\n');
  assert.equal(existsSync(meta2), true, '.git/worktrees/1 metadata must stay intact');

  // --- Sub-case 3: dev === 0n must be rejected as unverifiable (broken_slot_stat_failed) ---
  const zeroDevFs = {
    ...wt.rawFs,
    lstatSync(p, opts) {
      const st = wt.rawFs.lstatSync(p, opts);
      if (opts?.bigint && String(p).endsWith('.asar')) {
        return {
          isFile: () => st.isFile(),
          isDirectory: () => st.isDirectory(),
          isSymbolicLink: () => st.isSymbolicLink(),
          dev: 0n,
          ino: st.ino,
          nlink: st.nlink,
          size: st.size,
          mtimeNs: st.mtimeNs,
        };
      }
      return st;
    },
  };
  // Use a fresh clean broken slot for dev=0n test
  const root3 = repo('perjob-dev-zero');
  writeFileSync(path.join(root3, '.gitignore'), 'vm\nsrc/dump\n*.bin\n*.asar\n');
  mkdirSync(path.join(root3, '409-work', 'gates-before'), { recursive: true });
  writeFileSync(path.join(root3, '409-work', 'gates-before', 'config.yaml'), 'tracked: 1\n');
  writeFileSync(path.join(root3, '409-work', 'gates-before', 'a.asar'), 'orig-zero\n');
  commitAll(root3, 'setup dev=0');
  const conv3 = await openWorktree({ repo: root3, owner: 'session-t0c00003-0', maxUntracked: 10 });
  const slot3 = await acquireJobWorktree({
    repo: root3, convBranch: conv3.branch, jobBranch: 'job/t0c00003/j1', existingSlots: [],
  });
  legacyLinks(root3, slot3, '409-work/gates-before/a.asar');
  const rec3 = await recycleJobWorktree({
    repo: root3, slotPath: slot3.path, convPath: conv3.path, convBranch: conv3.branch, jobBranch: slot3.branch, links: slot3.links,
  });
  assert.equal(rec3.status, 'idle');
  for (const rel of slot3.links ?? []) {
    const at = path.join(slot3.path, ...rel.split('/'));
    try { if (lstatSync(at).isSymbolicLink()) rmSync(at, { recursive: true, force: true }); } catch {}
  }
  rmSync(path.join(slot3.path, '.git'), { force: true });
  rmSync(path.join(slot3.path, '.gitignore'), { force: true });
  rmSync(path.join(slot3.path, 'src'), { recursive: true, force: true });
  rmSync(path.join(slot3.path, '409-work', 'gates-before', 'config.yaml'), { force: true });
  const resZero = await wt.cleanupBrokenHardlinkSlot({
    repo: root3, slotId: slot3.slot_id, slotPath: slot3.path, convPath: conv3.path, convBranch: conv3.branch,
    _rawFs: zeroDevFs, _rawFsp: wt.rawFsp, _logger: { warn() {} },
  });
  assert.equal(resZero.status, 'retained', `dev=0n must stay retained, got: ${JSON.stringify(resZero)}`);
  assert.equal(resZero.reason, 'broken_slot_stat_failed');
  assert.equal(existsSync(path.join(slot3.path, '409-work', 'gates-before', 'a.asar')), true, 'dev=0n must delete nothing');
});

test('Review194 #2 (ENOENT + unmerged branch ahead): must not remove metadata or return cleaned when jobBranch has unmerged commits', async () => {
  const wt = await import('./worktree.mjs');
  const root = repo('perjob-enoent-unmerged');
  const conv = await openWorktree({ repo: root, owner: 'session-e0000001-0', maxUntracked: 10 });
  const slot = await acquireJobWorktree({
    repo: root, convBranch: conv.branch, jobBranch: 'job/e0000001/j1', existingSlots: [],
  });

  // Make an unmerged commit on jobBranch (ahead = 1 relative to convBranch).
  writeFileSync(path.join(slot.path, 'src', 'unmerged.txt'), 'important-unmerged-work\n');
  commitAll(slot.path, 'unmerged job commit');
  assert.equal(git(root, 'rev-list', '--count', `${conv.branch}..${slot.branch}`).trim(), '1');

  // Remove the slot directory completely (ENOENT) while .git/worktrees/1 metadata still exists.
  const meta1 = path.join(root, '.git', 'worktrees', '1');
  assert.equal(existsSync(meta1), true);
  rmSync(slot.path, { recursive: true, force: true });
  assert.equal(existsSync(slot.path), false);

  const warns = [];
  const res = await wt.cleanupBrokenHardlinkSlot({
    repo: root, slotId: slot.slot_id, slotPath: slot.path, convPath: conv.path,
    convBranch: conv.branch, jobBranch: slot.branch,
    _rawFs: wt.rawFs, _rawFsp: wt.rawFsp, _logger: { warn(m) { warns.push(String(m)); } },
  });
  assert.equal(res.status, 'retained', `ENOENT with ahead=1 branch MUST stay retained, got: ${JSON.stringify(res)}`);
  assert.equal(res.reason, 'broken_slot_unmerged_branch');
  assert.equal(existsSync(meta1), true, '.git/worktrees/1 metadata MUST NOT be deleted when branch is ahead');
  assert.equal(git(root, 'rev-list', '--count', `${conv.branch}..${slot.branch}`).trim(), '1', 'unmerged branch must remain intact');
  assert.match(warns.join('\n'), /未并回|unmerged/i);
});

test('logger receiver binding: cleanupBrokenHardlinkSlot failure path works with a this-dependent logger', async () => {
  const wt = await import('./worktree.mjs');
  const root = repo('logger-this-binding');
  const conv = await openWorktree({ repo: root, owner: 'session-l0000001-0', maxUntracked: 10 });
  const slot = await acquireJobWorktree({
    repo: root, convBranch: conv.branch, jobBranch: 'job/l0000001/j1', existingSlots: [],
  });
  // Remove .git while leaving a non-hardlink file so cleanupBrokenHardlinkSlot takes the retain() -> warn() failure path.
  rmSync(path.join(slot.path, '.git'), { force: true });
  writeFileSync(path.join(slot.path, 'independent.txt'), 'not-a-hardlink\n');

  // Cordis-like callable logger whose .warn() invokes `this(...)`; detached call throws `TypeError: this is not a function`.
  const warns = [];
  function cordisLogger(msg) { warns.push(String(msg)); }
  cordisLogger.warn = function warn(msg) { return this(msg); };

  const res = await wt.cleanupBrokenHardlinkSlot({
    repo: root, slotId: slot.slot_id, slotPath: slot.path, convPath: conv.path,
    convBranch: conv.branch, jobBranch: null,
    _rawFs: wt.rawFs, _rawFsp: wt.rawFsp, _logger: cordisLogger,
  });
  assert.equal(res.status, 'retained', `expected retained without throwing, got: ${JSON.stringify(res)}`);
  assert.equal(res.reason, 'broken_slot_non_hardlink');
  assert.ok(warns.length > 0, 'this-dependent logger.warn must receive the warning');
});

test('guard: repo .mjs files must not detach logger methods before calling', async () => {
  const { readdirSync } = await import('node:fs');
  const repoRoot = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
  const mjsFiles = [];
  const walk = (dir) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === 'node_modules' || ent.name === '.git' || ent.name === 'audit') continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile() && ent.name.endsWith('.mjs')) mjsFiles.push(full);
    }
  };
  walk(repoRoot);
  assert.ok(mjsFiles.length >= 10, `expected to scan repo .mjs files, found ${mjsFiles.length}`);

  const detachedLoggerCall = /\([^()\n]*(?:\?\.)?(?:warn|info|error|debug)\s*(?:\?\?|\|\|)[^()\n]*\)\s*\(/;
  const violations = [];
  for (const file of mjsFiles) {
    const rel = path.relative(repoRoot, file).replace(/\\/g, '/');
    const lines = readFileSync(file, 'utf8').split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if (detachedLoggerCall.test(lines[i])) {
        violations.push(`${rel}:${i + 1}: ${lines[i].trim()}`);
      }
    }
  }
  assert.deepEqual(
    violations,
    [],
    `禁止把 logger 方法拆出来再调用（脱离 receiver 会在 Cordis logger 上抛 this is not a function），请改成 x?.warn ? x.warn(m) : console.warn(m)（同理适用于 info/error/debug）：\n${violations.join('\n')}`,
  );
});

test('narrowing #1 (locked hardlink on remove): recycleJobWorktree(remove=true) aborts before deleting .git or junctions when ignored hardlink unlink fails', async () => {
  const wt = await import('./worktree.mjs');
  const root = repo('shrink-locked-asar');
  writeFileSync(path.join(root, '.gitignore'), 'vm\n*.asar\n');
  mkdirSync(path.join(root, 'vm'), { recursive: true });
  writeFileSync(path.join(root, 'vm', 'img.bin'), 'vm-data\n');
  mkdirSync(path.join(root, '409-work', 'gates-before'), { recursive: true });
  writeFileSync(path.join(root, '409-work', 'gates-before', 'config.yaml'), 'tracked: 1\n');
  writeFileSync(path.join(root, '409-work', 'gates-before', 'app.asar'), 'asar-bytes\n');
  commitAll(root, 'ignore vm and asar');

  const conv = await openWorktree({ repo: root, owner: 'session-n1000001-0', maxUntracked: 10 });
  const slot = await acquireJobWorktree({
    repo: root, convBranch: conv.branch, jobBranch: 'job/n1000001/j1', existingSlots: [],
  });
  legacyLinks(root, slot, 'vm', '409-work/gates-before/app.asar');
  const meta1 = path.join(root, '.git', 'worktrees', '1');
  assert.equal(existsSync(path.join(slot.path, '.git')), true);
  assert.equal(lstatSync(path.join(slot.path, 'vm')).isSymbolicLink(), true);
  assert.equal(existsSync(path.join(slot.path, '409-work', 'gates-before', 'app.asar')), true);

  // Recycle once to idle first (healthy idle slot, matching _j/6 and _j/9 before shrinkIdlePool).
  const idleRes = await recycleJobWorktree({
    repo: root, slotPath: slot.path, convPath: conv.path, convBranch: conv.branch, jobBranch: slot.branch,
    links: slot.links,
  });
  assert.equal(idleRes.status, 'idle');

  // Now shrinkIdlePool calls recycleJobWorktree(..., remove: true) while app.asar is locked by host (EBUSY).
  const lockedFsp = {
    ...wt.rawFsp,
    unlink: async (target) => {
      if (String(target).endsWith('.asar')) {
        const err = new Error(`EBUSY: resource busy or locked, unlink '${target}'`);
        err.code = 'EBUSY';
        throw err;
      }
      return wt.rawFsp.unlink(target);
    },
  };
  const rem = await recycleJobWorktree({
    repo: root, slotPath: slot.path, convPath: conv.path, convBranch: conv.branch, jobBranch: null,
    links: slot.links, remove: true, _rawFsp: lockedFsp,
  });
  assert.equal(rem.status, 'retained', `locked ignored hardlink must abort remove cleanly, got: ${JSON.stringify(rem)}`);
  assert.equal(rem.reason, 'remove_failed');
  assert.equal(existsSync(path.join(slot.path, '.git')), true, '.git MUST remain intact when locked hardlink aborts remove');
  assert.equal(lstatSync(path.join(slot.path, 'vm')).isSymbolicLink(), true, 'junctions MUST remain intact when locked hardlink aborts remove');
  assert.equal(existsSync(meta1), true, '.git/worktrees/1 metadata MUST remain intact');
});

test('narrowing #2 (null jobBranch with unmerged metadata HEAD): cleanupBrokenHardlinkSlot must not clean slot or metadata when .git/worktrees/<entry>/HEAD points to an unmerged branch', async () => {
  const wt = await import('./worktree.mjs');
  const root = repo('null-branch-unmerged-meta');
  const conv = await openWorktree({ repo: root, owner: 'session-n2000001-0', maxUntracked: 10 });
  const slot = await acquireJobWorktree({
    repo: root, convBranch: conv.branch, jobBranch: 'job/n2000001/j1', existingSlots: [],
  });
  writeFileSync(path.join(slot.path, 'src', 'unmerged.txt'), 'unmerged-work\n');
  commitAll(slot.path, 'unmerged commit');
  assert.equal(git(root, 'rev-list', '--count', `${conv.branch}..${slot.branch}`).trim(), '1');

  const meta1 = path.join(root, '.git', 'worktrees', '1');
  rmSync(slot.path, { recursive: true, force: true });
  assert.equal(existsSync(meta1), true);

  // jobBranch is null (e.g. lost/corrupted job-worktrees.json field), yet .git/worktrees/1/HEAD still points to job/n2000001/j1.
  const warns = [];
  const res = await wt.cleanupBrokenHardlinkSlot({
    repo: root, slotId: slot.slot_id, slotPath: slot.path, convPath: conv.path,
    convBranch: conv.branch, jobBranch: null,
    _rawFs: wt.rawFs, _rawFsp: wt.rawFsp, _logger: { warn(m) { warns.push(String(m)); } },
  });
  assert.equal(res.status, 'retained', `null jobBranch with unmerged metadata HEAD MUST stay retained, got: ${JSON.stringify(res)}`);
  assert.equal(res.reason, 'broken_slot_unmerged_branch');
  assert.equal(existsSync(meta1), true, '.git/worktrees/1 metadata MUST NOT be removed');
});

test('narrowing #3 (transient non-ENOENT stat error on .git): isDotGitConfirmedMissing returns false on EACCES/EBUSY and true only on ENOENT', async () => {
  const wt = await import('./worktree.mjs');
  assert.equal(typeof wt.isDotGitConfirmedMissing, 'function', 'isDotGitConfirmedMissing must be exported from worktree.mjs');
  const fakeDir = path.join(tmpdir(), 'fake-slot-check');
  const dirStat = { isDirectory: () => true, isSymbolicLink: () => false };
  const mkFs = (errCode) => ({
    lstatSync(p) {
      if (p === fakeDir) return dirStat;
      const err = new Error(`mock ${errCode}`);
      err.code = errCode;
      throw err;
    },
  });
  assert.equal(wt.isDotGitConfirmedMissing(fakeDir, mkFs('EACCES')), false, 'EACCES on .git must NOT classify slot as broken');
  assert.equal(wt.isDotGitConfirmedMissing(fakeDir, mkFs('EBUSY')), false, 'EBUSY on .git must NOT classify slot as broken');
  assert.equal(wt.isDotGitConfirmedMissing(fakeDir, mkFs('ENOENT')), true, 'ENOENT on .git must confirm missing');
});

test('review199 #1 (pre-unlink TOCTOU & fail-closed realpath): recycleJobWorktree(remove=true) re-verifies inside retryFsBusy and aborts when parent swapped to junction or realpath fails', async () => {
  const { symlinkSync } = await import('node:fs');
  const wt = await import('./worktree.mjs');

  // Part A: parent dir swapped to repo junction during EBUSY retry window must NOT unlink repo original!
  const rootA = repo('r199-1a-toctou');
  writeFileSync(path.join(rootA, '.gitignore'), '*.asar\n');
  mkdirSync(path.join(rootA, '409-work', 'gates-before'), { recursive: true });
  writeFileSync(path.join(rootA, '409-work', 'gates-before', 'config.yaml'), 'tracked: 1\n');
  writeFileSync(path.join(rootA, '409-work', 'gates-before', 'app.asar'), 'precious-repo-asar\n');
  commitAll(rootA, 'add asar');
  const convA = await openWorktree({ repo: rootA, owner: 'session-r19901a-0', maxUntracked: 10 });
  const slotA = await acquireJobWorktree({ repo: rootA, convBranch: convA.branch, jobBranch: 'job/r19901a/j1', existingSlots: [] });
  legacyLinks(rootA, slotA, '409-work/gates-before/app.asar');
  assert.equal((await recycleJobWorktree({ repo: rootA, slotPath: slotA.path, convPath: convA.path, convBranch: convA.branch, jobBranch: slotA.branch, links: slotA.links })).status, 'idle');

  const slotParent = path.join(slotA.path, '409-work', 'gates-before');
  const repoParent = path.join(rootA, '409-work', 'gates-before');
  const repoAsar = path.join(repoParent, 'app.asar');
  let unlinkCalls = 0;
  const toctouFsp = {
    ...wt.rawFsp,
    unlink: async (target) => {
      unlinkCalls++;
      if (unlinkCalls === 1 && String(target).endsWith('app.asar')) {
        // Swap parent dir into a junction/symlink pointing at main repo's 409-work/gates-before during EBUSY retry window!
        rmSync(slotParent, { recursive: true, force: true });
        symlinkSync(repoParent, slotParent, process.platform === 'win32' ? 'junction' : 'dir');
        const err = new Error('EBUSY: mock retry window');
        err.code = 'EBUSY';
        throw err;
      }
      return wt.rawFsp.unlink(target);
    },
  };
  const resA = await recycleJobWorktree({
    repo: rootA, slotPath: slotA.path, convPath: convA.path, convBranch: convA.branch, jobBranch: null,
    links: slotA.links, remove: true, _rawFs: wt.rawFs, _rawFsp: toctouFsp,
  });
  assert.equal(resA.status, 'retained', `TOCTOU junction swap in retry window must abort to retained, got: ${JSON.stringify(resA)}`);
  assert.equal(unlinkCalls, 1, 'second retry MUST NOT call unlink after parent swapped to junction');
  assert.equal(existsSync(repoAsar), true, 'main repo app.asar MUST NOT be deleted through swapped junction');
  assert.equal(readFileSync(repoAsar, 'utf8'), 'precious-repo-asar\n');

  // Part B: realpathSync failure on target file must fail-closed (retained) instead of falling back to literal path!
  const rootB = repo('r199-1b-realpath');
  writeFileSync(path.join(rootB, '.gitignore'), '*.asar\n');
  mkdirSync(path.join(rootB, '409-work', 'gates-before'), { recursive: true });
  writeFileSync(path.join(rootB, '409-work', 'gates-before', 'config.yaml'), 'tracked: 1\n');
  writeFileSync(path.join(rootB, '409-work', 'gates-before', 'app.asar'), 'precious-repo-asar-b\n');
  commitAll(rootB, 'add asar b');
  const convB = await openWorktree({ repo: rootB, owner: 'session-r19901b-0', maxUntracked: 10 });
  const slotB = await acquireJobWorktree({ repo: rootB, convBranch: convB.branch, jobBranch: 'job/r19901b/j1', existingSlots: [] });
  legacyLinks(rootB, slotB, '409-work/gates-before/app.asar');
  assert.equal((await recycleJobWorktree({ repo: rootB, slotPath: slotB.path, convPath: convB.path, convBranch: convB.branch, jobBranch: slotB.branch, links: slotB.links })).status, 'idle');

  const baseReal = wt.rawFs.realpathSync.native ?? wt.rawFs.realpathSync;
  const throwingReal = (p) => {
    if (String(p).endsWith('app.asar')) {
      const err = new Error('EACCES: mock realpath failure');
      err.code = 'EACCES';
      throw err;
    }
    return baseReal(p);
  };
  throwingReal.native = throwingReal;
  const failRealFs = { ...wt.rawFs, realpathSync: throwingReal };
  let unlinkedB = false;
  const spyFsp = {
    ...wt.rawFsp,
    unlink: async (p) => { unlinkedB = true; return wt.rawFsp.unlink(p); },
  };
  const resB = await recycleJobWorktree({
    repo: rootB, slotPath: slotB.path, convPath: convB.path, convBranch: convB.branch, jobBranch: null,
    links: slotB.links, remove: true, _rawFs: failRealFs, _rawFsp: spyFsp,
  });
  assert.equal(resB.status, 'retained', `realpath failure must fail-closed to retained, got: ${JSON.stringify(resB)}`);
  assert.equal(unlinkedB, false, 'unlink MUST NOT run when realpath resolution fails');
  assert.equal(existsSync(path.join(slotB.path, '.git')), true, '.git MUST remain intact on realpath abort');
});

test('review199 #2 (detached HEAD commit with non-null jobBranch): cleanupBrokenHardlinkSlot must still check metadata detached commit when jobBranch is non-null', async () => {
  const wt = await import('./worktree.mjs');
  const root = repo('r199-2-detached-with-branch');
  const conv = await openWorktree({ repo: root, owner: 'session-r19902-0', maxUntracked: 10 });
  const slot = await acquireJobWorktree({ repo: root, convBranch: conv.branch, jobBranch: 'job/r19902/j1', existingSlots: [] });
  // Detach HEAD in slot and create an unmerged detached commit while job/r19902/j1 stays at conv (ahead=0).
  git(slot.path, 'checkout', '--quiet', '--detach', 'HEAD');
  writeFileSync(path.join(slot.path, 'src', 'detached-only.txt'), 'unmerged-detached-work\n');
  commitAll(slot.path, 'unmerged detached commit');
  const detachedSha = git(slot.path, 'rev-parse', 'HEAD').trim();
  const meta1 = path.join(root, '.git', 'worktrees', '1');
  assert.equal(readFileSync(path.join(meta1, 'HEAD'), 'utf8').trim(), detachedSha);

  rmSync(slot.path, { recursive: true, force: true });
  const res = await wt.cleanupBrokenHardlinkSlot({
    repo: root, slotId: slot.slot_id, slotPath: slot.path, convPath: conv.path,
    convBranch: conv.branch, jobBranch: slot.branch,
    _rawFs: wt.rawFs, _rawFsp: wt.rawFsp, _logger: { warn() {} },
  });
  assert.equal(res.status, 'retained', `unmerged detached HEAD commit MUST stay retained even with non-null jobBranch, got: ${JSON.stringify(res)}`);
  assert.equal(res.reason, 'broken_slot_unmerged_branch');
  assert.equal(existsSync(meta1), true, '.git/worktrees/1 metadata MUST NOT be removed');
});

test('review199 #3 (branch deletion scope): cleanupBrokenHardlinkSlot must NEVER delete non-job/* or convBranch even when merged into convBranch', async () => {
  const wt = await import('./worktree.mjs');
  const root = repo('r199-3-branch-delete-scope');
  const conv = await openWorktree({ repo: root, owner: 'session-r19903-0', maxUntracked: 10 });
  git(root, 'branch', 'feat/base', conv.branch);
  const slot = await acquireJobWorktree({ repo: root, convBranch: conv.branch, jobBranch: 'job/r19903/j1', existingSlots: [] });
  const meta1 = path.join(root, '.git', 'worktrees', '1');
  // Point metadata HEAD to feat/base (merged ancestor of convBranch, NOT a job/* branch).
  writeFileSync(path.join(meta1, 'HEAD'), 'ref: refs/heads/feat/base\n');
  rmSync(slot.path, { recursive: true, force: true });

  await wt.cleanupBrokenHardlinkSlot({
    repo: root, slotId: slot.slot_id, slotPath: slot.path, convPath: conv.path,
    convBranch: conv.branch, jobBranch: null,
    _rawFs: wt.rawFs, _rawFsp: wt.rawFsp, _logger: { warn() {} },
  });
  const checkFeat = await wt.gitRun(root, ['rev-parse', '--verify', '--quiet', 'refs/heads/feat/base']);
  assert.equal(checkFeat.code, 0, 'feat/base MUST NEVER be deleted by cleanupBrokenHardlinkSlot');
  const checkConv = await wt.gitRun(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${conv.branch}`]);
  assert.equal(checkConv.code, 0, 'convBranch MUST NEVER be deleted');
});

test('review199 #4 (metadata read/git errors fail-closed): non-ENOENT metadata read error retains slot and never returns cleaned', async () => {
  const wt = await import('./worktree.mjs');
  const root = repo('r199-4-meta-errors');
  const conv = await openWorktree({ repo: root, owner: 'session-r19904-0', maxUntracked: 10 });
  const slot = await acquireJobWorktree({ repo: root, convBranch: conv.branch, jobBranch: 'job/r19904/j1', existingSlots: [] });
  writeFileSync(path.join(slot.path, 'src', 'unmerged.txt'), 'keep-me\n');
  commitAll(slot.path, 'unmerged commit');
  const meta1 = path.join(root, '.git', 'worktrees', '1');
  rmSync(slot.path, { recursive: true, force: true });

  // Part A: transient EBUSY reading HEAD must fail-closed and NOT delete meta1!
  const ebusyHeadFs = {
    ...wt.rawFs,
    readFileSync(p, ...rest) {
      if (String(p).replace(/\\/g, '/').endsWith('/worktrees/1/HEAD')) {
        const err = new Error('EBUSY: mock HEAD lock');
        err.code = 'EBUSY';
        throw err;
      }
      return wt.rawFs.readFileSync(p, ...rest);
    },
  };
  const resA = await wt.cleanupBrokenHardlinkSlot({
    repo: root, slotId: slot.slot_id, slotPath: slot.path, convPath: conv.path,
    convBranch: conv.branch, jobBranch: null,
    _rawFs: ebusyHeadFs, _rawFsp: wt.rawFsp, _logger: { warn() {} },
  });
  assert.equal(resA.status, 'retained', `EBUSY on HEAD read must fail-closed to retained, got: ${JSON.stringify(resA)}`);
  assert.equal(existsSync(meta1), true, '.git/worktrees/1 MUST NOT be deleted when HEAD read fails');

  // Part B: EACCES reading gitdir during removeSingleWorktreeMetadata must NOT return cleaned!
  const rootB = repo('r199-4b-meta-rm-err');
  const convB = await openWorktree({ repo: rootB, owner: 'session-r19904b-0', maxUntracked: 10 });
  const slotB = await acquireJobWorktree({ repo: rootB, convBranch: convB.branch, jobBranch: 'job/r19904b/j1', existingSlots: [] });
  const meta1B = path.join(rootB, '.git', 'worktrees', '1');
  rmSync(slotB.path, { recursive: true, force: true });
  let gitdirReads = 0;
  const eaccesSecondReadFs = {
    ...wt.rawFs,
    readFileSync(p, ...rest) {
      if (String(p).replace(/\\/g, '/').endsWith('/worktrees/1/gitdir')) {
        gitdirReads++;
        if (gitdirReads >= 2) {
          const err = new Error('EACCES: mock gitdir read failure on remove');
          err.code = 'EACCES';
          throw err;
        }
      }
      return wt.rawFs.readFileSync(p, ...rest);
    },
  };
  const resB = await wt.cleanupBrokenHardlinkSlot({
    repo: rootB, slotId: slotB.slot_id, slotPath: slotB.path, convPath: convB.path,
    convBranch: convB.branch, jobBranch: slotB.branch,
    _rawFs: eaccesSecondReadFs, _rawFsp: wt.rawFsp, _logger: { warn() {} },
  });
  assert.equal(resB.status, 'retained', `EACCES in removeSingleWorktreeMetadata must return retained (never cleaned), got: ${JSON.stringify(resB)}`);
  assert.equal(existsSync(meta1B), true, '.git/worktrees/1 still exists so status must NOT be cleaned');
});

test('review199 #6 (git ls-files failure aborts remove): recycleJobWorktree(remove=true) returns retained without unlinking junctions or running git worktree remove when ls-files fails', async () => {
  const wt = await import('./worktree.mjs');
  const root = repo('r199-6-lsfiles-fail');
  writeFileSync(path.join(root, '.gitignore'), 'vm\n*.asar\n');
  mkdirSync(path.join(root, 'vm'), { recursive: true });
  writeFileSync(path.join(root, 'vm', 'img.bin'), 'vm-data\n');
  mkdirSync(path.join(root, '409-work', 'gates-before'), { recursive: true });
  writeFileSync(path.join(root, '409-work', 'gates-before', 'config.yaml'), 'tracked: 1\n');
  writeFileSync(path.join(root, '409-work', 'gates-before', 'app.asar'), 'asar-bytes\n');
  commitAll(root, 'ignore vm and asar');

  const conv = await openWorktree({ repo: root, owner: 'session-r19906-0', maxUntracked: 10 });
  const slot = await acquireJobWorktree({ repo: root, convBranch: conv.branch, jobBranch: 'job/r19906/j1', existingSlots: [] });
  legacyLinks(root, slot, 'vm', '409-work/gates-before/app.asar');
  assert.equal((await recycleJobWorktree({ repo: root, slotPath: slot.path, convPath: conv.path, convBranch: conv.branch, jobBranch: slot.branch, links: slot.links })).status, 'idle');

  const mockGitRun = (dir, args, opts) => {
    if (args[0] === 'ls-files' && args.includes('--ignored') && !args.includes('--directory')) {
      return Promise.resolve({ code: 128, stdout: '', stderr: 'fatal: mock ls-files timeout' });
    }
    return wt.gitRun(dir, args, opts);
  };
  const rem = await recycleJobWorktree({
    repo: root, slotPath: slot.path, convPath: conv.path, convBranch: conv.branch, jobBranch: null,
    links: slot.links, remove: true, _gitRun: mockGitRun,
  });
  assert.equal(rem.status, 'retained', `ls-files failure must abort remove to retained, got: ${JSON.stringify(rem)}`);
  assert.equal(rem.reason, 'remove_failed');
  assert.equal(existsSync(path.join(slot.path, '.git')), true, '.git MUST remain intact when ls-files fails');
  assert.equal(lstatSync(path.join(slot.path, 'vm')).isSymbolicLink(), true, 'junctions MUST remain intact when ls-files fails');
});

test('slot-reclaim #1 (original-fs injection): fake original-fs loaded under Electron versions handles all slot fs calls without setting process.noAsar', async () => {
  const nodeFs = await import('node:fs');
  const nodeFsp = await import('node:fs/promises');
  const wt = await import('./worktree.mjs');
  const root = repo('slot-reclaim-fake-original-fs');
  writeFileSync(path.join(root, '.gitignore'), 'vm\n*.asar\n');
  mkdirSync(path.join(root, '409-work', 'gates-before'), { recursive: true });
  writeFileSync(path.join(root, '409-work', 'gates-before', 'config.yaml'), 'tracked: 1\n');
  writeFileSync(path.join(root, '409-work', 'gates-before', 'app.asar'), 'raw-asar-bytes\n');
  commitAll(root, 'setup asar');

  const conv = await openWorktree({ repo: root, owner: 'session-sr000001-0', maxUntracked: 10 });
  const slot = await acquireJobWorktree({ repo: root, convBranch: conv.branch, jobBranch: 'job/sr000001/j1', existingSlots: [] });
  legacyLinks(root, slot, '409-work/gates-before/app.asar');
  assert.equal((await recycleJobWorktree({ repo: root, slotPath: slot.path, convPath: conv.path, convBranch: conv.branch, jobBranch: slot.branch, links: slot.links })).status, 'idle');

  // Remove junctions and .git; keep hardlinked app.asar + non-hardlinked byte-identical config.yaml.
  for (const rel of slot.links ?? []) {
    const at = path.join(slot.path, ...rel.split('/'));
    try { if (lstatSync(at).isSymbolicLink()) rmSync(at, { recursive: true, force: true }); } catch {}
  }
  rmSync(path.join(slot.path, '.git'), { force: true });
  rmSync(path.join(slot.path, '.gitignore'), { force: true });
  rmSync(path.join(slot.path, 'src'), { recursive: true, force: true });
  const cfgPath = path.join(slot.path, '409-work', 'gates-before', 'config.yaml');
  rmSync(cfgPath, { force: true });
  writeFileSync(cfgPath, 'tracked: 1\n');

  const calls = new Map();
  const record = (name, target) => {
    if (!calls.has(name)) calls.set(name, []);
    calls.get(name).push(String(target ?? ''));
  };
  const realpathSpy = (...args) => { record('realpathSync', args[0]); return nodeFs.realpathSync(...args); };
  realpathSpy.native = (...args) => { record('realpathSync.native', args[0]); return (nodeFs.realpathSync.native ?? nodeFs.realpathSync)(...args); };
  const fakePromises = {
    ...nodeFsp,
    async open(p, ...rest) { record('promises.open', p); return nodeFsp.open(p, ...rest); },
    async unlink(p, ...rest) { record('promises.unlink', p); return nodeFsp.unlink(p, ...rest); },
    async rmdir(p, ...rest) { record('promises.rmdir', p); return nodeFsp.rmdir(p, ...rest); },
    async rm(p, ...rest) { record('promises.rm', p); return nodeFsp.rm(p, ...rest); },
  };
  const fakeOriginalFs = {
    ...nodeFs,
    existsSync(p) { record('existsSync', p); return nodeFs.existsSync(p); },
    lstatSync(p, ...rest) { record('lstatSync', p); return nodeFs.lstatSync(p, ...rest); },
    readdirSync(p, ...rest) { record('readdirSync', p); return nodeFs.readdirSync(p, ...rest); },
    readFileSync(p, ...rest) { record('readFileSync', p); return nodeFs.readFileSync(p, ...rest); },
    openSync(p, ...rest) { record('openSync', p); return nodeFs.openSync(p, ...rest); },
    readSync(fd, ...rest) { record('readSync', fd); return nodeFs.readSync(fd, ...rest); },
    closeSync(fd) { record('closeSync', fd); return nodeFs.closeSync(fd); },
    realpathSync: realpathSpy,
    promises: fakePromises,
  };

  let requiredId = null;
  const prevNoAsar = process.noAsar;
  wt.configureRawFs({
    versions: { electron: '44.7.0' },
    requireFn(id) {
      requiredId = id;
      if (id === 'original-fs') return fakeOriginalFs;
      throw new Error(`unexpected require: ${id}`);
    },
  });
  try {
    assert.equal(requiredId, 'original-fs', 'Electron runtime must request original-fs');
    assert.equal(wt.rawFsStatus().degraded, false);
    assert.equal(process.noAsar, prevNoAsar, 'must NOT mutate global process.noAsar');
    assert.equal(wt.isDotGitConfirmedMissing(slot.path), true);

    const cleaned = await wt.cleanupBrokenHardlinkSlot({
      repo: root, slotId: slot.slot_id, slotPath: slot.path, convPath: conv.path, convBranch: conv.branch,
      _logger: { warn() {}, info() {} },
    });
    assert.equal(cleaned.status, 'cleaned', `expected cleaned via injected original-fs, got: ${JSON.stringify(cleaned)}`);
    assert.equal(process.noAsar, prevNoAsar, 'must still NOT mutate global process.noAsar');

    assert.ok((calls.get('lstatSync') ?? []).some(p => p.endsWith('app.asar')), 'lstatSync on app.asar must route through original-fs');
    assert.ok((calls.get('readdirSync') ?? []).length > 0, 'readdirSync must route through original-fs');
    assert.ok((calls.get('promises.open') ?? []).some(p => p.endsWith('config.yaml')), 'async byte-compare open must route through original-fs.promises');
    assert.ok((calls.get('promises.unlink') ?? []).some(p => p.endsWith('app.asar')), 'unlink on app.asar must route through original-fs.promises');
    assert.ok((calls.get('promises.rmdir') ?? []).length > 0, 'rmdir must route through original-fs.promises');
    assert.ok((calls.get('promises.rm') ?? []).length > 0, 'metadata rm must route through original-fs.promises');
    assert.equal(existsSync(slot.path), false);
    assert.equal(readFileSync(path.join(root, '409-work', 'gates-before', 'app.asar'), 'utf8'), 'raw-asar-bytes\n');
  } finally {
    wt.configureRawFs(null);
  }
});

test('slot-reclaim #2 (content-verified reclaim): broken slot with hardlink, byte-identical copy, and reachable git blob is cleanly reclaimed', async () => {
  const wt = await import('./worktree.mjs');
  const root = repo('slot-reclaim-3-categories');
  writeFileSync(path.join(root, '.gitignore'), 'vm\n*.asar\n');
  mkdirSync(path.join(root, '409-work', 'gates-before'), { recursive: true });
  mkdirSync(path.join(root, 'legacy'), { recursive: true });
  writeFileSync(path.join(root, '409-work', 'gates-before', 'config.yaml'), 'same-bytes-config: v1\n');
  writeFileSync(path.join(root, '409-work', 'gates-before', 'app.asar'), 'hardlink-asar-bytes\n');
  writeFileSync(path.join(root, 'legacy', 'historical.txt'), 'historical-reachable-blob-content-v1\n');
  commitAll(root, 'initial commit with historical blob');

  // Later commit removes legacy/historical.txt from working tree so it ONLY lives as a reachable blob in git ODB.
  rmSync(path.join(root, 'legacy', 'historical.txt'), { force: true });
  commitAll(root, 'remove historical.txt from working tree');
  assert.equal(existsSync(path.join(root, 'legacy', 'historical.txt')), false);

  const conv = await openWorktree({ repo: root, owner: 'session-sr000002-0', maxUntracked: 10 });
  const slot = await acquireJobWorktree({ repo: root, convBranch: conv.branch, jobBranch: 'job/sr000002/j1', existingSlots: [] });
  legacyLinks(root, slot, '409-work/gates-before/app.asar');
  assert.equal((await recycleJobWorktree({ repo: root, slotPath: slot.path, convPath: conv.path, convBranch: conv.branch, jobBranch: slot.branch, links: slot.links })).status, 'idle');

  for (const rel of slot.links ?? []) {
    const at = path.join(slot.path, ...rel.split('/'));
    try { if (lstatSync(at).isSymbolicLink()) rmSync(at, { recursive: true, force: true }); } catch {}
  }
  rmSync(path.join(slot.path, '.git'), { force: true });
  rmSync(path.join(slot.path, '.gitignore'), { force: true });
  rmSync(path.join(slot.path, 'src'), { recursive: true, force: true });

  // (a) Hardlink: 409-work/gates-before/app.asar (already hardlinked to main repo)
  const slotAsar = path.join(slot.path, '409-work', 'gates-before', 'app.asar');
  assert.equal(lstatSync(slotAsar, { bigint: true }).ino, lstatSync(path.join(root, '409-work', 'gates-before', 'app.asar'), { bigint: true }).ino);

  // (b) Non-hardlink byte-identical copy: 409-work/gates-before/config.yaml
  const slotCfg = path.join(slot.path, '409-work', 'gates-before', 'config.yaml');
  rmSync(slotCfg, { force: true });
  writeFileSync(slotCfg, 'same-bytes-config: v1\n');
  assert.notEqual(lstatSync(slotCfg, { bigint: true }).ino, lstatSync(path.join(root, '409-work', 'gates-before', 'config.yaml'), { bigint: true }).ino);

  // (c) Reachable git blob (not present on main repo working tree): legacy/old-name.txt
  mkdirSync(path.join(slot.path, 'legacy'), { recursive: true });
  writeFileSync(path.join(slot.path, 'legacy', 'old-name.txt'), 'historical-reachable-blob-content-v1\n');

  const meta1 = path.join(root, '.git', 'worktrees', '1');
  assert.equal(existsSync(meta1), true);

  const res = await wt.cleanupBrokenHardlinkSlot({
    repo: root, slotId: slot.slot_id, slotPath: slot.path, convPath: conv.path, convBranch: conv.branch,
    _logger: { warn() {}, info() {} },
  });
  assert.equal(res.status, 'cleaned', `expected cleaned across all 3 content categories, got: ${JSON.stringify(res)}`);
  assert.equal(res.content_verified, true);
  assert.deepEqual(res.verified_counts, { hardlink: 1, same_bytes: 1, reachable_blob: 1 });
  assert.equal(existsSync(slot.path), false, 'broken slot dir must be removed');
  assert.equal(existsSync(meta1), false, 'worktree metadata must be removed');
  assert.equal(readFileSync(path.join(root, '409-work', 'gates-before', 'app.asar'), 'utf8'), 'hardlink-asar-bytes\n');
  assert.equal(readFileSync(path.join(root, '409-work', 'gates-before', 'config.yaml'), 'utf8'), 'same-bytes-config: v1\n');
});

test('slot-reclaim #3 (unique file & unreachable dangling blob): retains broken slot, deletes nothing, and records first_unique_file', async () => {
  const wt = await import('./worktree.mjs');
  const root = repo('slot-reclaim-unique-file');
  writeFileSync(path.join(root, '.gitignore'), 'vm\n*.asar\n');
  mkdirSync(path.join(root, '409-work', 'gates-before'), { recursive: true });
  writeFileSync(path.join(root, '409-work', 'gates-before', 'config.yaml'), 'same-bytes-config: v1\n');
  writeFileSync(path.join(root, '409-work', 'gates-before', 'app.asar'), 'hardlink-asar-bytes\n');
  commitAll(root, 'setup unique test');

  const conv = await openWorktree({ repo: root, owner: 'session-sr000003-0', maxUntracked: 10 });
  const slot = await acquireJobWorktree({ repo: root, convBranch: conv.branch, jobBranch: 'job/sr000003/j1', existingSlots: [] });
  legacyLinks(root, slot, '409-work/gates-before/app.asar');
  assert.equal((await recycleJobWorktree({ repo: root, slotPath: slot.path, convPath: conv.path, convBranch: conv.branch, jobBranch: slot.branch, links: slot.links })).status, 'idle');

  for (const rel of slot.links ?? []) {
    const at = path.join(slot.path, ...rel.split('/'));
    try { if (lstatSync(at).isSymbolicLink()) rmSync(at, { recursive: true, force: true }); } catch {}
  }
  rmSync(path.join(slot.path, '.git'), { force: true });
  rmSync(path.join(slot.path, '.gitignore'), { force: true });
  rmSync(path.join(slot.path, 'src'), { recursive: true, force: true });
  const slotCfg = path.join(slot.path, '409-work', 'gates-before', 'config.yaml');
  rmSync(slotCfg, { force: true });
  writeFileSync(slotCfg, 'same-bytes-config: v1\n');

  // Sub-case A: mix a unique file not in main repo or any reachable commit.
  mkdirSync(path.join(slot.path, 'notes'), { recursive: true });
  const uniqueFile = path.join(slot.path, 'notes', 'unique-draft.txt');
  writeFileSync(uniqueFile, 'brand-new-unique-unsaved-content\n');

  const resUnique = await wt.cleanupBrokenHardlinkSlot({
    repo: root, slotId: slot.slot_id, slotPath: slot.path, convPath: conv.path, convBranch: conv.branch,
    _logger: { warn() {}, info() {} },
  });
  assert.equal(resUnique.status, 'retained');
  assert.equal(resUnique.reason, 'broken_slot_non_hardlink');
  assert.equal(resUnique.content_verified, false);
  assert.equal(resUnique.first_unique_file, 'notes/unique-draft.txt');
  assert.deepEqual(resUnique.files, ['notes/unique-draft.txt']);
  assert.equal(existsSync(uniqueFile), true, 'unique file must remain untouched');
  assert.equal(existsSync(path.join(slot.path, '409-work', 'gates-before', 'app.asar')), true, 'hardlink must remain untouched when unique file exists');

  // Sub-case B: replace unique file with an UNREACHABLE dangling blob written via git hash-object -w (must still retain!).
  rmSync(uniqueFile, { force: true });
  const danglingFile = path.join(slot.path, 'notes', 'dangling-only.txt');
  writeFileSync(danglingFile, 'unreachable-dangling-blob-content\n');
  git(root, 'hash-object', '-w', danglingFile);

  const resDangling = await wt.cleanupBrokenHardlinkSlot({
    repo: root, slotId: slot.slot_id, slotPath: slot.path, convPath: conv.path, convBranch: conv.branch,
    _logger: { warn() {}, info() {} },
  });
  assert.equal(resDangling.status, 'retained', 'unreachable dangling blob must NOT satisfy reachable-commit condition (c)');
  assert.equal(resDangling.reason, 'broken_slot_non_hardlink');
  assert.equal(resDangling.first_unique_file, 'notes/dangling-only.txt');
  assert.equal(existsSync(danglingFile), true);
});

test('slot-reclaim #6 (non-blocking async scan yields to event loop): scanning hundreds of files schedules concurrent setImmediate ticks', async () => {
  const wt = await import('./worktree.mjs');
  const root = repo('slot-reclaim-event-loop-yield');
  const fileCount = 350;
  mkdirSync(path.join(root, 'bulk'), { recursive: true });
  for (let i = 0; i < fileCount; i++) {
    writeFileSync(path.join(root, 'bulk', `f-${String(i).padStart(4, '0')}.txt`), `payload-${i}-${'x'.repeat(512)}\n`);
  }
  commitAll(root, 'bulk files');

  const conv = await openWorktree({ repo: root, owner: 'session-sr000006-0', maxUntracked: 10 });
  const slot = await acquireJobWorktree({ repo: root, convBranch: conv.branch, jobBranch: 'job/sr000006/j1', existingSlots: [] });
  assert.equal((await recycleJobWorktree({ repo: root, slotPath: slot.path, convPath: conv.path, convBranch: conv.branch, jobBranch: slot.branch, links: slot.links })).status, 'idle');

  for (const rel of slot.links ?? []) {
    const at = path.join(slot.path, ...rel.split('/'));
    try { if (lstatSync(at).isSymbolicLink()) rmSync(at, { recursive: true, force: true }); } catch {}
  }
  rmSync(path.join(slot.path, '.git'), { force: true });
  rmSync(path.join(slot.path, '.gitignore'), { force: true });
  rmSync(path.join(slot.path, 'src'), { recursive: true, force: true });

  // Run a parallel setImmediate counter during verifyBrokenSlotContent to prove the event loop is not blocked.
  let ticks = 0;
  let active = true;
  const pump = () => {
    if (!active) return;
    ticks++;
    setImmediate(pump);
  };
  setImmediate(pump);

  const verified = await wt.verifyBrokenSlotContent({
    repo: root,
    slotPath: slot.path,
    convBranch: conv.branch,
  });
  active = false;

  assert.equal(verified.ok, true, `expected bulk slot to verify cleanly, got: ${verified.reason || verified.message}`);
  assert.equal(verified.verifiedCounts.same_bytes, fileCount);
  assert.ok(ticks >= 3, `expected setImmediate counter to advance multiple times during 350-file scan, got ticks=${ticks}`);
});

test('review-fix #1 (same_bytes TOCTOU): deleting or mutating main-repo same_bytes file before unlink aborts slot and keeps slot file intact', async () => {
  const wt = await import('./worktree.mjs');
  const nodeFsp = await import('node:fs/promises');

  // Sub-case A: main-repo same_bytes file is deleted (ENOENT) between phase-1 scan and phase-2 unlink.
  {
    const root = repo('rfix-1a-same-bytes-enoent');
    mkdirSync(path.join(root, 'a'), { recursive: true });
    mkdirSync(path.join(root, 'b'), { recursive: true });
    writeFileSync(path.join(root, 'a', 'first.txt'), 'first-file-v1\n');
    writeFileSync(path.join(root, 'b', 'target.txt'), 'unique-unless-in-main-v1\n');
    // Keep target.txt untracked (ignored) so it only matches via same_bytes, NOT reachable_blob.
    // Ignore shared directories by name (no trailing slash) so POSIX symlinks match Windows junctions.
    writeFileSync(path.join(root, '.gitignore'), 'vm\nsrc/dump\n*.bin\na\nb\n');
    commitAll(root, 'ignore a and b');

    const conv = await openWorktree({ repo: root, owner: 'session-rfix01a-0', maxUntracked: 10 });
    const slot = await acquireJobWorktree({ repo: root, convBranch: conv.branch, jobBranch: 'job/rfix01a/j1', existingSlots: [] });
    assert.equal((await recycleJobWorktree({ repo: root, slotPath: slot.path, convPath: conv.path, convBranch: conv.branch, jobBranch: slot.branch, links: slot.links })).status, 'idle');

    for (const rel of slot.links ?? []) {
      const at = path.join(slot.path, ...rel.split('/'));
      try { if (lstatSync(at).isSymbolicLink()) rmSync(at, { recursive: true, force: true }); } catch {}
    }
    rmSync(path.join(slot.path, '.git'), { force: true });
    rmSync(path.join(slot.path, '.gitignore'), { force: true });
    rmSync(path.join(slot.path, 'src'), { recursive: true, force: true });
    mkdirSync(path.join(slot.path, 'a'), { recursive: true });
    mkdirSync(path.join(slot.path, 'b'), { recursive: true });
    const slotFirst = path.join(slot.path, 'a', 'first.txt');
    const slotTarget = path.join(slot.path, 'b', 'target.txt');
    writeFileSync(slotFirst, 'first-file-v1\n');
    writeFileSync(slotTarget, 'unique-unless-in-main-v1\n');

    const mainTarget = path.join(root, 'b', 'target.txt');
    const racingFsp = {
      ...nodeFsp,
      async unlink(p, ...rest) {
        const res = await nodeFsp.unlink(p, ...rest);
        if (path.resolve(p) === path.resolve(slotFirst) && existsSync(mainTarget)) {
          rmSync(mainTarget, { force: true });
        }
        return res;
      },
    };
    const res = await wt.cleanupBrokenHardlinkSlot({
      repo: root, slotId: slot.slot_id, slotPath: slot.path, convPath: conv.path, convBranch: conv.branch,
      _rawFs: wt.rawFs, _rawFsp: racingFsp, _logger: { warn() {}, info() {} },
    });
    assert.equal(res.status, 'retained', `deleting main-repo same_bytes file before unlink must abort slot, got: ${JSON.stringify(res)}`);
    assert.equal(res.reason, 'broken_slot_non_hardlink');
    assert.equal(res.content_verified, false);
    assert.equal(existsSync(slotTarget), true, 'slot copy must NOT be deleted after main-repo copy disappeared');
    assert.equal(readFileSync(slotTarget, 'utf8'), 'unique-unless-in-main-v1\n');
  }

  // Sub-case B: main-repo same_bytes file is modified between phase-1 scan and phase-2 unlink.
  {
    const root = repo('rfix-1b-same-bytes-mutated');
    mkdirSync(path.join(root, 'a'), { recursive: true });
    mkdirSync(path.join(root, 'b'), { recursive: true });
    writeFileSync(path.join(root, 'a', 'first.txt'), 'first-file-v1\n');
    writeFileSync(path.join(root, 'b', 'target.txt'), 'original-precious-data\n');
    writeFileSync(path.join(root, '.gitignore'), 'vm\nsrc/dump\n*.bin\na\nb\n');
    commitAll(root, 'ignore a and b');

    const conv = await openWorktree({ repo: root, owner: 'session-rfix01b-0', maxUntracked: 10 });
    const slot = await acquireJobWorktree({ repo: root, convBranch: conv.branch, jobBranch: 'job/rfix01b/j1', existingSlots: [] });
    assert.equal((await recycleJobWorktree({ repo: root, slotPath: slot.path, convPath: conv.path, convBranch: conv.branch, jobBranch: slot.branch, links: slot.links })).status, 'idle');

    for (const rel of slot.links ?? []) {
      const at = path.join(slot.path, ...rel.split('/'));
      try { if (lstatSync(at).isSymbolicLink()) rmSync(at, { recursive: true, force: true }); } catch {}
    }
    rmSync(path.join(slot.path, '.git'), { force: true });
    rmSync(path.join(slot.path, '.gitignore'), { force: true });
    rmSync(path.join(slot.path, 'src'), { recursive: true, force: true });
    mkdirSync(path.join(slot.path, 'a'), { recursive: true });
    mkdirSync(path.join(slot.path, 'b'), { recursive: true });
    const slotFirst = path.join(slot.path, 'a', 'first.txt');
    const slotTarget = path.join(slot.path, 'b', 'target.txt');
    writeFileSync(slotFirst, 'first-file-v1\n');
    writeFileSync(slotTarget, 'original-precious-data\n');

    const mainTarget = path.join(root, 'b', 'target.txt');
    const racingFsp = {
      ...nodeFsp,
      async unlink(p, ...rest) {
        const res = await nodeFsp.unlink(p, ...rest);
        if (path.resolve(p) === path.resolve(slotFirst)) {
          writeFileSync(mainTarget, 'overwritten-in-main-repo-longer-payload\n');
        }
        return res;
      },
    };
    const res = await wt.cleanupBrokenHardlinkSlot({
      repo: root, slotId: slot.slot_id, slotPath: slot.path, convPath: conv.path, convBranch: conv.branch,
      _rawFs: wt.rawFs, _rawFsp: racingFsp, _logger: { warn() {}, info() {} },
    });
    assert.equal(res.status, 'retained', `mutating main-repo same_bytes file before unlink must abort slot, got: ${JSON.stringify(res)}`);
    assert.equal(res.reason, 'broken_slot_non_hardlink');
    assert.equal(res.content_verified, false);
    assert.equal(existsSync(slotTarget), true, 'slot copy must NOT be deleted after main-repo copy was mutated');
    assert.equal(readFileSync(slotTarget, 'utf8'), 'original-precious-data\n');
  }
});

test('review-fix #2 (reachable blobs stable refs only): blobs only in refs/stash, job/*, or refs/conductor/* must not authorize deletion; refs/tags/* still works', async () => {
  const wt = await import('./worktree.mjs');
  const root = repo('rfix-2-stable-refs-only');

  // Create a commit reachable only via a stable tag refs/tags/v1.0-stable.
  git(root, 'checkout', '-q', '-b', 'tmp-tag-branch');
  writeFileSync(path.join(root, 'src', 'tagged-only.txt'), 'blob-in-stable-tag-v1\n');
  commitAll(root, 'tagged blob');
  git(root, 'tag', '-a', 'v1.0-stable', '-m', 'stable release tag');
  git(root, 'checkout', '-q', 'main');
  git(root, 'branch', '-D', 'tmp-tag-branch');

  // Create a commit reachable only via another job/* branch.
  git(root, 'checkout', '-q', '-b', 'job/other/j99');
  writeFileSync(path.join(root, 'src', 'job-only.txt'), 'blob-only-in-ephemeral-job-branch\n');
  commitAll(root, 'ephemeral job commit');
  git(root, 'checkout', '-q', 'main');

  // Create a commit reachable only via refs/conductor/tmp-save.
  git(root, 'checkout', '-q', '-b', 'tmp-cond');
  writeFileSync(path.join(root, 'src', 'cond-only.txt'), 'blob-only-in-refs-conductor\n');
  commitAll(root, 'conductor ref commit');
  const condSha = git(root, 'rev-parse', 'HEAD').trim();
  git(root, 'update-ref', 'refs/conductor/tmp-save', condSha);
  git(root, 'checkout', '-q', 'main');
  git(root, 'branch', '-D', 'tmp-cond');

  // Create a stash entry reachable only via refs/stash.
  writeFileSync(path.join(root, 'src', 'stash-only.txt'), 'blob-only-in-refs-stash\n');
  git(root, 'stash', 'push', '-u', '-q', '-m', 'ephemeral stash');

  const conv = await openWorktree({ repo: root, owner: 'session-rfix02-0', maxUntracked: 10 });
  const slot = await acquireJobWorktree({ repo: root, convBranch: conv.branch, jobBranch: 'job/rfix02/j1', existingSlots: [] });
  assert.equal((await recycleJobWorktree({ repo: root, slotPath: slot.path, convPath: conv.path, convBranch: conv.branch, jobBranch: slot.branch, links: slot.links })).status, 'idle');

  for (const rel of slot.links ?? []) {
    const at = path.join(slot.path, ...rel.split('/'));
    try { if (lstatSync(at).isSymbolicLink()) rmSync(at, { recursive: true, force: true }); } catch {}
  }
  rmSync(path.join(slot.path, '.git'), { force: true });
  rmSync(path.join(slot.path, '.gitignore'), { force: true });
  rmSync(path.join(slot.path, 'src'), { recursive: true, force: true });

  const testCases = [
    ['stash-copy.txt', 'blob-only-in-refs-stash\n', 'refs/stash'],
    ['job-copy.txt', 'blob-only-in-ephemeral-job-branch\n', 'job/*'],
    ['cond-copy.txt', 'blob-only-in-refs-conductor\n', 'refs/conductor/*'],
  ];
  for (const [fname, content, label] of testCases) {
    const fpath = path.join(slot.path, fname);
    writeFileSync(fpath, content);
    const res = await wt.cleanupBrokenHardlinkSlot({
      repo: root, slotId: slot.slot_id, slotPath: slot.path, convPath: conv.path, convBranch: conv.branch, baseBranch: 'main',
      _logger: { warn() {}, info() {} },
    });
    assert.equal(res.status, 'retained', `blob reachable only via ${label} MUST NOT allow deletion, got: ${JSON.stringify(res)}`);
    assert.equal(res.reason, 'broken_slot_non_hardlink');
    assert.equal(existsSync(fpath), true, `${fname} must remain untouched`);
    rmSync(fpath, { force: true });
  }

  // Stable tag refs/tags/v1.0-stable MUST still authorize deletion.
  const tagCopy = path.join(slot.path, 'tagged-copy.txt');
  writeFileSync(tagCopy, 'blob-in-stable-tag-v1\n');
  const resTag = await wt.cleanupBrokenHardlinkSlot({
    repo: root, slotId: slot.slot_id, slotPath: slot.path, convPath: conv.path, convBranch: conv.branch, baseBranch: 'main',
    _logger: { warn() {}, info() {} },
  });
  assert.equal(resTag.status, 'cleaned', `blob reachable via refs/tags/* should be cleanly reclaimed, got: ${JSON.stringify(resTag)}`);
  assert.equal(resTag.verified_counts.reachable_blob, 1);
  assert.equal(existsSync(slot.path), false);
});

test('review-fix #4 (rmdir ENOTEMPTY/EEXIST): new unverified file appearing before rmdir sets content_verified=false, broken_slot_non_hardlink, and includes new path', async () => {
  const wt = await import('./worktree.mjs');
  const nodeFsp = await import('node:fs/promises');
  const root = repo('rfix-4-rmdir-enotempty');
  mkdirSync(path.join(root, 'sub'), { recursive: true });
  writeFileSync(path.join(root, 'sub', 'ok.txt'), 'verified-file\n');
  commitAll(root, 'add sub/ok.txt');

  const conv = await openWorktree({ repo: root, owner: 'session-rfix04-0', maxUntracked: 10 });
  const slot = await acquireJobWorktree({ repo: root, convBranch: conv.branch, jobBranch: 'job/rfix04/j1', existingSlots: [] });
  assert.equal((await recycleJobWorktree({ repo: root, slotPath: slot.path, convPath: conv.path, convBranch: conv.branch, jobBranch: slot.branch, links: slot.links })).status, 'idle');

  for (const rel of slot.links ?? []) {
    const at = path.join(slot.path, ...rel.split('/'));
    try { if (lstatSync(at).isSymbolicLink()) rmSync(at, { recursive: true, force: true }); } catch {}
  }
  rmSync(path.join(slot.path, '.git'), { force: true });
  rmSync(path.join(slot.path, '.gitignore'), { force: true });
  rmSync(path.join(slot.path, 'src'), { recursive: true, force: true });

  const slotOk = path.join(slot.path, 'sub', 'ok.txt');
  const raceFile = path.join(slot.path, 'sub', 'new-during-phase2.txt');
  const racingFsp = {
    ...nodeFsp,
    async unlink(p, ...rest) {
      const r = await nodeFsp.unlink(p, ...rest);
      if (path.resolve(p) === path.resolve(slotOk)) {
        writeFileSync(raceFile, 'unverified-new-file\n');
      }
      return r;
    },
  };

  const res = await wt.cleanupBrokenHardlinkSlot({
    repo: root, slotId: slot.slot_id, slotPath: slot.path, convPath: conv.path, convBranch: conv.branch,
    _rawFs: wt.rawFs, _rawFsp: racingFsp, _logger: { warn() {}, info() {} },
  });
  assert.equal(res.status, 'retained', `ENOTEMPTY on rmdir must keep slot retained, got: ${JSON.stringify(res)}`);
  assert.equal(res.content_verified, false, 'ENOTEMPTY on rmdir MUST set content_verified=false');
  assert.equal(res.reason, 'broken_slot_non_hardlink');
  assert.equal(res.first_unique_file, 'sub/new-during-phase2.txt');
  assert.ok(res.files.includes('sub/new-during-phase2.txt'), `expected new path in files, got: ${JSON.stringify(res.files)}`);
  assert.equal(existsSync(raceFile), true);

  // Sub-case B: rmdir returning EEXIST must also set content_verified=false and broken_slot_non_hardlink.
  rmSync(raceFile, { force: true });
  writeFileSync(slotOk, 'verified-file\n');
  const eexistFsp = {
    ...nodeFsp,
    async rmdir(p, ...rest) {
      if (path.resolve(p) === path.resolve(path.join(slot.path, 'sub'))) {
        const err = new Error(`EEXIST: directory not empty, rmdir '${p}'`);
        err.code = 'EEXIST';
        throw err;
      }
      return nodeFsp.rmdir(p, ...rest);
    },
  };
  const resEexist = await wt.cleanupBrokenHardlinkSlot({
    repo: root, slotId: slot.slot_id, slotPath: slot.path, convPath: conv.path, convBranch: conv.branch,
    _rawFs: wt.rawFs, _rawFsp: eexistFsp, _logger: { warn() {}, info() {} },
  });
  assert.equal(resEexist.status, 'retained');
  assert.equal(resEexist.content_verified, false, 'EEXIST on rmdir MUST set content_verified=false');
  assert.equal(resEexist.reason, 'broken_slot_non_hardlink');
});

test('review-fix #5 (deleted convBranch baseline): never falls back to detached HEAD on job branch; rejects missing baseline or self-baseline', async () => {
  const wt = await import('./worktree.mjs');
  const root = repo('rfix-5-deleted-conv-detached-head');
  const conv = await openWorktree({ repo: root, owner: 'session-rfix05-0', maxUntracked: 10 });
  const slot = await acquireJobWorktree({ repo: root, convBranch: conv.branch, jobBranch: 'job/rfix05/j1', existingSlots: [] });

  // Commit unmerged work on job/rfix05/j1, then remove slot .git (keeping only verified content or ENOENT).
  writeFileSync(path.join(slot.path, 'src', 'unmerged-work.txt'), 'must-not-lose-commit\n');
  commitAll(slot.path, 'unmerged commit on job branch');
  const jobSha = git(root, 'rev-parse', `refs/heads/${slot.branch}`).trim();

  // Delete the conversation worktree and convBranch.
  await closeWorktree({ repo: root, path: conv.path, branch: conv.branch, base_branch: 'main', links: conv.links });
  // Simulate user detaching main repo HEAD onto job/rfix05/j1 to inspect it.
  git(root, 'checkout', '-q', '--detach', jobSha);
  rmSync(slot.path, { recursive: true, force: true });

  const meta1 = path.join(root, '.git', 'worktrees', '1');
  const resDetached = await wt.cleanupBrokenHardlinkSlot({
    repo: root, slotId: slot.slot_id, slotPath: slot.path, convPath: null,
    convBranch: conv.branch, jobBranch: slot.branch,
    _logger: { warn() {}, info() {} },
  });
  assert.equal(resDetached.status, 'retained', `detached HEAD on job branch MUST NOT be used as baseline, got: ${JSON.stringify(resDetached)}`);
  assert.equal(resDetached.reason, 'broken_slot_unmerged_branch');
  assert.equal(existsSync(meta1), true, 'worktree metadata must remain intact');
  assert.equal((await wt.gitRun(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${slot.branch}`])).code, 0, 'unmerged job branch MUST NOT be deleted');

  // Sub-case B: no main/master branch and no baseBranch passed -> must refuse reclaim.
  git(root, 'branch', '-m', 'main', 'trunk');
  const resNoMain = await wt.cleanupBrokenHardlinkSlot({
    repo: root, slotId: slot.slot_id, slotPath: slot.path, convPath: null,
    convBranch: conv.branch, jobBranch: slot.branch,
    _logger: { warn() {}, info() {} },
  });
  assert.equal(resNoMain.status, 'retained', 'missing main/master with no baseBranch must refuse reclaim');
  assert.equal(resNoMain.reason, 'broken_slot_unmerged_branch');

  // Sub-case C: baseline branch equals candidate branch itself -> must refuse reclaim.
  writeFileSync(path.join(meta1, 'HEAD'), 'ref: refs/heads/trunk\n');
  const resSelf = await wt.cleanupBrokenHardlinkSlot({
    repo: root, slotId: slot.slot_id, slotPath: slot.path, convPath: null,
    convBranch: conv.branch, jobBranch: null, baseBranch: 'trunk',
    _logger: { warn() {}, info() {} },
  });
  assert.equal(resSelf.status, 'retained', 'baseline equal to candidate branch itself must refuse reclaim');
  assert.equal(resSelf.reason, 'broken_slot_unmerged_branch');
});

test('review-fix #6 (gitRun spawnError & strict rev-parse/rev-list parsing): spawn/timeout error, noisy rev-parse code 1, and empty rev-list count all fail-closed', async () => {
  const wt = await import('./worktree.mjs');

  const root = repo('rfix-6-gitrun-fail-closed');

  // Sub-case A: real gitRun timeout (non-numeric error) marks spawnError=true and code=-1 (not code 1).
  const timeoutFail = await wt.gitRun(root, ['hash-object', '--stdin'], { timeout: 50 });
  assert.equal(timeoutFail.spawnError, true, `timeout failure must set spawnError=true, got: ${JSON.stringify(timeoutFail)}`);
  assert.equal(timeoutFail.code, -1, `timeout failure must set code=-1 instead of 1, got: ${JSON.stringify(timeoutFail)}`);

  const conv = await openWorktree({ repo: root, owner: 'session-rfix06-0', maxUntracked: 10 });
  const slot = await acquireJobWorktree({ repo: root, convBranch: conv.branch, jobBranch: 'job/rfix06/j1', existingSlots: [] });
  writeFileSync(path.join(slot.path, 'src', 'unmerged.txt'), 'unmerged-commit-data\n');
  commitAll(slot.path, 'unmerged commit');
  const meta1 = path.join(root, '.git', 'worktrees', '1');
  rmSync(slot.path, { recursive: true, force: true });

  // Sub-case B1: rev-parse returns code 1 with non-empty stderr (transient error) -> must NOT treat branch as missing!
  const noisyRevParseGit = async (dir, args, opts) => {
    if (args[0] === 'rev-parse' && args.includes(`refs/heads/${slot.branch}`)) {
      return { code: 1, spawnError: false, stdout: '', stderr: 'Command timed out after 120000ms' };
    }
    return wt.gitRun(dir, args, opts);
  };
  const resNoisy = await wt.cleanupBrokenHardlinkSlot({
    repo: root, slotId: slot.slot_id, slotPath: slot.path, convPath: conv.path,
    convBranch: conv.branch, jobBranch: slot.branch,
    _gitRun: noisyRevParseGit, _logger: { warn() {}, info() {} },
  });
  assert.equal(resNoisy.status, 'retained', `code 1 with stderr must NOT be treated as missing branch, got: ${JSON.stringify(resNoisy)}`);
  assert.equal(resNoisy.reason, 'broken_slot_unmerged_branch');
  assert.equal(existsSync(meta1), true);

  // Sub-case B2: rev-parse returns spawnError=true -> must fail-closed!
  const spawnErrGit = async (dir, args, opts) => {
    if (args[0] === 'rev-parse' && args.includes(`refs/heads/${slot.branch}`)) {
      return { code: -1, spawnError: true, stdout: '', stderr: 'ETIMEDOUT' };
    }
    return wt.gitRun(dir, args, opts);
  };
  const resSpawn = await wt.cleanupBrokenHardlinkSlot({
    repo: root, slotId: slot.slot_id, slotPath: slot.path, convPath: conv.path,
    convBranch: conv.branch, jobBranch: slot.branch,
    _gitRun: spawnErrGit, _logger: { warn() {}, info() {} },
  });
  assert.equal(resSpawn.status, 'retained', `spawnError on rev-parse must fail-closed, got: ${JSON.stringify(resSpawn)}`);
  assert.equal(resSpawn.reason, 'broken_slot_unmerged_branch');
  assert.equal(existsSync(meta1), true);

  // Sub-case C: rev-list --count returns code 0 with empty stdout -> must NOT coerce "" to 0!
  const emptyCountGit = async (dir, args, opts) => {
    if (args[0] === 'rev-list' && args.includes('--count')) {
      return { code: 0, spawnError: false, stdout: '', stderr: '' };
    }
    return wt.gitRun(dir, args, opts);
  };
  const resEmpty = await wt.cleanupBrokenHardlinkSlot({
    repo: root, slotId: slot.slot_id, slotPath: slot.path, convPath: conv.path,
    convBranch: conv.branch, jobBranch: slot.branch,
    _gitRun: emptyCountGit, _logger: { warn() {}, info() {} },
  });
  assert.equal(resEmpty.status, 'retained', `empty rev-list --count output must fail-closed instead of coercing to 0, got: ${JSON.stringify(resEmpty)}`);
  assert.equal(resEmpty.reason, 'broken_slot_unmerged_branch');
  assert.equal(existsSync(meta1), true);
});

test('suggestion #7: verifyBrokenSlotContent caches per-dir ancestor/realpath, traverses asynchronously, yields on ~10ms budget, and keeps pre-delete TOCTOU intact', async () => {
  const wt = await import('./worktree.mjs');
  const nodeFs = await import('node:fs');
  const nodeFsp = await import('node:fs/promises');
  const root = repo('suggestion-7-perf-async');
  const subDir = path.join(root, 'assets', 'pack');
  mkdirSync(subDir, { recursive: true });
  const fileCount = 30;
  for (let i = 0; i < fileCount; i++) {
    writeFileSync(path.join(subDir, `f-${String(i).padStart(2, '0')}.txt`), `payload-${i}\n`);
  }
  git(root, 'add', 'assets');
  git(root, 'commit', '-q', '-m', 'add assets');

  const conv = await openWorktree({ repo: root, owner: 'session-77770007-0', maxUntracked: 10 });
  const slot = await acquireJobWorktree({
    repo: root, convBranch: conv.branch, jobBranch: 'job/77770007/j1', existingSlots: [],
  });
  const rec = await recycleJobWorktree({
    repo: root, slotPath: slot.path, convPath: conv.path, convBranch: conv.branch, jobBranch: slot.branch, links: slot.links,
  });
  assert.equal(rec.status, 'idle');
  for (const rel of slot.links ?? []) {
    const at = path.join(slot.path, ...rel.split('/'));
    try { if (lstatSync(at).isSymbolicLink()) rmSync(at, { recursive: true, force: true }); } catch {}
  }
  rmSync(path.join(slot.path, '.git'), { force: true });

  // Part A: Async traversal + per-directory cached ancestor lstat & realpath (O(#dirs), not O(#files))
  let syncReaddirCount = 0;
  let asyncReaddirCount = 0;
  let realpathCalls = 0;
  const dirLstatCounts = new Map();
  const slotPackDir = path.join(slot.path, 'assets', 'pack');
  const slotPackKey = path.resolve(slotPackDir).toLowerCase();

  const spyFs = {
    ...nodeFs,
    readdirSync(p, ...rest) {
      if (path.resolve(String(p)).toLowerCase().startsWith(path.resolve(slot.path).toLowerCase())) {
        syncReaddirCount++;
      }
      return nodeFs.readdirSync(p, ...rest);
    },
    lstatSync(p, ...rest) {
      const k = path.resolve(String(p)).toLowerCase();
      if (k === slotPackKey) dirLstatCounts.set('sync', (dirLstatCounts.get('sync') ?? 0) + 1);
      return nodeFs.lstatSync(p, ...rest);
    },
    realpathSync: Object.assign(
      (p, ...rest) => { realpathCalls++; return nodeFs.realpathSync(p, ...rest); },
      { native: (p, ...rest) => { realpathCalls++; return (nodeFs.realpathSync.native ?? nodeFs.realpathSync)(p, ...rest); } },
    ),
  };
  const spyFsp = {
    ...nodeFsp,
    async readdir(p, ...rest) {
      if (path.resolve(String(p)).toLowerCase().startsWith(path.resolve(slot.path).toLowerCase())) {
        asyncReaddirCount++;
      }
      return nodeFsp.readdir(p, ...rest);
    },
    async lstat(p, ...rest) {
      const k = path.resolve(String(p)).toLowerCase();
      if (k === slotPackKey) dirLstatCounts.set('async', (dirLstatCounts.get('async') ?? 0) + 1);
      return nodeFsp.lstat(p, ...rest);
    },
    async realpath(p, ...rest) {
      realpathCalls++;
      return nodeFsp.realpath(p, ...rest);
    },
  };

  const verified = await wt.verifyBrokenSlotContent({
    repo: root, slotPath: slot.path, convBranch: conv.branch,
    _rawFs: spyFs, _rawFsp: spyFsp,
  });
  assert.equal(verified.ok, true, `verifyBrokenSlotContent must succeed, got: ${verified.reason || ''} ${verified.message || ''}`);
  assert.equal(syncReaddirCount, 0, 'directory traversal must be async (no readdirSync inside slot)');
  assert.ok(asyncReaddirCount >= 3, `expected async readdir calls for slot dirs, got ${asyncReaddirCount}`);
  assert.ok(realpathCalls <= 20, `realpath must be cached per directory (not per file across ${fileCount} files); got ${realpathCalls} calls`);
  const packLstats = (dirLstatCounts.get('sync') ?? 0) + (dirLstatCounts.get('async') ?? 0);
  assert.ok(packLstats <= 4, `ancestor lstat on assets/pack must be cached per directory (got ${packLstats} calls for ${fileCount} files)`);

  // Part B: Time-budget yielding (~10ms) even with < 100 files (e.g. 12 slow files burning ~4ms each)
  const slowFsp = {
    ...nodeFsp,
    async lstat(p, ...rest) {
      const start = performance.now();
      while (performance.now() - start < 4) { /* simulate slow disk/AV stat */ }
      return nodeFsp.lstat(p, ...rest);
    },
  };
  let ticks = 0;
  let running = true;
  const pump = () => {
    if (!running) return;
    ticks++;
    setImmediate(pump);
  };
  setImmediate(pump);
  try {
    const timed = await wt.verifyBrokenSlotContent({
      repo: root, slotPath: slot.path, convBranch: conv.branch,
      _rawFs: nodeFs, _rawFsp: slowFsp,
    });
    assert.equal(timed.ok, true);
  } finally {
    running = false;
  }
  assert.ok(ticks >= 3, `verifyBrokenSlotContent must yield on ~10ms time budget even below 100 files (got ticks=${ticks})`);

  // Part C: Pre-delete TOCTOU recheck semantics remain unchanged (mutated file before unlink aborts)
  const targetFile = path.join(slotPackDir, 'f-00.txt');
  const toctouFsp = {
    ...nodeFsp,
    async unlink(p, ...rest) {
      if (path.resolve(String(p)) === path.resolve(targetFile)) {
        writeFileSync(targetFile, 'tampered-right-before-unlink\n');
        const err = new Error('EBUSY retry triggers TOCTOU recheck');
        err.code = 'EBUSY';
        throw err;
      }
      return nodeFsp.unlink(p, ...rest);
    },
  };
  const aborted = await wt.cleanupBrokenHardlinkSlot({
    repo: root, slotId: slot.slot_id, slotPath: slot.path, convPath: conv.path, convBranch: conv.branch,
    _rawFs: nodeFs, _rawFsp: toctouFsp, _logger: { warn() {}, info() {} },
  });
  assert.equal(aborted.status, 'retained', 'TOCTOU mutation during unlink retry must abort cleanup');
  assert.equal(aborted.reason, 'broken_slot_non_hardlink');
  assert.equal(readFileSync(targetFile, 'utf8'), 'tampered-right-before-unlink\n');
});

test('own cwd inside ignored .agents/worktrees/x with own-file scope must not trigger shared ignored lock-all', async () => {
  const root = repo('own-cwd-agents-safe');
  writeFileSync(path.join(root, '.gitignore'), 'vm\nsrc/dump\n*.bin\n.agents\n');
  commitAll(root, 'ignore .agents');

  const ownWt = path.join(root, '.agents', 'worktrees', 'dsh-4a7562d3-b642');
  const ownTool = path.join(ownWt, 'tools', 'optimization-ledger');
  mkdirSync(ownTool, { recursive: true });
  writeFileSync(path.join(ownTool, 'report.md'), 'ledger\n');
  clearIgnoredCache(root);

  const conv = await openWorktree({ repo: root, owner: 'session-4a7562d3-0', maxUntracked: 10 });
  const base = git(root, 'rev-parse', conv.branch).trim();
  const slot = await acquireJobWorktree({
    repo: root, convBranch: conv.branch, baseCommit: base, jobBranch: 'job/4a7562d3/j1', existingSlots: [],
  });
  legacyLinks(root, slot, '.agents');
  assert.ok(slot.links.includes('.agents'), 'sanity: .agents junction is recorded in slot.links');

  // 1a. Direct baseDir = ownWt (absolute & relative own-file scope) must NOT match ancestor .agents.
  assert.deepEqual(
    await checkSharedIgnoredScope(root, ownWt, [ownTool], slot.links),
    [],
    'absolute scope under own baseDir inside .agents/worktrees/x must not hit .agents',
  );
  assert.deepEqual(
    await checkSharedIgnoredScope(root, ownWt, ['tools/optimization-ledger/'], slot.links),
    [],
    'relative scope under own baseDir inside .agents/worktrees/x must not hit .agents',
  );

  // 1b. Per-job slot baseDir + { cwd: ownWt } (exact codex_continue scenario) must NOT match ancestor .agents.
  assert.deepEqual(
    await checkSharedIgnoredScope(root, slot.path, [ownTool], slot.links, { cwd: ownWt, lockBase: conv.path }),
    [],
    'codex_continue absolute scope under own cwd must not hit .agents',
  );
  assert.deepEqual(
    findJunctionEscapes(slot.path, [ownTool], { cwd: ownWt, repo: root, links: slot.links, lockBase: conv.path }),
    [],
    'codex_continue absolute scope under own cwd must not be reported as junction escape',
  );

  // 1c. Relocated lexical cwd/scope through slot/.agents junction staying inside ownWt must NOT trigger hits or escapes.
  const relocatedCwd = path.join(slot.path, '.agents', 'worktrees', 'dsh-4a7562d3-b642');
  const relocatedTool = path.join(relocatedCwd, 'tools', 'optimization-ledger');
  assert.deepEqual(
    await checkSharedIgnoredScope(root, slot.path, [relocatedTool], slot.links, { cwd: relocatedCwd, lockBase: conv.path }),
    [],
    'relocated own-file scope through ancestor .agents junction must not hit .agents',
  );
  assert.deepEqual(
    findJunctionEscapes(slot.path, [relocatedTool], { cwd: relocatedCwd, repo: root, links: slot.links, lockBase: conv.path }),
    [],
    'relocated own-file scope staying within own cwd realpath must not be reported as junction escape',
  );
});

test('repo root or slot root with scope pointing into ignored .agents/... must still trigger shared ignored lock-all', async () => {
  const root = repo('own-cwd-agents-root-guard');
  writeFileSync(path.join(root, '.gitignore'), 'vm\nsrc/dump\n*.bin\n.agents\n');
  commitAll(root, 'ignore .agents');

  const ownWt = path.join(root, '.agents', 'worktrees', 'dsh-4a7562d3-b642');
  mkdirSync(path.join(ownWt, 'tools'), { recursive: true });
  clearIgnoredCache(root);

  const conv = await openWorktree({ repo: root, owner: 'session-4a7562d3-1', maxUntracked: 10 });
  const base = git(root, 'rev-parse', conv.branch).trim();
  const slot = await acquireJobWorktree({
    repo: root, convBranch: conv.branch, baseCommit: base, jobBranch: 'job/4a7562d3/j2', existingSlots: [],
  });
  legacyLinks(root, slot, '.agents');
  assert.ok(slot.links.includes('.agents'));

  // Repo root / slot root with scope pointing to .agents/... MUST still hit .agents.
  assert.deepEqual(
    await checkSharedIgnoredScope(root, root, ['.agents/worktrees/dsh-4a7562d3-b642/tools/a.txt'], slot.links),
    ['.agents'],
    'repo root writing into ignored .agents/... must still trigger lock-all',
  );
  assert.deepEqual(
    await checkSharedIgnoredScope(root, slot.path, ['.agents/shared.txt'], slot.links, { cwd: slot.path, lockBase: conv.path }),
    ['.agents'],
    'slot root writing into ignored .agents/... must still trigger lock-all',
  );
});

test('own cwd in .agents/worktrees/x escaping to sibling worktree or parent .. must still lock all', async () => {
  const root = repo('own-cwd-agents-escape-guard');
  writeFileSync(path.join(root, '.gitignore'), 'vm\nsrc/dump\n*.bin\n.agents\n');
  commitAll(root, 'ignore .agents');

  const ownWt = path.join(root, '.agents', 'worktrees', 'dsh-4a7562d3-b642');
  const otherWt = path.join(root, '.agents', 'worktrees', 'other-session');
  mkdirSync(path.join(ownWt, 'tools'), { recursive: true });
  mkdirSync(path.join(otherWt, 'tools'), { recursive: true });
  clearIgnoredCache(root);

  const conv = await openWorktree({ repo: root, owner: 'session-4a7562d3-2', maxUntracked: 10 });
  const base = git(root, 'rev-parse', conv.branch).trim();
  const slot = await acquireJobWorktree({
    repo: root, convBranch: conv.branch, baseCommit: base, jobBranch: 'job/4a7562d3/j3', existingSlots: [],
  });
  legacyLinks(root, slot, '.agents');
  assert.ok(slot.links.includes('.agents'));

  // Own cwd in .agents/worktrees/x writing to ANOTHER worktree or parent .agents MUST still hit .agents.
  assert.deepEqual(
    await checkSharedIgnoredScope(root, slot.path, [path.join(otherWt, 'tools', 'a.txt')], slot.links, { cwd: ownWt, lockBase: conv.path }),
    ['.agents'],
    'scope pointing to sibling worktree under .agents must still trigger lock-all',
  );
  assert.deepEqual(
    await checkSharedIgnoredScope(root, slot.path, ['../../shared.txt'], slot.links, { cwd: ownWt, lockBase: conv.path }),
    ['.agents'],
    'relative .. escaping own cwd into parent .agents must still trigger lock-all',
  );

  // Relocated cwd under slot/.agents/worktrees/x writing to sibling worktree MUST still report junction escape.
  const relocatedCwd = path.join(slot.path, '.agents', 'worktrees', 'dsh-4a7562d3-b642');
  const relocatedOther = path.join(slot.path, '.agents', 'worktrees', 'other-session', 'tools', 'a.txt');
  assert.ok(
    findJunctionEscapes(slot.path, [relocatedOther], { cwd: relocatedCwd, repo: root, links: slot.links, lockBase: conv.path }).length > 0,
    'relocated scope escaping own cwd into sibling worktree must still be detected as junction escape',
  );
});

async function makeCounterexampleFixture(name) {
  const { symlinkSync } = await import('node:fs');
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  const root = repo(name);
  writeFileSync(path.join(root, '.gitignore'), 'vm\nsrc/dump\n*.bin\n.agents\nsub_link\nconv_link\n');
  commitAll(root, 'ignore .agents, sub_link, conv_link');

  const ownWt = path.join(root, '.agents', 'worktrees', 'dsh-own');
  const otherWt = path.join(root, '.agents', 'worktrees', 'dsh-other');
  mkdirSync(path.join(ownWt, 'tools'), { recursive: true });
  mkdirSync(path.join(otherWt, 'tools'), { recursive: true });
  writeFileSync(path.join(ownWt, 'tools', 'seed.txt'), 'ok\n');

  const repoSubLink = path.join(root, 'sub_link');
  symlinkSync(path.join(root, 'src'), repoSubLink, linkType);
  clearIgnoredCache(root);

  const conv = await openWorktree({ repo: root, owner: `session-${name}-0`, maxUntracked: 10 });
  const base = git(root, 'rev-parse', conv.branch).trim();
  const slot = await acquireJobWorktree({
    repo: root, convBranch: conv.branch, baseCommit: base, jobBranch: `job/${name}/j1`, existingSlots: [],
  });

  legacyLinks(root, slot, '.agents');
  const repoConvLink = path.join(root, 'conv_link');
  symlinkSync(conv.path, repoConvLink, linkType);
  const slotSubLink = path.join(slot.path, 'sub_link');
  const slotConvLink = path.join(slot.path, 'conv_link');
  if (!existsSync(slotSubLink)) symlinkSync(repoSubLink, slotSubLink, linkType);
  if (!existsSync(slotConvLink)) symlinkSync(repoConvLink, slotConvLink, linkType);
  const linksWithJunctions = [...new Set([...slot.links, 'sub_link', 'conv_link'])];
  return { root, conv, slot, repoSubLink, repoConvLink, slotSubLink, slotConvLink, linksWithJunctions };
}

test('review counterexample 1a: ignored junction pointing to tracked repo/src must still lock all', async () => {
  const { root, conv, slot, repoSubLink, slotSubLink, linksWithJunctions } = await makeCounterexampleFixture('ce-1a');
  const hits1aSlot = await checkSharedIgnoredScope(root, slot.path, ['a.txt'], linksWithJunctions, { cwd: slotSubLink, lockBase: conv.path });
  const esc1aSlot = findJunctionEscapes(slot.path, ['a.txt'], { cwd: slotSubLink, repo: root, links: linksWithJunctions, lockBase: conv.path });
  assert.ok(
    hits1aSlot.length > 0 && esc1aSlot.length > 0,
    `1a (slot/sub_link -> repo/src) must lock all (hits=${JSON.stringify(hits1aSlot)}, esc=${JSON.stringify(esc1aSlot)})`,
  );
  const esc1aRepo = findJunctionEscapes(slot.path, ['a.txt'], { cwd: repoSubLink, repo: root, links: linksWithJunctions, lockBase: conv.path });
  assert.ok(esc1aRepo.length > 0, '1a (repo/sub_link -> repo/src) must report escape and lock all');
});

test('review counterexample 1b: ignored junction pointing to conv_wt must still lock all', async () => {
  const { root, conv, slot, slotConvLink, linksWithJunctions } = await makeCounterexampleFixture('ce-1b');
  const hits1b = await checkSharedIgnoredScope(root, slot.path, ['src/a.txt'], linksWithJunctions, { cwd: slotConvLink, lockBase: conv.path });
  const esc1b = findJunctionEscapes(slot.path, ['src/a.txt'], { cwd: slotConvLink, repo: root, links: linksWithJunctions, lockBase: conv.path });
  assert.ok(
    hits1b.length > 0 && esc1b.length > 0,
    `1b (junction -> conv_wt) must lock all (hits=${JSON.stringify(hits1b)}, esc=${JSON.stringify(esc1b)})`,
  );
});

test('review counterexample 1c: cwd equal to exact shared ignored root repo/.agents must still lock all', async () => {
  const { root, conv, slot } = await makeCounterexampleFixture('ce-1c');
  const agentsRoot = path.join(root, '.agents');
  const slotAgentsRoot = path.join(slot.path, '.agents');
  const hits1cRepo = await checkSharedIgnoredScope(root, slot.path, ['worktrees/dsh-other/tools/a.txt'], slot.links, { cwd: agentsRoot, lockBase: conv.path });
  const esc1cRepo = findJunctionEscapes(slot.path, ['worktrees/dsh-other/tools/a.txt'], { cwd: agentsRoot, repo: root, links: slot.links, lockBase: conv.path });
  assert.deepEqual(hits1cRepo, ['.agents'], '1c (cwd === repo/.agents) must still hit .agents');
  assert.ok(esc1cRepo.length > 0, '1c (cwd === repo/.agents) must still report escape');
  const hits1cSlot = await checkSharedIgnoredScope(root, slot.path, ['worktrees/dsh-other/tools/a.txt'], slot.links, { cwd: slotAgentsRoot, lockBase: conv.path });
  const esc1cSlot = findJunctionEscapes(slot.path, ['worktrees/dsh-other/tools/a.txt'], { cwd: slotAgentsRoot, repo: root, links: slot.links, lockBase: conv.path });
  assert.deepEqual(hits1cSlot, ['.agents'], '1c (cwd === slot/.agents) must still hit .agents');
  assert.ok(esc1cSlot.length > 0, '1c (cwd === slot/.agents) must still report escape');
});

test('review counterexample 2: .. escape from relocated own cwd under .agents/worktrees/x must resolve after realpath and lock all', async () => {
  const { root, conv, slot } = await makeCounterexampleFixture('ce-2');
  const relocatedOwn = path.join(slot.path, '.agents', 'worktrees', 'dsh-own');
  const expectedTarget = path.join(root, 'src', 'a.txt');
  const esc2Rel = findJunctionEscapes(slot.path, ['../../../src/a.txt'], { cwd: relocatedOwn, repo: root, links: slot.links, lockBase: conv.path });
  assert.ok(
    esc2Rel.some(p => sameRealPath(p, expectedTarget)),
    `2 (relative ../../../src/a.txt from relocated own cwd) must escape to repo/src/a.txt (got ${JSON.stringify(esc2Rel)})`,
  );
  const esc2Abs = findJunctionEscapes(slot.path, [`${relocatedOwn}/../../../src/a.txt`], {
    cwd: relocatedOwn, repo: root, links: slot.links, lockBase: conv.path,
  });
  assert.ok(
    esc2Abs.some(p => sameRealPath(p, expectedTarget)),
    `2 (absolute path with .. after junction) must resolve .. after junction realpath to repo/src/a.txt (got ${JSON.stringify(esc2Abs)})`,
  );
});

test('uppercase ignored dir name (MyIgnored/worktrees/x) with own-file scope is exempt consistently in JS', async () => {
  const root = repo('own-cwd-uppercase-ignored');
  writeFileSync(path.join(root, '.gitignore'), 'vm\nsrc/dump\n*.bin\nMyIgnored\n');
  commitAll(root, 'ignore MyIgnored');

  const ownWt = path.join(root, 'MyIgnored', 'worktrees', 'dsh-own');
  const ownTool = path.join(ownWt, 'tools', 'a');
  mkdirSync(ownTool, { recursive: true });
  writeFileSync(path.join(ownTool, 'note.md'), 'ok\n');
  clearIgnoredCache(root);

  const conv = await openWorktree({ repo: root, owner: 'session-upper001-0', maxUntracked: 10 });
  const base = git(root, 'rev-parse', conv.branch).trim();
  const slot = await acquireJobWorktree({
    repo: root, convBranch: conv.branch, baseCommit: base, jobBranch: 'job/upper001/j1', existingSlots: [],
  });
  legacyLinks(root, slot, 'MyIgnored');
  assert.ok(slot.links.includes('MyIgnored'), 'sanity: MyIgnored recorded with original case in slot.links');

  assert.deepEqual(
    await checkSharedIgnoredScope(root, slot.path, [ownTool], slot.links, { cwd: ownWt, lockBase: conv.path }),
    [],
    'JS must exempt own-file scope inside uppercase MyIgnored/worktrees/x',
  );
  assert.deepEqual(
    findJunctionEscapes(slot.path, [ownTool], { cwd: ownWt, repo: root, links: slot.links, lockBase: conv.path }),
    [],
    'JS findJunctionEscapes must exempt own-file scope inside uppercase MyIgnored/worktrees/x',
  );
});


for (const external of ['/opt/x/y.md', ...(process.platform === 'win32' ? ['F:\\some\\dir\\'] : [])]) {
  test(`external scope ${external} does not turn own ignored worktree into lock-all`, async () => {
    const root = repo(`external-${external.startsWith('/') ? 'posix' : 'windows'}`);
    writeFileSync(path.join(root, '.gitignore'), '.agents\n');
    commitAll(root, 'ignore .agents');
    const own = path.join(root, '.agents', 'worktrees', 'own');
    mkdirSync(path.join(own, 'src'), { recursive: true });
    const conv = await openWorktree({ repo: root, owner: 'session-external1', maxUntracked: 10 });
    legacyLinks(root, conv, '.agents');
    const options = { cwd: own, repo: root, links: conv.links, lockBase: conv.path };
    const scope = [external, 'src/a.js'];
    assert.deepEqual(findJunctionEscapes(conv.path, scope, options), []);
    assert.deepEqual(await checkSharedIgnoredScope(root, conv.path, scope, conv.links, options), []);
    assert.deepEqual(await checkSharedIgnoredScope(root, conv.path, ['src/a.js'], conv.links,
      { ...options, allPaths: scope }), []);
    assert.ok(findJunctionEscapes(conv.path, ['../sibling/a.js', external], options).length > 0);
    assert.ok(findJunctionEscapes(conv.path, [root, external], options).length > 0);
    assert.ok(findJunctionEscapes(conv.path, ['../../../../escaped.js', external], options).length > 0);
  });
}


test('review: ambiguous Windows external paths retain the conversation lock', async () => {
  const root = repo('external-windows-aliases');
  const own = path.join(root, '.agents', 'worktrees', 'own');
  const slot = path.join(tmp, 'alias-slot');
  for (const dir of [own, slot]) mkdirSync(dir, { recursive: true });
  symlinkSync(path.join(root, '.agents'), path.join(slot, '.agents'), process.platform === 'win32' ? 'junction' : 'dir');
  const options = { cwd: own, repo: root, links: ['.agents'], lockBase: path.join(tmp, 'alias-conv') };
  const canonical = 'C:\\external\\new.txt';
  assert.deepEqual(findJunctionEscapes(slot, [canonical], options), []);
  for (const alias of [canonical + '.', canonical + ' ', 'C:\\external.\\new.txt',
    'C:\\external \\new.txt', '\\\\?\\' + canonical, '\\\\.\\' + canonical]) {
    assert.ok(findJunctionEscapes(slot, [alias], options).length > 0, alias);
  }
  const external = path.join(tmp, 'ambiguous-junction-target');
  mkdirSync(external);
  symlinkSync(external, path.join(own, process.platform === 'win32' ? 'shared' : 'shared.'),
    process.platform === 'win32' ? 'junction' : 'dir');
  const throughJunction = process.platform === 'win32'
    ? `${own}/shared/../victim.txt.` : `${own}/shared./../victim.txt`;
  const junctionEscapes = findJunctionEscapes(slot, [throughJunction], options);
  assert.ok(junctionEscapes.some(p => sameRealPath(p, path.join(tmp, process.platform === 'win32' ? 'victim.txt.' : 'victim.txt'))),
    JSON.stringify(junctionEscapes));

  // Model UNC resolution without contacting an actual network share.
  const isUnc = p => String(p).startsWith('\\\\') || String(p).startsWith('//');
  configureRawFs({ fs: { ...nodeFs,
    existsSync: p => isUnc(p) || existsSync(p),
    realpathSync: p => isUnc(p) ? path.win32.normalize(p) : realpathSync(p),
  } });
  try {
    const escapes = findJunctionEscapes(slot, ['\\\\?\\UNC\\server\\share\\new.txt'], options);
    const sharedRoot = process.platform === 'win32' ? '//server/share' : '/server/share';
    assert.ok(escapes.some(p => p.replace(/\\/g, '/').replace(/\/$/, '') === sharedRoot), JSON.stringify(escapes));
  } finally {
    configureRawFs();
  }
});

test('external alias passing through slot junction still locks the conversation', async () => {
  const root = repo('external-alias-guard');
  const own = path.join(root, '.agents', 'worktrees', 'own');
  const slot = path.join(tmp, 'external-alias-slot');
  const shared = path.join(tmp, 'external-alias-shared');
  const alias = path.join(tmp, 'external-alias');
  for (const dir of [own, slot, shared]) mkdirSync(dir, { recursive: true });
  const type = process.platform === 'win32' ? 'junction' : 'dir';
  symlinkSync(path.join(root, '.agents'), path.join(slot, '.agents'), type);
  symlinkSync(slot, alias, type);
  symlinkSync(shared, path.join(slot, 'shared'), type);
  const scope = [path.join(alias, 'shared', 'a.txt')];
  assert.deepEqual(findJunctionEscapes(slot, scope, {
    cwd: own, repo: root, links: ['.agents'], lockBase: path.join(tmp, 'external-alias-conv'),
  }).map(p => realPathKey(p)), [realPathKey(path.join(shared, 'a.txt'))]);
});
