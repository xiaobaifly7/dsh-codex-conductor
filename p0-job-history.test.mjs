import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { findUnexpectedDeletions, mergeJobToConv, mergeJobToIntent } from './worktree.mjs';

const git = (dir, ...args) => execFileSync(process.platform === 'win32' ? 'git.exe' : 'git', [
  '-C', dir, '-c', 'user.name=test', '-c', 'user.email=test@localhost', ...args,
], { encoding: 'utf8', stdio: 'pipe' }).trim();

function commit(dir, files) {
  for (const [name, content] of Object.entries(files)) {
    if (content === null) rmSync(path.join(dir, name));
    else writeFileSync(path.join(dir, name), content);
  }
  git(dir, 'add', '--', ...Object.keys(files));
  git(dir, 'commit', '-qm', 'fixture');
  return git(dir, 'rev-parse', 'HEAD');
}

function fixture(context, conversation = false) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'conductor-job-history-')));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  const jobPath = path.join(root, 'job');
  const jobBranch = 'job/test';
  const target = conversation ? 'conv/test' : 'intent/test';
  mkdirSync(path.join(repo, 'src'), { recursive: true });
  git(repo, 'init', '-qb', 'main');
  git(repo, 'config', 'core.autocrlf', 'false');
  const jobBase = commit(repo, { '.gitignore': '/alias\n', 'src/item': 'base\n', tracked: 'old\n' });
  if (conversation) git(repo, 'switch', '-qc', target);
  else git(repo, 'branch', target);
  git(repo, 'worktree', 'add', '-qb', jobBranch, jobPath);
  const options = {
    repo, jobPath, jobBranch, jobBase, jobId: 'job-test', cwd: jobPath, scope: ['src/item'],
    ...(conversation ? { convBranch: target, convPath: repo } : { intentBranch: target, baseBranch: 'main' }),
  };
  const merge = (extra = {}) => (conversation ? mergeJobToConv : mergeJobToIntent)({
    ...options, expectedCommit: git(jobPath, 'rev-parse', 'HEAD'), requireExpectedCommit: true, ...extra,
  });
  const blocked = async (files, extra = {}, reason = 'unexpected_changes') => {
    const before = git(repo, 'rev-parse', target);
    const result = await merge(extra);
    assert.equal(result.status, 'blocked');
    assert.equal(result.reason, reason);
    assert.deepEqual(result.files.sort(), files);
    assert.equal(git(repo, 'rev-parse', target), before);
  };
  return { ...options, merge, blocked };
}

test('scope: existing tracked edit', async context => {
  const job = fixture(context);
  commit(job.jobPath, { 'src/item': 'allowed\n', tracked: 'outside\n' });
  await job.blocked(['tracked']);
});

test('scope: empty defaults to cwd', async context => {
  const job = fixture(context, true);
  commit(job.jobPath, { 'src/new': 'allowed\n', outside: 'no\n' });
  await job.blocked(['outside'], { scope: [], cwd: path.join(job.jobPath, 'src') });
});

test('scope: writableRoots cannot authorize additions', async context => {
  const job = fixture(context);
  commit(job.jobPath, { 'src/extra': 'no\n' });
  await job.blocked(['src/extra'], { writableRoots: ['src'] });
});

test('scope: new junction cannot expand to root', async context => {
  const job = fixture(context);
  symlinkSync(job.jobPath, path.join(job.jobPath, 'alias'), 'junction');
  commit(job.jobPath, { outside: 'no\n' });
  await job.blocked(['outside'], { scope: ['alias'] });
});

test('deletion: writableRoots cannot authorize job deletion', async context => {
  const job = fixture(context, true);
  commit(job.jobPath, { tracked: null });
  await job.blocked(['tracked'], { writableRoots: ['tracked'] }, 'unexpected_deletions');
});

test('deletion: attribution uses scope only', async context => {
  const job = fixture(context);
  const tip = commit(job.jobPath, { tracked: null });
  const files = await findUnexpectedDeletions(job.repo, job.jobBase, tip, {
    jobsById: { test: { scope: ['src'], writableRoots: ['tracked'], cwd: job.jobPath, worktreePath: job.jobPath } },
    commitAttribution: { [tip]: { job_id: 'test' } },
  });
  assert.deepEqual(files, ['tracked']);
});

test('deletion: empty scope allows subdirectory cwd only', async context => {
  const job = fixture(context);
  commit(job.jobPath, { 'src/item': null, tracked: null });
  await job.blocked(['tracked'], { scope: [], cwd: path.join(job.jobPath, 'src') }, 'unexpected_deletions');
});

test('history: added then deleted', async context => {
  const job = fixture(context);
  commit(job.jobPath, { outside: 'no\n' });
  commit(job.jobPath, { outside: null, 'src/item': 'allowed\n' });
  await job.blocked(['outside']);
});

test('history: side edit reverted before merge', async context => {
  const job = fixture(context, true);
  git(job.repo, 'switch', '-qc', 'side');
  commit(job.repo, { tracked: 'no\n' });
  const side = commit(job.repo, { tracked: 'old\n' });
  git(job.repo, 'switch', '-q', job.convBranch);
  commit(job.jobPath, { 'src/item': 'allowed\n' });
  git(job.jobPath, 'merge', '-q', '--no-ff', '--no-edit', side);
  await job.blocked(['tracked']);
});

function conflict(context, main = false) {
  const job = fixture(context);
  const jobBase = commit(job.jobPath, { 'src/item': 'ours\n' });
  git(job.repo, 'update-ref', `refs/heads/${job.intentBranch}`, jobBase);
  if (!main) git(job.repo, 'switch', '-qc', 'job/source');
  const incoming = commit(job.repo, { 'src/item': 'theirs\n', incoming: 'theirs\n', tracked: 'trusted\n' });
  assert.throws(() => git(job.jobPath, 'merge', '--no-commit', incoming));
  assert.equal(git(job.jobPath, 'rev-parse', 'MERGE_HEAD'), incoming);
  const extra = { jobBase, sourceCommit: main ? null : incoming };
  return { ...job, incoming, extra };
}

test('resolve: main brings clean additions and edits', async context => {
  const job = conflict(context, true);
  const tip = commit(job.jobPath, { 'src/item': 'resolved\n' });
  const result = await job.merge(job.extra);
  assert.equal(result.status, 'merged');
  assert.deepEqual(result.merged_commits, [tip]);
  assert.equal(git(job.repo, 'rev-parse', `${job.intentBranch}:incoming`), git(job.repo, 'rev-parse', `${job.incoming}:incoming`));
});

test('resolve: source ancestor cannot exempt later self-commit', async context => {
  const job = conflict(context);
  commit(job.jobPath, { 'src/item': 'resolved\n' });
  commit(job.jobPath, { outside: 'no\n' });
  await job.blocked(['outside'], job.extra);
});

test('resolve: common ancestor is not a merge exemption', async context => {
  const job = fixture(context);
  commit(job.jobPath, { outside: 'no\n' });
  await job.blocked(['outside'], { sourceCommit: job.jobBase });
});

test('resolve: source must be a pinned SHA', async context => {
  const job = fixture(context);
  commit(job.jobPath, { outside: 'no\n' });
  await job.blocked(['outside'], { sourceCommit: job.jobBranch });
});

test('resolve: MERGE_HEAD commit includes extra staged file', async context => {
  const job = conflict(context);
  const pending = await job.merge(job.extra);
  assert.equal(pending.status, 'conflict');
  assert.equal(pending.pending, true);
  writeFileSync(path.join(job.jobPath, 'extra'), 'no\n');
  git(job.jobPath, 'add', '--', 'extra');
  commit(job.jobPath, { 'src/item': 'resolved\n' });
  await job.blocked(['extra'], job.extra);
});

test('resolve: merge cannot replace a trusted blob', async context => {
  const job = conflict(context);
  commit(job.jobPath, { 'src/item': 'resolved\n', incoming: 'changed\n', tracked: 'old\n' });
  await job.blocked(['incoming', 'tracked'], job.extra);
});

test('resolve: main does not excuse unrelated staged edits', async context => {
  const job = conflict(context, true);
  commit(job.jobPath, { 'src/item': 'resolved\n', tracked: 'changed\n' });
  await job.blocked(['tracked'], job.extra);
});

for (const expected of ['missing', 'mismatched']) {
  test(`conv: ${expected} expectedCommit`, async context => {
    const job = fixture(context, true);
    commit(job.jobPath, { 'src/item': 'allowed\n' });
    const result = await job.merge({ expectedCommit: expected === 'missing' ? null : job.jobBase });
    assert.equal(result.reason, 'commit_mismatch');
    assert.equal(git(job.repo, 'rev-parse', 'HEAD'), job.jobBase);
  });
}

for (const diverged of [false, true]) {
  test(`conv: pin SHA during writer check (${diverged ? 'merge' : 'ff'})`, async context => {
    const job = fixture(context, true);
    if (diverged) commit(job.repo, { independent: 'conv\n' });
    const checked = commit(job.jobPath, { 'src/item': 'allowed\n' });
    const result = await job.merge({
      hasActiveConvWriter() {
        commit(job.jobPath, { late: 'no\n' });
        return false;
      },
    });
    assert.equal(result.status, 'merged');
    assert.equal(git(job.repo, 'rev-parse', diverged ? 'HEAD^2' : 'HEAD'), checked);
    assert.equal(result.job_tip, checked);
    assert.equal(git(job.repo, 'ls-tree', 'HEAD', '--', 'late'), '');
  });
}

test('conv: stop when target moves during writer check', async context => {
  const job = fixture(context, true);
  commit(job.jobPath, { 'src/item': 'allowed\n' });
  let advanced;
  const result = await job.merge({
    hasActiveConvWriter() {
      advanced = commit(job.repo, { independent: 'new\n' });
      return false;
    },
  });
  assert.equal(result.status, 'blocked');
  assert.equal(result.reason, 'conv_head_changed');
  assert.equal(git(job.repo, 'rev-parse', 'HEAD'), advanced);
});

for (const conversation of [false, true]) {
  test(`${conversation ? 'conv' : 'intent'}: return checked empty tip`, async context => {
    const job = fixture(context, conversation);
    const result = await job.merge({ expectedCommit: null });
    assert.equal(result.status, 'nothing');
    assert.equal(result.job_tip, job.jobBase);
  });
}
