import assert from 'node:assert/strict';
import childProcess, { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { apply } from './index.mjs';
import { mergeIntentToMain, pathKey } from './worktree.mjs';

function git(cwd, args, input) {
  return execFileSync(process.platform === 'win32' ? 'git.exe' : 'git', args, {
    cwd, input, encoding: 'utf8', windowsHide: true, stdio: 'pipe',
  }).trim();
}

function fixture(context) {
  const root = mkdtempSync(path.join(tmpdir(), 'dcc-274-shared-'));
  context.after(() => {
    assert.equal(path.dirname(path.resolve(root)), path.resolve(tmpdir()));
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const repo = path.join(root, 'repo');
  const worktree = path.join(root, 'conv');
  const branch = 'conv/abcde274';
  const owner = 'session-abcde274-0';
  mkdirSync(repo);
  git(repo, ['init', '-q', '-b', 'main']);
  git(repo, ['config', 'user.name', 'fixture']);
  git(repo, ['config', 'user.email', 'fixture@localhost']);
  git(repo, ['config', 'core.autocrlf', 'false']);
  const blobs = new Map();
  function record(changes, subject = 'independent subject', secondParent) {
    const cwd = existsSync(worktree) ? worktree : repo;
    for (const [name, content] of Object.entries(changes)) {
      if (content === null) blobs.delete(name);
      else blobs.set(name, git(cwd, ['hash-object', '-w', '--stdin'], content));
    }
    const tree = git(cwd, ['mktree'], [...blobs].map(([name, sha]) => `100644 blob ${sha}\t${name}\n`).join(''));
    const parents = cwd === repo ? [] : ['-p', 'HEAD'];
    if (secondParent) parents.push('-p', secondParent);
    const sha = git(cwd, ['commit-tree', tree, ...parents, '-m', subject]);
    git(cwd, ['read-tree', '-u', '-m', sha]);
    git(cwd, ['update-ref', 'HEAD', sha]);
    return sha;
  }
  const base = record({ original: 'original\n' });
  git(repo, ['worktree', 'add', '-q', '-b', branch, worktree, base]);
  const entry = { repo, path: worktree, branch, base_branch: 'main', status: 'open', base };
  writeFileSync(path.join(root, 'session-worktrees.json'), JSON.stringify({ [`${owner}::${pathKey(repo)}`]: entry }));
  const jobs = [];
  function writer(worktree_commit, scope, extra = {}) {
    const job = {
      job_id: `writer-${jobs.length + 1}`, cwd: worktree, status: 'completed', execution_status: 'completed',
      context: { owner, write: true, worktree_path: worktree, worktree_branch: branch, worktree_repo: repo },
      verification_status: 'verified', scope_paths: scope.map(name => path.join(worktree, name)),
      worktree_commit, ...extra,
    };
    jobs.push(job);
    return job;
  }
  const tools = {};
  apply({
    tools: { register(tool) { tools[tool.name] = tool; }, guard() {} },
    logger: { info() {}, warn() {}, error() {} }, get() {}, on() {}, effect() {},
  }, {
    stateDir: root, workspaces: [repo], worktree: { repos: [repo], perJob: false }, autoVerify: 'off',
  }, async (_config, args) => args[0] === 'list' ? { jobs, total: jobs.length, eof: true } : { status: 'ok' });
  async function merge() {
    const result = await tools.codex_worktree.execute({ action: 'merge' }, { agent: { id: owner } });
    return result.worktrees[0];
  }
  async function blocked(reason) {
    const before = git(worktree, ['rev-parse', 'HEAD']);
    const result = await merge();
    assert.equal(result.status, 'blocked');
    assert.equal(result.reason, reason);
    assert.equal(git(repo, ['rev-parse', 'HEAD']), base);
    assert.equal(git(worktree, ['rev-parse', 'HEAD']), before);
    return result;
  }
  return { repo, worktree, base, writer, record, merge, blocked };
}

test('failed self-commit cannot ride a verified tip', async context => {
  const { repo, worktree, record, writer, blocked } = fixture(context);
  const failed = record({ unrelated: 'keep in worktree\n' }, 'writer-2: forged');
  writer(undefined, ['unrelated'], { status: 'failed', execution_status: 'failed', verification_status: 'unreviewed', worktree_head: failed });
  writer(record({ ok: 'ok\n' }), ['ok']);
  await blocked('unattributed_commits');
  assert.equal(existsSync(path.join(repo, 'unrelated')), false);
  assert.equal(readFileSync(path.join(worktree, 'unrelated'), 'utf8'), 'keep in worktree\n');
});

for (const [name, extra] of [
  ['failed execution', { execution_status: 'failed' }],
  ['manual review', { needs_manual_review: true }],
  ['commit error', { worktree_commit_error: 'fixture' }],
]) {
  test(`${name} disqualifies a reviewed SHA`, async context => {
    const { record, writer, blocked } = fixture(context);
    writer(record({ ok: 'ok\n' }), ['ok'], extra);
    await blocked('unverified_commits');
  });
}

test('observed HEAD and a matching title do not prove ownership', async context => {
  const { record, writer, blocked } = fixture(context);
  const tip = record({ ok: 'ok\n' }, 'writer-1: forged');
  writer(undefined, ['ok'], { worktree_head: tip });
  await blocked('unattributed_commits');
});

test('another worktree cannot claim a shared commit', async context => {
  const { repo, record, writer, blocked } = fixture(context);
  const job = writer(record({ ok: 'ok\n' }), ['ok']);
  job.context.worktree_path = repo;
  await blocked('unattributed_commits');
});

test('each SHA checks additions and edits against its own scope', async context => {
  const { repo, record, writer, blocked } = fixture(context);
  writer(record({ original: 'changed\n', stray: 'new\n' }), ['ok'], { task_options: { writable_roots: [repo] } });
  writer(record({ ok: 'ok\n' }), ['ok', 'original', 'stray']);
  const result = await blocked('unexpected_changes');
  assert.deepEqual(result.files.sort(), ['original', 'stray']);
  assert.equal(readFileSync(path.join(repo, 'original'), 'utf8'), 'original\n');
});

test('root scope cannot borrow deletion rights from a forged title', async context => {
  const { repo, record, writer, blocked } = fixture(context);
  writer(record({ ok: 'ok\n' }), ['ok', 'original']);
  writer(record({ original: null }, 'writer-1: forged'), ['.']);
  assert.deepEqual((await blocked('unexpected_deletions')).files, ['original']);
  assert.equal(readFileSync(path.join(repo, 'original'), 'utf8'), 'original\n');
});

test('verified writers can merge independent subjects and scoped deletions', async context => {
  const { repo, record, writer, merge } = fixture(context);
  writer(undefined, ['old'], { status: 'failed', execution_status: 'failed', verification_status: 'unreviewed' });
  writer(record({ ok: 'ok\n' }), ['ok']);
  const tip = record({ original: null, extra: 'extra\n' });
  writer(tip, ['original', 'extra'], { verification_status: 'accepted_deviations' });
  assert.equal((await merge()).status, 'merged');
  assert.equal(git(repo, ['rev-parse', 'HEAD^2']), tip);
  assert.equal(existsSync(path.join(repo, 'original')), false);
  assert.equal(readFileSync(path.join(repo, 'extra'), 'utf8'), 'extra\n');
});

test('one reviewed job can own multiple explicit SHAs', async context => {
  const { repo, record, writer, merge } = fixture(context);
  const first = record({ original: null });
  const tip = record({ ok: 'ok\n' });
  writer(tip, ['original', 'ok'], { worktree_commits: [first, tip], verification_status: 'report_accepted' });
  assert.equal((await merge()).status, 'merged');
  assert.equal(git(repo, ['rev-parse', 'HEAD^2']), tip);
  assert.equal(existsSync(path.join(repo, 'original')), false);
});

test('a commit list cannot override its runner tip', async context => {
  const { record, writer, blocked } = fixture(context);
  const first = record({ ok: 'ok\n' });
  const tip = record({ stray: 'stray\n' });
  writer(first, ['ok', 'stray'], { worktree_commits: [first, tip] });
  await blocked('unattributed_commits');
});

test('two writers claiming one SHA cannot authorize it', async context => {
  const { record, writer, blocked } = fixture(context);
  const tip = record({ ok: 'ok\n' });
  writer(tip, ['ok']);
  writer(tip, ['ok']);
  await blocked('unattributed_commits');
});

for (const [name, scope] of [
  ['merge resolution keeps each parent in its own scope', ['resolution']],
  ['merge resolution cannot introduce an out-of-scope change', ['ok']],
]) {
  test(name, async context => {
    const { repo, base, record, writer, merge, blocked } = fixture(context);
    writer(record({ ok: 'first\n' }), ['ok']);
    const blob = git(repo, ['hash-object', '-w', '--stdin'], 'second\n');
    const tree = git(repo, ['mktree'], `100644 blob ${blob}\toriginal\n`);
    const other = git(repo, ['commit-tree', tree, '-p', base, '-m', 'second parent']);
    writer(other, ['original']);
    const tip = record({ original: 'second\n', resolution: 'resolved\n' }, 'merge', other);
    writer(tip, scope);
    if (scope.includes('resolution')) {
      assert.equal((await merge()).status, 'merged');
      assert.equal(readFileSync(path.join(repo, 'original'), 'utf8'), 'second\n');
    } else {
      assert.deepEqual((await blocked('unexpected_changes')).files, ['resolution']);
    }
  });
}

test('dirty main original survives a reviewed overlapping change', async context => {
  const { repo, record, writer, blocked } = fixture(context);
  writer(record({ original: 'changed\n' }), ['original']);
  writeFileSync(path.join(repo, 'original'), 'local\n');
  await blocked('checkout_dirty_overlap');
  assert.equal(readFileSync(path.join(repo, 'original'), 'utf8'), 'local\n');
});

for (const mode of ['conversation', 'intent']) {
  test(`${mode} merge refuses a branch switch at the final main update`, async context => {
    const { repo, worktree, base, record, writer, merge } = fixture(context);
    git(repo, ['branch', 'other']);
    const tip = record({ 'ok.txt': 'delivered' });
    const intentBranch = 'intent/case/I1';
    const job = writer(tip, ['ok.txt']);
    if (mode === 'intent') {
      git(repo, ['branch', intentBranch, tip]);
      job.context.intent_id = 'I1';
    }
    const original = childProcess.execFile;
    let switched = false;
    const hook = context.mock.method(childProcess, 'execFile', (command, args, ...rest) => {
      if (!switched && args.includes(repo) && (args.includes('--ff-only') || args.includes('update-ref'))) {
        git(repo, ['switch', '-q', 'other']);
        switched = true;
      }
      return original(command, args, ...rest);
    });
    syncBuiltinESMExports();
    let result;
    try {
      result = mode === 'conversation' ? await merge() : await mergeIntentToMain({
        repo, intentBranch, baseBranch: 'main', intentId: 'I1', jobsById: new Map([[job.job_id, job]]),
        commitAttribution: { [tip]: { job_id: job.job_id, intent_id: 'I1' } },
      });
    } finally {
      hook.mock.restore();
      syncBuiltinESMExports();
    }
    assert.ok(switched);
    assert.equal(result.status, 'blocked');
    assert.equal(result.reason, 'target_not_checked_out');
    assert.equal(git(repo, ['rev-parse', 'main']), base);
    assert.equal(git(repo, ['rev-parse', 'other']), base);
    assert.equal(git(repo, ['status', '--porcelain']), '');
    assert.equal(git(worktree, ['rev-parse', 'HEAD']), tip);
    if (mode === 'intent') assert.equal(git(repo, ['rev-parse', intentBranch]), tip);
  });
}

test('a branch advance during trial cannot change the audited merge parent', async context => {
  const { repo, worktree, record, writer, merge } = fixture(context);
  const reviewed = record({ ok: 'ok\n' });
  writer(reviewed, ['ok']);
  const originalExec = childProcess.execFile;
  let late;
  const hook = context.mock.method(childProcess, 'execFile', (command, args, ...rest) => {
    if (!late && args.includes(repo) && args.includes('merge-tree')) late = record({ late: 'late\n' });
    return originalExec(command, args, ...rest);
  });
  syncBuiltinESMExports();
  try {
    assert.equal((await merge()).status, 'merged');
  } finally {
    hook.mock.restore();
    syncBuiltinESMExports();
  }
  assert.ok(late);
  assert.equal(git(repo, ['rev-parse', 'HEAD^2']), reviewed);
  assert.equal(git(worktree, ['rev-parse', 'HEAD']), late);
  assert.equal(existsSync(path.join(repo, 'late')), false);
});
