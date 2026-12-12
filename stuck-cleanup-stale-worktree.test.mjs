import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { apply } from './index.mjs';
import { acquireJobWorktree, openWorktree, pathKey, resolveRealPath } from './worktree.mjs';

async function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'dcc-stuck-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 }));
  const repo = path.join(root, 'repo');
  const stateDir = path.join(root, 'state');
  mkdirSync(repo); mkdirSync(stateDir);
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=test', '-c', 'user.email=test@test', ...args], { encoding: 'utf8', windowsHide: true }).trim();
  git('init', '-q', '-b', 'main');
  writeFileSync(path.join(repo, 'base.txt'), 'base\n');
  git('add', '.'); git('commit', '-qm', 'base');
  const owner = 'session-d104e7fe-test';
  const conv = { repo, ...await openWorktree({ repo, root: path.join(root, 'wts'), owner }), status: 'open' };
  const key = `${owner}::${pathKey(resolveRealPath(repo))}`;
  const registry = path.join(stateDir, 'session-worktrees.json');
  writeFileSync(registry, JSON.stringify({ [key]: conv }));
  const slotFile = path.join(stateDir, 'job-worktrees.json');
  const tools = new Map();
  const jobs = new Map();
  const effects = [];
  const agent = { id: owner, session: { header: { id: owner, cwd: repo }, log: [] } };
  apply({ tools: { register: t => tools.set(t.name, t), guard() {} }, on() {}, inject() {},
    effect(fn) { effects.push(fn); }, get(name) { if (name === 'agents') return new Map([[owner, agent]]); },
    logger: { info() {}, warn() {}, error() {} } },
  { stateDir, workspaces: [repo], worktree: { repos: [repo], root: path.join(root, 'wts'), perJob: true, maxIdle: 5 },
    autoVerify: 'off', closeoutGuard: false, taskBriefGuard: 'off', dispatchConsistency: false, convergenceGuard: false, waitSeconds: 0 },
  async (_cfg, argv) => {
    if (argv[0] === 'status' || argv[0] === 'cancel') return structuredClone(jobs.get(argv[1]));
    if (argv[0] === 'list') return { jobs: [...jobs.values()].filter(j => !argv.includes('running') || j.status === 'running'), total: jobs.size, eof: true };
    throw new Error(`Unexpected runner call: ${argv}`);
  });
  return { root, repo, stateDir, git, owner, conv, key, registry, slotFile, tools, jobs, effects, exec: { agent },
    slots: () => Object.values(JSON.parse(readFileSync(slotFile, 'utf8')).slots),
    saved: () => JSON.parse(readFileSync(registry, 'utf8'))[key] };
}

async function stuckSlot(f, { verify = false, confirmed = true, dirty = false } = {}) {
  const slot = await acquireJobWorktree({ repo: f.repo, root: path.join(f.root, 'wts'), convBranch: f.conv.branch,
    baseCommit: f.git('rev-parse', 'HEAD'), jobBranch: 'job/d104e7fe/1', existingSlots: [], ownerStateDir: f.stateDir });
  const jobId = '20261210-120000-abc123';
  const row = { ...slot, repo: f.repo, owner: 'slot-owner', session_owner: f.owner, conv_branch: f.conv.branch,
    input_isolation_version: 1, copy_paths: slot.copyPaths, copy_baselines: slot.copyBaselines,
    conv_path: f.conv.path, status: verify ? 'verifying' : 'in_use', job_id: verify ? 'source' : jobId,
    verify_job_ids: verify ? [jobId] : [] };
  writeFileSync(f.slotFile, JSON.stringify({ slots: { [`${pathKey(resolveRealPath(f.repo))}::${slot.slot_id}`]: row } }));
  if (dirty) for (let n = 0; n < 8; n++) writeFileSync(path.join(slot.path, `output-${n}.txt`), `产出 ${n}\n`);
  f.jobs.set(jobId, { job_id: jobId, status: 'failed', execution_status: 'failed', error_kind: 'process_cleanup_failed',
    cleanup_confirmed_at: confirmed ? 1796860800 : undefined, cleanup_method: confirmed ? 'agy_job_object_and_process_tree' : undefined,
    cleanup_diagnostic: confirmed ? undefined : 'PermissionError: Access denied',
    cwd: slot.path, sandbox: verify ? 'read-only' : 'workspace-write',
    context: { owner: f.owner, write: !verify, acceptance: ['done'], ...(verify ? { verification_of: 'source' } : {}),
      routing: { worktree_job_id: row.owner, worktree_repo: f.repo, worktree_conv_branch: f.conv.branch } } });
  return { slot, jobId };
}

test('confirmed cleanup retains a failed writer and all eight uncommitted outputs, including the next receipt', async t => {
  const f = await fixture(t);
  const { slot, jobId } = await stuckSlot(f, { dirty: true });
  for (let i = 0; i < 2; i++) {
    const result = await f.tools.get('codex_status').execute({ job_id: jobId }, f.exec);
    assert.equal(f.slots()[0].status, 'retained');
    assert.equal(f.slots()[0].retained_reason, 'dirty');
    assert.equal(result.execution_status, 'failed');
    assert.equal(result.error_kind, 'process_cleanup_failed');
    assert.match(result.next, /保留[\s\S]*收尾/);
    for (let n = 0; n < 8; n++) assert.equal(readFileSync(path.join(slot.path, `output-${n}.txt`), 'utf8'), `产出 ${n}\n`);
  }
});

test('confirmed cleanup releases a clean verification slot', async t => {
  const f = await fixture(t);
  const { jobId } = await stuckSlot(f, { verify: true });
  await f.tools.get('codex_status').execute({ job_id: jobId }, f.exec);
  assert.equal(f.slots()[0].status, 'idle');
  assert.deepEqual(f.slots()[0].verify_job_ids, []);
});

test('unconfirmed cleanup leaves slot and outputs untouched and returns the diagnostic', async t => {
  const f = await fixture(t);
  const { slot, jobId } = await stuckSlot(f, { dirty: true, confirmed: false });
  const before = readFileSync(f.slotFile, 'utf8');
  const result = await f.tools.get('codex_status').execute({ job_id: jobId }, f.exec);
  assert.equal(readFileSync(f.slotFile, 'utf8'), before);
  assert.match(result.cleanup_diagnostic, /PermissionError/);
  for (let n = 0; n < 8; n++) assert.equal(readFileSync(path.join(slot.path, `output-${n}.txt`), 'utf8'), `产出 ${n}\n`);
});

test('cleanup_pending takes precedence over a confirmation timestamp', async t => {
  const f = await fixture(t);
  const { jobId } = await stuckSlot(f, { dirty: true });
  f.jobs.get(jobId).cleanup_pending = true;
  await f.tools.get('codex_status').execute({ job_id: jobId }, f.exec);
  assert.equal(f.slots()[0].status, 'in_use');
});

test('cancel also settles a cleanup-confirmed failure without reporting cancellation as unconfirmed', async t => {
  const f = await fixture(t);
  const { jobId } = await stuckSlot(f, { dirty: true });
  const result = await f.tools.get('codex_cancel').execute({ job_id: jobId }, f.exec);
  assert.equal(f.slots()[0].status, 'retained');
  assert.equal(result.error_kind, 'process_cleanup_failed');
  assert.doesNotMatch(result.next, /取消未确认/);
  assert.match(result.next, /保留[\s\S]*收尾/);
});

test('R1 repeated slot blockers keep a short reason until the count or ownership changes', async () => {
  const { slotBlockerMessage } = await import('./worktree.mjs');
  const slot = { slot_id: 'S1', status: 'retained', retained_reason: 'dirty', path: '/tmp/project', retained_detail: { count: 17 } };
  const recent = new Map();
  const line = (owner, delivered = true) => slotBlockerMessage([slot], {
    owner, repo: '/tmp/repo', intentId: 'I1', intentBranch: 'intent/1', baseBranch: 'main', verifyPaused: true, recent, delivered,
  });
  assert.match(line('first', false), /codex_run/);
  const initial = line('first');
  assert.match(initial, /17 个文件.*codex_run.*codex_review/);
  assert.doesNotMatch(initial, /核验通过/);
  assert.match(line('first'), /仍有.*S1.*暂不合并/);
  assert.doesNotMatch(line('first'), /codex_run/);
  assert.match(line('other'), /codex_run/);
  slot.retained_detail.count = 3;
  assert.match(line('first'), /3 个文件.*codex_run/);
});

test('R1 retained dirty count changes even with the same ten sample files', async () => {
  const { retainedFilesChanged } = await import('./worktree.mjs');
  const files = Array.from({ length: 10 }, (_, index) => `document-${index}.md`);
  const slot = { retained_reason: 'dirty', retained_detail: { files, count: 1943 } };
  assert.equal(retainedFilesChanged(slot, { reason: 'dirty', files, count: 1915 }), true);
  assert.equal(retainedFilesChanged(slot, { reason: 'dirty', files, count: 1943 }), false);
  assert.equal(retainedFilesChanged(slot, { reason: 'dirty', files: [...files.slice(1), 'added'], count: 1943 }), true);
  assert.equal(retainedFilesChanged(slot, { reason: 'unavailable' }), false);
});

test('periodic reconciliation settles cleanup-confirmed jobs, and the owner sees retained output next status', async t => {
  const f = await fixture(t);
  const { jobId } = await stuckSlot(f, { dirty: true });
  const original = globalThis.setInterval;
  let reconcile;
  globalThis.setInterval = (fn, ms) => {
    if (ms === 120000) reconcile = fn;
    return { unref() {} };
  };
  try { for (const effect of f.effects) effect(); }
  finally { globalThis.setInterval = original; }
  assert.ok(reconcile, 'periodic reconciliation is registered');
  const terminal = new Promise((resolve, reject) => {
    let expired = false;
    const timeout = setTimeout(() => { expired = true; reject(new Error('reconciliation did not settle')); }, 10000);
    const check = () => {
      if (expired) return;
      if (f.slots()[0].status === 'retained') { clearTimeout(timeout); resolve(); }
      else if (!expired) setTimeout(check, 30);
    };
    check();
  });
  reconcile();
  await terminal;
  const result = await f.tools.get('codex_status').execute({ job_id: jobId }, f.exec);
  assert.match(result.next, /保留[\s\S]*收尾/);
});

for (const unique of [false, true]) test(`missing directory and registration: unique commits=${unique}`, async t => {
  const f = await fixture(t);
  if (unique) {
    writeFileSync(path.join(f.conv.path, 'unique.txt'), 'keep');
    f.git('-C', f.conv.path, 'add', '.'); f.git('-C', f.conv.path, 'commit', '-qm', 'unique');
  }
  const head = f.git('rev-parse', f.conv.branch);
  f.git('worktree', 'remove', f.conv.path);
  const result = await f.tools.get('codex_worktree').execute({ action: 'close' }, f.exec);
  assert.equal(result.worktrees[0].status, unique ? 'blocked' : 'closed');
  assert.equal(result.worktrees[0].reason, unique ? 'not_merged' : 'worktree_missing');
  assert.equal(f.saved().status, unique ? 'open' : 'closed');
  if (!unique) assert.equal(f.saved().reason, 'worktree_missing');
  assert.equal(f.git('rev-parse', f.conv.branch), head, 'conversation branch is preserved');
});

for (const blocker of ['running', 'slot', 'registered', 'invalid-slot-registry', 'flattened-running']) test(`missing worktree refuses close with ${blocker}`, async t => {
  const f = await fixture(t);
  if (blocker === 'slot') await stuckSlot(f);
  if (blocker === 'running') f.jobs.set('active', { job_id: 'active', status: 'running', context: { owner: f.owner }, cwd: f.conv.path });
  if (blocker === 'invalid-slot-registry') writeFileSync(f.slotFile, '{broken');
  if (blocker === 'flattened-running') f.jobs.set('active', { job_id: 'active', status: 'running',
    context: { owner: 'other', worktree_conv_branch: f.conv.branch, worktree_repo: f.repo }, cwd: f.repo });
  if (blocker === 'registered') rmSync(f.conv.path, { recursive: true, force: true });
  else f.git('worktree', 'remove', f.conv.path);
  const result = await f.tools.get('codex_worktree').execute({ action: 'close' }, f.exec);
  assert.equal(result.worktrees[0].status, 'blocked');
  assert.equal(f.saved().status, 'open');
});

test('a confirmed historical cleanup failure does not block closing a missing worktree', async t => {
  const f = await fixture(t);
  f.jobs.set('old', { job_id: 'old', status: 'failed', execution_status: 'failed', error_kind: 'process_cleanup_failed',
    cleanup_pending: false, cleanup_confirmed_at: 1796860800, context: { owner: f.owner }, cwd: f.conv.path });
  f.git('worktree', 'remove', f.conv.path);
  const result = await f.tools.get('codex_worktree').execute({ action: 'close' }, f.exec);
  assert.equal(result.worktrees[0].status, 'closed');
  assert.equal(f.saved().reason, 'worktree_missing');
});

for (const state of [
  { status: 'failed', execution_status: 'unknown', error_kind: 'invalid_record' },
  { status: 'failed', execution_status: 'failed', error_kind: 'process_cleanup_failed', cleanup_pending: true },
]) test(`missing worktree refuses close when ${state.error_kind} has no ownership`, async t => {
  const f = await fixture(t);
  f.jobs.set('broken', { job_id: 'broken', ...state, context: null, cwd: null });
  f.git('worktree', 'remove', f.conv.path);
  const result = await f.tools.get('codex_worktree').execute({ action: 'close' }, f.exec);
  assert.equal(result.worktrees[0].status, 'blocked');
  assert.equal(result.worktrees[0].reason, 'jobs_unknown');
  assert.match(result.worktrees[0].message, /broken/);
  assert.equal(f.saved().status, 'open');
});

for (const [source, ownership] of [
  ['owner', () => ({ context: { owner: 'other-session' } })],
  ['cwd', f => ({ cwd: f.repo })],
  ['routing', f => ({ context: { routing: { worktree_repo: f.repo, worktree_conv_branch: 'conv/other-session' } } })],
  ['flattened routing', f => ({ context: { worktree_repo: f.repo, worktree_conv_branch: 'conv/other-session' } })],
]) test(`missing worktree can close when an invalid record belongs elsewhere by ${source}`, async t => {
  const f = await fixture(t);
  f.jobs.set('other', { job_id: 'other', status: 'failed', execution_status: 'unknown', error_kind: 'invalid_record',
    context: null, cwd: null, ...ownership(f) });
  f.git('worktree', 'remove', f.conv.path);
  const result = await f.tools.get('codex_worktree').execute({ action: 'close' }, f.exec);
  assert.equal(result.worktrees[0].status, 'closed');
  assert.equal(f.saved().reason, 'worktree_missing');
});
