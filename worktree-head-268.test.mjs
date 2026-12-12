import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { acquireJobWorktree, checkoutVerifyWorktree, closeWorktree, mergeWorktree, openWorktree, recycleJobWorktree, slotState, worktreeStatus } from './worktree.mjs';
import { readOnlyCommand, decide } from './guard.mjs';

const git = (dir, ...args) => execFileSync(process.platform === 'win32' ? 'git.exe' : 'git',
  ['-C', dir, '-c', 'user.name=test', '-c', 'user.email=test@example.test', ...args],
  { encoding: 'utf8', windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }).trim();

function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'dcc-head-268-'));
  t.after(() => {
    assert.ok(path.resolve(root).startsWith(path.resolve(tmpdir()) + path.sep));
    rmSync(root, { recursive: true, force: true });
  });
  const repo = path.join(root, 'repo');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'core.autocrlf', 'false');
  writeFileSync(path.join(repo, 'base.txt'), 'base\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'base');
  return { repo, root: path.join(root, 'trees') };
}

function commit(dir, name = 'precious.txt') {
  writeFileSync(path.join(dir, name), 'unique committed work\n');
  git(dir, 'add', name);
  git(dir, 'commit', '-qm', name);
  return git(dir, 'rev-parse', 'HEAD');
}

async function mergeVerifiedWriter(repo, worktree, edit) {
  const base = git(repo, 'rev-parse', 'HEAD');
  const branch = 'conv/verified';
  git(repo, 'worktree', 'add', '-q', '-b', branch, worktree, 'main');
  edit(worktree);
  git(worktree, 'add', '-A');
  git(worktree, 'commit', '-qm', 'writer');
  const tip = git(worktree, 'rev-parse', 'HEAD');
  const job = {
    job_id: 'writer', status: 'completed', execution_status: 'completed', verification_status: 'verified',
    write: true, cwd: worktree, worktreePath: worktree, convPath: worktree, worktree_commit: tip, worktree_commits: [tip],
    context: { write: true, worktree_branch: branch }, scope: ['src'], scope_paths: [path.join(worktree, 'src')],
  };
  const result = await mergeWorktree({ repo, path: worktree, branch, base_branch: 'main', base, status: 'open' },
    { scope: ['src'], perJob: false, jobsById: new Map([[job.job_id, job]]) });
  return { result, tip };
}

function replaceTrackedPath(worktree, before, after) {
  git(worktree, 'rm', '-q', before);
  mkdirSync(path.dirname(path.join(worktree, after)), { recursive: true });
  writeFileSync(path.join(worktree, after), 'replacement\n');
}

for (const [before, after] of [['src/mod', 'src/mod/index.txt'], ['src/mod/old.txt', 'src/mod']]) {
  test(`2741 #8 clean tracked replacement ${before} to ${after}`, async context => {
    const { repo, root } = fixture(context);
    mkdirSync(path.dirname(path.join(repo, before)), { recursive: true });
    commit(repo, before);
    assert.equal(git(repo, 'status', '--porcelain', '--ignored'), '');
    const { result, tip } = await mergeVerifiedWriter(repo, root, worktree => replaceTrackedPath(worktree, before, after));
    assert.equal(result.status, 'merged', result.reason);
    assert.equal(git(repo, 'merge-base', tip, 'main'), tip);
    assert.equal(readFileSync(path.join(repo, after), 'utf8'), 'replacement\n');
    assert.equal(git(repo, 'status', '--porcelain'), '');
  });
}

for (const local of ['ignored', 'untracked', 'modified']) {
  test(`2741 #8 directory replacement preserves ${local} content`, async context => {
    const { repo, root } = fixture(context);
    mkdirSync(path.join(repo, 'src/mod'), { recursive: true });
    const head = commit(repo, 'src/mod/old.txt');
    if (local === 'ignored') writeFileSync(path.join(repo, '.git/info/exclude'), 'src/mod/local.txt\n');
    const file = path.join(repo, 'src/mod', local === 'modified' ? 'old.txt' : 'local.txt');
    writeFileSync(file, 'local\n');
    const { result } = await mergeVerifiedWriter(repo, root,
      worktree => replaceTrackedPath(worktree, 'src/mod/old.txt', 'src/mod'));
    assert.equal(result.reason, 'checkout_dirty_overlap');
    assert.equal(git(repo, 'rev-parse', 'HEAD'), head);
    assert.equal(readFileSync(file, 'utf8'), 'local\n');
  });
}

test('2741 #9 main with a resolved but uncommitted merge keeps its original parents', async context => {
  const { repo, root } = fixture(context);
  git(repo, 'switch', '-qc', 'other');
  const other = commit(repo, 'base.txt');
  git(repo, 'switch', '-q', 'main');
  writeFileSync(path.join(repo, 'base.txt'), 'main\n');
  git(repo, 'commit', '-qam', 'main');
  const head = git(repo, 'rev-parse', 'HEAD');
  assert.throws(() => git(repo, 'merge', '--no-commit', 'other'));
  git(repo, 'restore', '--ours', 'base.txt');
  git(repo, 'add', 'base.txt');
  assert.equal(git(repo, 'status', '--porcelain'), '');
  assert.equal(git(repo, 'rev-parse', 'MERGE_HEAD'), other);
  const { result } = await mergeVerifiedWriter(repo, root, worktree => {
    mkdirSync(path.join(worktree, 'src'));
    writeFileSync(path.join(worktree, 'src/delivered.txt'), 'delivery\n');
  });
  assert.deepEqual({
    merged: result.status === 'merged', sameHead: git(repo, 'rev-parse', 'HEAD') === head,
    sameMergeHead: git(repo, 'rev-parse', 'MERGE_HEAD') === other,
    delivered: existsSync(path.join(repo, 'src/delivered.txt')),
  }, { merged: false, sameHead: true, sameMergeHead: true, delivered: false });
  assert.equal(result.status, 'blocked');
  assert.equal(result.reason, 'main_merging');
  assert.equal(git(repo, 'status', '--porcelain'), '');
});

test('268 conversation status counts actual detached HEAD and registered branch without double counting', async t => {
  const f = fixture(t);
  const conv = await openWorktree({ ...f, owner: 'session-268aaaa1' });
  commit(conv.path, 'branch.txt');
  assert.equal((await worktreeStatus({ ...f, ...conv })).ahead, 1);
  git(conv.path, 'checkout', '-q', '--detach', 'main');
  commit(conv.path);
  assert.equal((await worktreeStatus({ ...f, ...conv })).ahead, 2);
});

test('268 conversation close preserves an unmerged detached HEAD', async t => {
  const f = fixture(t);
  const conv = await openWorktree({ ...f, owner: 'session-268aaaa2' });
  git(conv.path, 'checkout', '-q', '--detach');
  const head = commit(conv.path);
  const result = await closeWorktree({ ...f, ...conv });
  assert.equal(result.status, 'blocked');
  assert.equal(result.reason, 'not_merged');
  assert.equal(git(conv.path, 'rev-parse', 'HEAD'), head);
  assert.equal(readFileSync(path.join(conv.path, 'precious.txt'), 'utf8'), 'unique committed work\n');
  assert.equal(git(f.repo, 'rev-parse', conv.branch), git(f.repo, 'rev-parse', 'main'));
  git(f.repo, 'merge', '--ff-only', head);
  assert.equal((await closeWorktree({ ...f, ...conv })).status, 'closed');
  assert.equal(existsSync(conv.path), false);
});

test('268 conversation close refuses when actual HEAD cannot be verified', async t => {
  const f = fixture(t);
  const conv = await openWorktree({ ...f, owner: 'session-268aaaa3' });
  const gitDir = git(conv.path, 'rev-parse', '--absolute-git-dir');
  writeFileSync(path.join(gitDir, 'HEAD'), 'ref: refs/heads/missing\n');
  const state = await worktreeStatus({ ...f, ...conv });
  assert.equal(state.broken, true);
  assert.equal(state.ahead, -1);
  assert.notEqual((await closeWorktree({ ...f, ...conv })).status, 'closed');
  assert.equal(existsSync(conv.path), true);
});

async function detachedSlot(t) {
  const f = fixture(t);
  git(f.repo, 'branch', 'conv/268');
  const slot = await acquireJobWorktree({ ...f, convBranch: 'conv/268', jobBranch: 'job/268/one' });
  git(slot.path, 'checkout', '-q', '--detach');
  const head = commit(slot.path);
  return { ...f, slot, head };
}

test('268 slot status counts detached HEAD despite a baseline job branch', async t => {
  const { repo, slot } = await detachedSlot(t);
  assert.equal((await slotState(repo, slot.path, { convBranch: 'conv/268', jobBranch: slot.branch })).ahead, 1);
});

test('268 slot recycle preserves detached work with or without a registered job branch', async t => {
  for (const registered of [true, false]) {
    const { repo, slot, head } = await detachedSlot(t);
    const result = await recycleJobWorktree({ repo, slotPath: slot.path, convBranch: 'conv/268',
      jobBranch: registered ? slot.branch : null });
    assert.equal(result.status, 'retained');
    assert.equal(result.reason, 'unmerged');
    assert.equal(git(slot.path, 'rev-parse', 'HEAD'), head);
    assert.equal(readFileSync(path.join(slot.path, 'precious.txt'), 'utf8'), 'unique committed work\n');
  }
});

for (const mode of ['writer', 'verifier', 'preferred verifier']) {
  test(`idle slot keeps late ignored files before reuse by ${mode}`, async context => {
    const { repo, root } = fixture(context);
    const ignore = path.join(repo, '.gitignore');
    writeFileSync(ignore, 'local.dat\n');
    git(repo, 'add', '.gitignore');
    git(repo, 'commit', '-qm', 'ignore');
    git(repo, 'branch', 'conv/late');
    const options = { repo, root, convBranch: 'conv/late', deferSync: true };
    const slot = await acquireJobWorktree({ ...options, jobBranch: 'job/late/one' });
    const retired = await recycleJobWorktree({ ...options, slotPath: slot.path, jobBranch: slot.branch, links: slot.links });
    assert.equal(retired.status, 'idle');
    const late = path.join(slot.path, 'local.dat');
    writeFileSync(late, 'only copy');
    assert.match(git(slot.path, 'status', '--porcelain', '--ignored'), /!! local.dat/);
    if (mode !== 'preferred verifier') {
      writeFileSync(ignore, '');
      git(repo, 'commit', '-qam', 'unignore');
    }
    const head = git(repo, 'rev-parse', 'HEAD');
    const idle = { ...slot, branch: null, status: 'idle', owner: null };
    const existingSlots = [idle];
    const next = mode === 'writer'
      ? await acquireJobWorktree({ ...options, existingSlots, jobBranch: 'job/late/two', baseCommit: head })
      : await checkoutVerifyWorktree({ ...options, existingSlots, commit: head, preferredSlot: mode === 'preferred verifier' ? idle : null });
    assert.equal(existsSync(late), true);
    assert.equal(readFileSync(late, 'utf8'), 'only copy');
    assert.equal(existsSync(path.join(repo, 'local.dat')), false);
    assert.notEqual(next.path, slot.path);
  });
}

test('268 idle slot reuse by writers and verifiers preserves unexpected detached commits', async t => {
  for (const verify of [false, true]) {
    const { repo, root, slot, head } = await detachedSlot(t);
    const existingSlots = [{ ...slot, branch: null, status: 'idle', owner: null, conv_branch: 'conv/268' }];
    const next = verify
      ? await checkoutVerifyWorktree({ repo, root, commit: 'main', existingSlots })
      : await acquireJobWorktree({ repo, root, convBranch: 'conv/268', jobBranch: 'job/268/two', existingSlots });
    assert.notEqual(next.path, slot.path);
    assert.equal(git(slot.path, 'rev-parse', 'HEAD'), head);
  }
});

test('268 verification slot accepts only its recorded borrowed commit', async t => {
  const { repo, root, slot, head } = await detachedSlot(t);
  assert.equal((await recycleJobWorktree({ repo, slotPath: slot.path, convBranch: 'conv/268', keepCommit: head })).status, 'idle');
  const unexpected = commit(slot.path, 'later.txt');
  const result = await recycleJobWorktree({ repo, slotPath: slot.path, convBranch: 'conv/268', keepCommit: head });
  assert.equal(result.status, 'retained');
  assert.equal(git(slot.path, 'rev-parse', 'HEAD'), unexpected);
  const next = await checkoutVerifyWorktree({ repo, root, commit: 'main', existingSlots: [
    { ...slot, branch: null, status: 'idle', owner: null, commit: head, conv_branch: 'conv/268' },
  ] });
  assert.notEqual(next.path, slot.path);
  assert.equal(git(slot.path, 'rev-parse', 'HEAD'), unexpected);
});

test('268 slot recycle refuses a missing baseline and detached auto-resolve commits', async t => {
  const { repo, slot, head } = await detachedSlot(t);
  for (const options of [{ convBranch: 'missing', jobBranch: null },
    { convBranch: 'conv/268', jobBranch: slot.branch, discardAutoResolve: true }]) {
    const result = await recycleJobWorktree({ repo, slotPath: slot.path, ...options });
    assert.equal(result.status, 'retained');
    assert.equal(git(slot.path, 'rev-parse', 'HEAD'), head);
  }
});

test('268 recycle still removes a merged job branch after its slot directory is gone', async t => {
  const f = fixture(t);
  git(f.repo, 'branch', 'conv/268');
  const slot = await acquireJobWorktree({ ...f, convBranch: 'conv/268', jobBranch: 'job/268/gone' });
  git(f.repo, 'worktree', 'remove', slot.path);
  const result = await recycleJobWorktree({ repo: f.repo, slotPath: slot.path, convBranch: 'conv/268', jobBranch: slot.branch });
  assert.equal(result.status, 'idle');
  assert.equal(result.branch_deleted, true);
});

test('268 orphan slot without conversation metadata verifies HEAD against the main baseline', async t => {
  for (const target of ['main', 'conv/268']) {
    const { repo, slot, head } = await detachedSlot(t);
    const unsafe = await recycleJobWorktree({ repo, slotPath: slot.path, baseBranch: 'main' });
    assert.equal(unsafe.status, 'retained');
    git(repo, 'update-ref', `refs/heads/${target}`, head);
    const state = await slotState(repo, slot.path, { baseBranch: 'main' });
    assert.equal(state.ahead, 0);
    assert.equal(state.head_ahead, 0);
    assert.equal((await recycleJobWorktree({ repo, slotPath: slot.path, baseBranch: 'main' })).status, 'idle');
  }
});

test('268 slot HEAD merged into main remains recyclable when the conversation baseline is older', async t => {
  const { repo, slot, head } = await detachedSlot(t);
  git(repo, 'merge', '--ff-only', head);
  const state = await slotState(repo, slot.path, { convBranch: 'conv/268', jobBranch: slot.branch });
  assert.equal(state.ahead, 0);
  assert.equal((await recycleJobWorktree({ repo, slotPath: slot.path, convBranch: 'conv/268', jobBranch: slot.branch })).status, 'idle');
});

test('268 read rejects execution-environment destinations including array options', () => {
  const commands = [
    'read PATH < paths.txt; git status', 'read name PATH < paths.txt; git status',
    'read -r PATH < paths.txt; git status', 'read -- PATH < paths.txt; git status',
    'read "PATH[0]" < paths.txt; git status', 'read -a PATH < paths.txt; git status',
    'read -raPATH < paths.txt; git status', 'read -a GIT_CONFIG_COUNT < paths.txt; git status',
    'read GIT_DIR < paths.txt; git status', 'read GIT_EXTERNAL_DIFF < paths.txt; git diff',
    'read HOME < paths.txt; git status', 'read BASH_ENV < paths.txt; git status',
    'read NODE_OPTIONS < paths.txt; node --version', 'read npm_config_script_shell < paths.txt; npm test',
  ];
  const config = { roots: ['*'], denyTools: new Set(), allowCommands: [], plannerReads: 'open', toolPolicy: 'allowlist' };
  for (const command of commands) {
    assert.equal(readOnlyCommand(command), false, command);
    assert.ok(decide({ name: 'wsl', arguments: { command }, agent: { session: { header: { cwd: '/repo' } } } }, config), command);
  }
});

test('268 read still allows task data destinations and non-target option arguments', () => {
  for (const command of ['read line < paths.txt; git status', 'read -ra items < paths.txt',
    'read "items[0]" < paths.txt', 'read -p PATH line < paths.txt', 'read -d PATH line < paths.txt', 'read < paths.txt']) {
    assert.equal(readOnlyCommand(command), true, command);
  }
});
