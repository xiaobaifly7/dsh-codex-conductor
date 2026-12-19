import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createMergeHealthStore } from './purpose.mjs';
import { apply } from './index.mjs';

function makeTempDir(prefix) {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

function initGitRepo(dir) {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'core.autocrlf', 'false'], { cwd: dir, stdio: 'ignore' });
  writeFileSync(path.join(dir, 'app.txt'), 'v1\n');
  execFileSync('git', ['add', 'app.txt'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
}

test('0.9.298: retryableConversationEntries excludes manual-intervention blocked reasons', (t) => {
  const stateDir = makeTempDir('conductor-298-conv-');
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const store = createMergeHealthStore(stateDir);
  const repo = path.join(stateDir, 'repo');

  const nonRetryable = ['worktree_dirty', 'unexpected_deletions', 'junction_restore_failed'];
  for (const [idx, reason] of nonRetryable.entries()) {
    store.recordConversationMerge(`session-nr-${idx}`, { repo, branch: `conv/nr${idx}`, base_branch: 'main' }, {
      status: 'blocked',
      reason,
      files: ['a.md'],
      count: 1,
    });
  }
  const retryable = ['staged_changes', 'checkout_dirty_overlap', 'main_merging', 'target_not_checked_out'];
  for (const [idx, reason] of retryable.entries()) {
    store.recordConversationMerge(`session-r-${idx}`, { repo, branch: `conv/r${idx}`, base_branch: 'main' }, {
      status: 'blocked',
      reason,
      files: ['b.md'],
      count: 1,
    });
  }
  store.recordConversationMerge('session-err', { repo, branch: 'conv/err', base_branch: 'main' }, {
    status: 'error',
    message: 'transient lock',
  });

  const entries = store.retryableConversationEntries([repo]);
  const reasons = entries.map((e) => `${e.status}:${e.reason}`).sort();
  assert.deepEqual(reasons, [
    'blocked:checkout_dirty_overlap',
    'blocked:main_merging',
    'blocked:staged_changes',
    'blocked:target_not_checked_out',
    'error:merge_error',
  ]);
});

test('0.9.298: retryableIntentEntries excludes audit/manual blocked reasons while keeping transient ones', (t) => {
  const stateDir = makeTempDir('conductor-298-intent-');
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const store = createMergeHealthStore(stateDir);
  const repo = path.join(stateDir, 'repo');

  const nonRetryable = [
    'auto_resolve_exhausted',
    'auto_resolve_credential_blocked',
    'auto_resolve_contradictory_intents',
    'auto_resolve_contradictory_jobs',
    'user_required',
    'unverified_commits',
    'unattributed_commits',
    'audit_failed',
    'unexpected_deletions',
  ];
  for (const [idx, reason] of nonRetryable.entries()) {
    store.recordIntentMerge('session-1', { repo, base_branch: 'main' }, `I${idx + 1}`, `intent/s1/I${idx + 1}`, {
      status: 'blocked',
      reason,
      files: ['x.txt'],
      count: 1,
    });
  }
  const retryable = ['staged_changes', 'checkout_dirty_overlap', 'main_merging', 'target_not_checked_out', 'audit_git_error'];
  for (const [idx, reason] of retryable.entries()) {
    store.recordIntentMerge('session-1', { repo, base_branch: 'main' }, `I${idx + 20}`, `intent/s1/I${idx + 20}`, {
      status: 'blocked',
      reason,
      files: ['y.txt'],
      count: 1,
    });
  }

  const entries = store.retryableIntentEntries([repo]);
  const reasons = entries.map((e) => e.reason).sort();
  assert.deepEqual(reasons, [
    'audit_git_error',
    'checkout_dirty_overlap',
    'main_merging',
    'staged_changes',
    'target_not_checked_out',
  ]);
});

test('0.9.298: recordConversationMerge and recordIntentMerge skip disk write when unchanged', async (t) => {
  const stateDir = makeTempDir('conductor-298-noop-');
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const store = createMergeHealthStore(stateDir);
  const repo = path.join(stateDir, 'repo');
  const file = path.join(stateDir, 'merge-health.json');

  const firstConv = store.recordConversationMerge('session-1', { repo, branch: 'conv/1', base_branch: 'main' }, {
    status: 'blocked',
    reason: 'checkout_dirty_overlap',
    files: ['app.txt'],
    count: 1,
  }, 'same message');
  const mtime1 = statSync(file).mtimeMs;
  await new Promise((r) => setTimeout(r, 30));

  const secondConv = store.recordConversationMerge('session-1', { repo, branch: 'conv/1', base_branch: 'main' }, {
    status: 'blocked',
    reason: 'checkout_dirty_overlap',
    files: ['app.txt'],
    count: 1,
  }, 'same message');
  assert.equal(secondConv.updatedAt, firstConv.updatedAt, 'unchanged conversation merge must keep updatedAt');
  assert.equal(statSync(file).mtimeMs, mtime1, 'unchanged conversation merge must not rewrite merge-health.json');

  // Changing files must write
  await new Promise((r) => setTimeout(r, 30));
  const thirdConv = store.recordConversationMerge('session-1', { repo, branch: 'conv/1', base_branch: 'main' }, {
    status: 'blocked',
    reason: 'checkout_dirty_overlap',
    files: ['app.txt', 'other.txt'],
    count: 2,
  }, 'changed message');
  assert.notEqual(thirdConv.updatedAt, firstConv.updatedAt);
  assert.equal(thirdConv.count, 2);

  // Same check for recordIntentMerge
  const firstIntent = store.recordIntentMerge('session-1', { repo, base_branch: 'main' }, 'I1', 'intent/1/I1', {
    status: 'blocked',
    reason: 'staged_changes',
    files: ['a.txt'],
    count: 1,
  }, 'intent blocked');
  const mtime2 = statSync(file).mtimeMs;
  await new Promise((r) => setTimeout(r, 30));
  const secondIntent = store.recordIntentMerge('session-1', { repo, base_branch: 'main' }, 'I1', 'intent/1/I1', {
    status: 'blocked',
    reason: 'staged_changes',
    files: ['a.txt'],
    count: 1,
  }, 'intent blocked');
  assert.equal(secondIntent.updatedAt, firstIntent.updatedAt, 'unchanged intent merge must keep updatedAt');
  assert.equal(statSync(file).mtimeMs, mtime2, 'unchanged intent merge must not rewrite merge-health.json');

  // 0.9.305: syncJobSlot also skips disk write when unchanged
  const slot = {
    repo,
    slot_id: '_j/50',
    status: 'merge_blocked',
    retained_reason: 'job_dirty',
    retained_detail: { files: ['evidence/a.txt'], count: 35 },
    intent_id: 'I13',
    intent_branch: 'intent/s1/I13',
    job_id: '20261218-212125-2e3f9c',
  };
  const firstSlot = store.syncJobSlot(slot, 'session-1');
  const mtime3 = statSync(file).mtimeMs;
  await new Promise((r) => setTimeout(r, 30));
  const secondSlot = store.syncJobSlot({ ...slot, updated_at: new Date().toISOString() }, 'session-1');
  assert.equal(secondSlot.updatedAt, firstSlot.updatedAt, 'unchanged syncJobSlot must keep updatedAt');
  assert.equal(statSync(file).mtimeMs, mtime3, 'unchanged syncJobSlot must not rewrite merge-health.json');

  await new Promise((r) => setTimeout(r, 30));
  const thirdSlot = store.syncJobSlot({ ...slot, retained_detail: { files: ['evidence/a.txt', 'evidence/b.txt'], count: 36 } }, 'session-1');
  assert.equal(thirdSlot.count, 36);
  assert.notEqual(thirdSlot.updatedAt, firstSlot.updatedAt);
});

test('0.9.298: periodic reconcile does not poll worktree_dirty or churn disk on unchanged blocked retry', async (t) => {
  const root = makeTempDir('conductor-298-e2e-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  const wtRoot = path.join(root, 'worktrees');
  const stateDir = path.join(root, 'state');
  initGitRepo(repo);

  const wtPath = path.join(wtRoot, 'conv1');
  mkdirSync(wtRoot, { recursive: true });
  execFileSync('git', ['worktree', 'add', '-b', 'conv/conv1', wtPath, 'main'], { cwd: repo, stdio: 'ignore' });
  writeFileSync(path.join(wtPath, 'app.txt'), 'v2 from worktree\n');
  execFileSync('git', ['add', 'app.txt'], { cwd: wtPath, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'worktree commit'], { cwd: wtPath, stdio: 'ignore' });
  const worktreeCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: wtPath, encoding: 'utf8' }).trim();

  // Case A: leave untracked file in worktree to trigger worktree_dirty
  writeFileSync(path.join(wtPath, 'leftover.md'), 'dirty\n');

  mkdirSync(stateDir, { recursive: true });
  const wtKey = `session-conv1::${repo.toLowerCase().replace(/\\/g, '/')}`;
  writeFileSync(path.join(stateDir, 'session-worktrees.json'), JSON.stringify({
    [wtKey]: {
      status: 'open',
      repo,
      path: wtPath,
      branch: 'conv/conv1',
      base_branch: 'main',
      links: [],
    },
  }));

  const tools = new Map();
  const intervals = [];
  const ctx = {
    tools: {
      register: (def) => { tools.set(def.name, def); return () => tools.delete(def.name); },
      guard: () => () => {},
    },
    on: () => () => {},
    effect: (fn) => { const d = fn(); return () => d?.(); },
    inject: () => () => {},
    logger: { info: () => {}, warn: () => {} },
    get: (name) => {
      if (name === 'sessions') return new Map([['session-conv1', { header: { id: 'session-conv1', cwd: repo } }]]);
      return undefined;
    },
  };

  let runnerCalls = 0;
  const origSetInterval = globalThis.setInterval;
  const origClearInterval = globalThis.clearInterval;
  globalThis.setInterval = (fn, ms) => { intervals.push({ fn, ms }); return { unref: () => {} }; };
  globalThis.clearInterval = () => {};
  try {
    apply(ctx, {
      stateDir,
      workspaces: [repo],
      worktree: { repos: [repo], root: wtRoot, perJob: false },
    }, async () => {
      runnerCalls += 1;
      return {
        total: 1,
        next_offset: null,
        jobs: [{
          job_id: 'j-298',
          status: 'completed',
          cwd: wtPath,
          scope: ['app.txt'],
          verification_status: 'verified',
          worktree_commit: worktreeCommit,
          context: { owner: 'session-conv1', write: true, worktree_repo: repo, worktree_path: wtPath, worktree_branch: 'conv/conv1' },
        }],
      };
    });
  } finally {
    globalThis.setInterval = origSetInterval;
    globalThis.clearInterval = origClearInterval;
  }

  const wtTool = tools.get('codex_worktree');
  const resDirty = await wtTool.execute({ action: 'merge' }, { agent: { id: 'session-conv1' } });
  assert.equal(resDirty.worktrees[0].status, 'blocked');
  assert.equal(resDirty.worktrees[0].reason, 'worktree_dirty');

  const mhFile = path.join(stateDir, 'merge-health.json');
  const wtFile = path.join(stateDir, 'session-worktrees.json');
  const mhMtimeDirty = statSync(mhFile).mtimeMs;
  const wtMtimeDirty = statSync(wtFile).mtimeMs;
  const callsBeforeDirtyTick = runnerCalls;

  const reconcileTimer = intervals.find((i) => i.ms >= 60_000);
  assert.ok(reconcileTimer, 'periodic reconcile timer should be registered');
  await new Promise((r) => setTimeout(r, 30));
  reconcileTimer.fn();
  await new Promise((r) => setTimeout(r, 150));

  assert.equal(runnerCalls, callsBeforeDirtyTick, 'worktree_dirty must not be polled by periodic reconcile');
  assert.equal(statSync(mhFile).mtimeMs, mhMtimeDirty, 'merge-health.json must not be rewritten for worktree_dirty');
  assert.equal(statSync(wtFile).mtimeMs, wtMtimeDirty, 'session-worktrees.json must not be rewritten for worktree_dirty');

  // Case B: remove worktree dirty file, dirty main checkout instead -> checkout_dirty_overlap IS retried,
  // but while unchanged it must NOT rewrite session-worktrees.json or merge-health.json.
  rmSync(path.join(wtPath, 'leftover.md'));
  writeFileSync(path.join(repo, 'app.txt'), 'main dirty edit\n');
  const resOverlap = await wtTool.execute({ action: 'merge' }, { agent: { id: 'session-conv1' } });
  assert.equal(resOverlap.worktrees[0].status, 'blocked');
  assert.equal(resOverlap.worktrees[0].reason, 'checkout_dirty_overlap');

  const mhMtimeOverlap = statSync(mhFile).mtimeMs;
  const wtMtimeOverlap = statSync(wtFile).mtimeMs;
  const callsBeforeOverlapTick = runnerCalls;

  await new Promise((r) => setTimeout(r, 30));
  for (let i = 0; i < 60 && runnerCalls === callsBeforeOverlapTick; i++) {
    if (i % 5 === 0) reconcileTimer.fn();
    await new Promise((r) => setTimeout(r, 50));
  }
  await new Promise((r) => setTimeout(r, 300));

  assert.ok(runnerCalls > callsBeforeOverlapTick, 'checkout_dirty_overlap must still be retried by periodic reconcile');
  assert.equal(statSync(mhFile).mtimeMs, mhMtimeOverlap, 'unchanged checkout_dirty_overlap retry must not rewrite merge-health.json');
  assert.equal(statSync(wtFile).mtimeMs, wtMtimeOverlap, 'unchanged checkout_dirty_overlap retry must not rewrite session-worktrees.json');

  // Once main checkout is cleaned, next reconcile tick still auto-merges and clears merge-health.json.
  // Under heavy CI load Case B's reconcileJobSlots pass can still hold reconcileInFlight beyond the settle
  // sleep, causing a single reconcileTimer.fn() tick to be skipped; retry checkout if index.lock is busy
  // and re-tick periodically inside the wait loop (matching real setInterval) until merge-health clears.
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      execFileSync('git', ['checkout', '--', 'app.txt'], { cwd: repo, stdio: 'ignore' });
      break;
    } catch (error) {
      if (attempt === 4) throw error;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  let cleared = false;
  for (let i = 0; i < 200; i++) {
    if (i % 5 === 0) reconcileTimer.fn();
    const h = JSON.parse(readFileSync(mhFile, 'utf8'));
    if (Object.keys(h.entries).length === 0) { cleared = true; break; }
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(cleared, true, 'cleaned main checkout must auto-merge and clear merge-health.json');
  assert.equal(readFileSync(path.join(repo, 'app.txt'), 'utf8').trim(), 'v2 from worktree');
});
