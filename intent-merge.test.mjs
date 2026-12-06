import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { apply } from './index.mjs';
import { computeIntentState, buildSessionIntents } from './intent.mjs';
import {
  auditIntentCommits, ensureIntentBranch, intentBranchName, mergeIntentToMain, mergeJobToIntent, openWorktree, acquireJobWorktree,
} from './worktree.mjs';

const tmp = realpathSync(mkdtempSync(path.join(tmpdir(), 'conductor-intent-merge-test-')));
after(() => rmSync(tmp, { recursive: true, force: true }));

const git = (dir, ...args) =>
  execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' });
const gitOk = (dir, ...args) => {
  try {
    execFileSync('git', ['-C', dir, ...args], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
};
const commitAll = (dir, message) => {
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', message);
  return git(dir, 'rev-parse', 'HEAD').trim();
};

function createTempRepo(name, extraFiles = {}) {
  const base = path.join(tmp, name);
  const repo = path.join(base, 'repo');
  const stateDir = path.join(base, 'state');
  const wtRoot = path.join(base, 'wts');
  mkdirSync(path.join(repo, 'src'), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(path.join(repo, 'src', 'a.txt'), 'a-initial\n');
  writeFileSync(path.join(repo, 'src', 'b.txt'), 'b-initial\n');
  writeFileSync(path.join(repo, 'src', 'shared.txt'), 'line1-initial\nline2-initial\n');
  writeFileSync(path.join(repo, 'src', 'protected.txt'), 'do-not-delete\n');
  writeFileSync(path.join(repo, 'src', 'allowed.txt'), 'allowed-initial\n');
  for (const [rel, content] of Object.entries(extraFiles)) {
    const abs = path.join(repo, ...rel.split('/'));
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'core.autocrlf', 'false');
  commitAll(repo, 'base');
  return { base, repo, stateDir, wtRoot };
}

function userEvent(text, time = Date.now()) {
  return {
    type: 'user/message',
    time,
    data: {
      role: 'user',
      source: { kind: 'user', principal: { kind: 'owner' } },
      content: [{ type: 'text', text }],
    },
  };
}

/**
 * Full-fidelity plugin harness with an in-memory runner that actually commits in the assigned worktree slot
 * (mirroring codex_runner.py's commit_worktree subject format `<job_id>: <title>`) and supports codex_run,
 * codex_continue, codex_status, codex_review, codex_intent, and codex_worktree.
 */
function createPluginHarness({ repo, stateDir, wtRoot, sessionId, log, perJob = true }) {
  const tools = new Map();
  const jobs = new Map();
  const intervals = [];
  let seq = 0;

  // Map of job_id -> callback ({ job, cwd, commit }) or queued handler for next dispatched write job
  const pendingHandlers = [];

  const toListedJob = (j) => {
    const routing = j.context?.routing ?? {};
    const listedCtx = {
      owner: j.context?.owner,
      write: j.context?.write,
      task: j.context?.task,
      ...(j.context?.verification_of ? { verification_of: j.context.verification_of } : {}),
      ...(j.context?.fallback_of ? { fallback_of: j.context.fallback_of } : {}),
    };
    for (const key of [
      'speculative_on', 'concurrent_with', 'worktree_conv_branch', 'worktree_intent_branch',
      'worktree_lock_base', 'worktree_job_id', 'worktree_path', 'worktree_branch',
      'worktree_repo', 'worktree_lock_all', 'worktree_verify_owner', 'worktree_verify_slot', 'intent_id',
    ]) {
      if (routing[key]) listedCtx[key] = routing[key];
    }
    return { ...j, context: listedCtx };
  };

  const runner = async (_cfg, argv, opts = {}) => {
    const cmd = argv[0];
    if (cmd === 'start') {
      const payload = JSON.parse(opts.stdin || '{}');
      const cwdIdx = argv.indexOf('--cwd');
      const cwd = cwdIdx >= 0 ? argv[cwdIdx + 1] : (payload.cwd || repo);
      const jobId = `20261206-18000${++seq}-a0000${seq}`;
      const context = payload.context ?? {};
      const scope = payload.scope ?? [];
      const job = {
        job_id: jobId,
        cwd,
        scope,
        scope_paths: scope.map((p) => (path.isAbsolute(p) ? p : path.resolve(cwd, p))),
        task_options: payload.writable_roots ? { writable_roots: payload.writable_roots } : {},
        parent_job_id: context.continuation?.parent_job_id ?? context.routing?.parent_job_id ?? null,
        status: 'running',
        execution_status: 'running',
        verification_status: 'unreviewed',
        review_status: 'pending',
        report_status: 'ok',
        started_at: Math.floor(Date.now() / 1000) + seq,
        context,
        structured: {
          summary: 'done',
          criteria: (context.acceptance ?? ['c1']).map((c) => ({ criterion: c, status: 'met', evidence: 'ok' })),
        },
        report: {
          summary: 'done',
          criteria: (context.acceptance ?? ['c1']).map((c) => ({ criterion: c, status: 'met', evidence: 'ok' })),
          files_changed: [],
          deviations: [],
          unresolved: [],
          blockers: [],
        },
      };
      jobs.set(jobId, job);

      const handler = pendingHandlers.shift();
      if (handler) {
        await handler({ job, cwd, commit: (msg) => commitAll(cwd, msg ?? `${jobId}: ${(job.context?.task || 'task').slice(0, 60)}`) });
      }
      return { ...job, status: 'started', thread_id: `th-${jobId}` };
    }
    if (cmd === 'status' || cmd === 'wait') {
      const jobId = argv[1];
      const found = jobs.get(jobId);
      if (!found) return { status: 'failed', error_kind: 'unknown_job', job_id: jobId };
      return { ...found };
    }
    if (cmd === 'review') {
      const jobId = argv[1];
      const reviewPayload = JSON.parse(opts.stdin || '{}');
      const newStatus = reviewPayload.status || 'verified';
      const found = jobs.get(jobId);
      if (!found) return { status: 'failed', error_kind: 'unknown_job', job_id: jobId };
      found.verification_status = newStatus;
      found.review_status = newStatus;
      return { ...found, appended: true };
    }
    if (cmd === 'list') {
      const ownerIdx = argv.indexOf('--owner');
      const owner = ownerIdx >= 0 ? argv[ownerIdx + 1] : null;
      const statusIdx = argv.indexOf('--status');
      const statusFilter = statusIdx >= 0 ? argv[statusIdx + 1] : null;
      const list = [...jobs.values()].filter((j) =>
        (!owner || j.context?.owner === owner) &&
        (!statusFilter || (j.execution_status ?? j.status) === statusFilter));
      return { status: 'completed', jobs: list.map(toListedJob), total: list.length, next_offset: null, eof: true };
    }
    if (cmd === 'events') return { status: 'completed', events: [] };
    return { status: 'completed', jobs: [], total: 0, next_offset: null, eof: true };
  };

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
      if (name === 'sessions') return new Map([[sessionId, { header: { id: sessionId, cwd: repo } }]]);
      return undefined;
    },
  };

  const origSetInterval = globalThis.setInterval;
  const origClearInterval = globalThis.clearInterval;
  globalThis.setInterval = (fn, ms) => {
    intervals.push({ fn, ms });
    return { unref: () => {} };
  };
  globalThis.clearInterval = () => {};
  try {
    apply(ctx, {
      stateDir,
      workspaces: [repo],
      worktree: { repos: [repo], root: wtRoot, perJob },
      closeoutGuard: false,
      autoVerify: 'off',
      taskBriefGuard: 'off',
      reviewEvidenceGuard: 'off',
      convergenceGuard: false,
      historicalGapReview: false,
    }, runner);
  } finally {
    globalThis.setInterval = origSetInterval;
    globalThis.clearInterval = origClearInterval;
  }

  const exec = { agent: { id: sessionId, session: { header: { id: sessionId, cwd: repo }, log } } };

  const runAndCompleteWrite = async (runArgs, editFn) => {
    pendingHandlers.push(async ({ job, cwd, commit }) => {
      if (editFn) await editFn({ job, cwd });
      const sha = commit();
      job.worktree_commit = sha;
      job.status = 'completed';
      job.execution_status = 'completed';
    });
    const started = await tools.get('codex_run').execute({
      write: true,
      cwd: repo,
      acceptance: ['改动准确生效并已提交'],
      ...runArgs,
    }, exec);
    const settled = await tools.get('codex_status').execute({ job_id: started.job_id, wait_seconds: 0 }, exec);
    return { jobId: started.job_id, job: jobs.get(started.job_id), started, settled };
  };

  const reviewJob = async (jobId, status = 'verified', notes = 'checked') => {
    const criterionStatus = status === 'needs_changes' ? 'not_met' : 'met';
    return tools.get('codex_review').execute({
      job_id: jobId,
      status,
      notes,
      criteria: [{ index: 1, status: criterionStatus, evidence: notes }],
    }, exec);
  };

  return {
    tools,
    jobs,
    exec,
    intervals,
    pendingHandlers,
    runAndCompleteWrite,
    reviewJob,
    readMergeHealth: () => {
      const f = path.join(stateDir, 'merge-health.json');
      return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : { entries: {} };
    },
    readJobWorktrees: () => {
      const f = path.join(stateDir, 'job-worktrees.json');
      return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : { slots: {} };
    },
  };
}

test('intent-merge #1: intent A verified auto-merges into main while intent B is needs_changes; main excludes B until B is fixed and verified', async () => {
  const { repo, stateDir, wtRoot } = createTempRepo('case1-isolation');
  const sessionId = 'session-aaaa1111-case1';
  const log = [userEvent('先改造功能A，同时顺便调整功能B')];
  const h = createPluginHarness({ repo, stateDir, wtRoot, sessionId, log, perJob: true });

  const openA = await h.tools.get('codex_intent').execute({ action: 'open', quote: '先改造功能A', tag: '改造功能A' }, h.exec);
  const openB = await h.tools.get('codex_intent').execute({ action: 'open', quote: '调整功能B', tag: '调整功能B' }, h.exec);
  assert.equal(openA.intent.id, 'I1');
  assert.equal(openB.intent.id, 'I2');

  // Dispatch write job for A and write job for B
  const jobA = await h.runAndCompleteWrite({
    intent_id: 'I1',
    task: '更新 src/a.txt 完成功能A改造',
    scope: ['src/a.txt'],
  }, ({ cwd }) => {
    writeFileSync(path.join(cwd, 'src', 'a.txt'), 'a-from-intent-I1\n');
  });
  const jobB = await h.runAndCompleteWrite({
    intent_id: 'I2',
    task: '更新 src/b.txt 完成功能B初版',
    scope: ['src/b.txt'],
  }, ({ cwd }) => {
    writeFileSync(path.join(cwd, 'src', 'b.txt'), 'b-buggy-from-intent-I2\n');
  });

  // Both cut from their own intent branches, NOT conv/<tag>
  assert.equal(jobA.job.context.routing.worktree_intent_branch, 'intent/aaaa1111/I1');
  assert.equal(jobB.job.context.routing.worktree_intent_branch, 'intent/aaaa1111/I2');
  assert.equal(gitOk(repo, 'rev-parse', '--verify', '--quiet', 'refs/heads/intent/aaaa1111/I1'), true);
  assert.equal(gitOk(repo, 'rev-parse', '--verify', '--quiet', 'refs/heads/intent/aaaa1111/I2'), true);
  assert.equal(Number(git(repo, 'rev-list', '--count', 'main..conv/aaaa1111').trim()), 0, 'conv/<tag> must stay untouched');

  // Mark B as needs_changes first
  await h.reviewJob(jobB.jobId, 'needs_changes', 'B has a bug');
  assert.equal(readFileSync(path.join(repo, 'src', 'b.txt'), 'utf8'), 'b-initial\n');

  // Now mark A as verified -> A MUST auto-merge into main despite B being needs_changes!
  const revA = await h.reviewJob(jobA.jobId, 'verified', 'A verified cleanly');
  assert.match(revA.next, /自动合并回/);
  assert.equal(readFileSync(path.join(repo, 'src', 'a.txt'), 'utf8'), 'a-from-intent-I1\n', 'main must contain A');
  assert.equal(readFileSync(path.join(repo, 'src', 'b.txt'), 'utf8'), 'b-initial\n', 'main must NOT contain B');
  assert.equal(gitOk(repo, 'rev-parse', '--verify', '--quiet', 'refs/heads/intent/aaaa1111/I1'), false, 'merged intent branch I1 must be deleted');
  assert.equal(gitOk(repo, 'rev-parse', '--verify', '--quiet', 'refs/heads/intent/aaaa1111/I2'), true, 'unmerged intent branch I2 must remain');

  const listMid = await h.tools.get('codex_intent').execute({ action: 'list' }, h.exec);
  const stateMapMid = Object.fromEntries(listMid.intents.map((i) => [i.id, i.state]));
  assert.equal(stateMapMid.I1, 'done');
  assert.equal(stateMapMid.I2, 'reworking');

  // Fix B via a second write job on I2, verify fix, and close earlier B job as accepted_deviations
  const jobB2 = await h.runAndCompleteWrite({
    intent_id: 'I2',
    task: '修复 src/b.txt 完成功能B最终版',
    scope: ['src/b.txt'],
  }, ({ cwd }) => {
    // Must see prior intent/aaaa1111/I2 commit
    assert.equal(readFileSync(path.join(cwd, 'src', 'b.txt'), 'utf8'), 'b-buggy-from-intent-I2\n');
    writeFileSync(path.join(cwd, 'src', 'b.txt'), 'b-fixed-from-intent-I2\n');
  });
  await h.reviewJob(jobB2.jobId, 'verified', 'B2 fix verified');
  // Still gated because earlier jobB is needs_changes
  assert.equal(readFileSync(path.join(repo, 'src', 'b.txt'), 'utf8'), 'b-initial\n');

  const revBClose = await h.reviewJob(jobB.jobId, 'accepted_deviations', `已由 ${jobB2.jobId} 修正并核验通过`);
  assert.match(revBClose.next, /自动合并回/);
  assert.equal(readFileSync(path.join(repo, 'src', 'b.txt'), 'utf8'), 'b-fixed-from-intent-I2\n', 'main now contains fixed B');
  assert.equal(readFileSync(path.join(repo, 'src', 'a.txt'), 'utf8'), 'a-from-intent-I1\n', 'main still contains A');
  assert.equal(gitOk(repo, 'rev-parse', '--verify', '--quiet', 'refs/heads/intent/aaaa1111/I2'), false, 'merged intent branch I2 must be deleted');

  const listEnd = await h.tools.get('codex_intent').execute({ action: 'list' }, h.exec);
  assert.deepEqual(listEnd.intents.map((i) => [i.id, i.state]), [['I1', 'done'], ['I2', 'done']]);
});

test('intent-merge #2: commit audit hard gate blocks unverified commit, unattributed commit (missing job_id), out-of-scope deletion commit, and forged merge commit; main stays unchanged', async () => {
  const { repo, stateDir, wtRoot } = createTempRepo('case2-audit');
  const sessionId = 'session-bbbb2222-case2';
  const log = [userEvent('做目的1、做目的2、做目的3')];
  const h = createPluginHarness({ repo, stateDir, wtRoot, sessionId, log, perJob: true });

  await h.tools.get('codex_intent').execute({ action: 'open', quote: '做目的1', tag: '目的1' }, h.exec);
  await h.tools.get('codex_intent').execute({ action: 'open', quote: '做目的2', tag: '目的2' }, h.exec);
  await h.tools.get('codex_intent').execute({ action: 'open', quote: '做目的3', tag: '目的3' }, h.exec);

  const initialMainHead = git(repo, 'rev-parse', 'main').trim();

  // Helper to inject an extra commit directly onto an intent branch via a detached temp worktree
  const injectCommitOnBranch = (branch, subject, mutateFn) => {
    const tmpWt = path.join(tmp, `inject-${branch.replace(/[^a-z0-9]/gi, '_')}-${Date.now()}`);
    git(repo, 'worktree', 'add', '--detach', tmpWt, branch);
    try {
      mutateFn(tmpWt);
      const sha = commitAll(tmpWt, subject);
      const oldSha = git(repo, 'rev-parse', `refs/heads/${branch}`).trim();
      git(repo, 'update-ref', `refs/heads/${branch}`, sha, oldSha);
      return sha;
    } finally {
      git(repo, 'worktree', 'remove', tmpWt);
    }
  };

  // --- Sub-case 2a: Unverified commit (from another unreviewed job) mixed into I1's branch ---
  const jobI1 = await h.runAndCompleteWrite({
    intent_id: 'I1',
    task: '修改 src/a.txt',
    scope: ['src/a.txt'],
  }, ({ cwd }) => {
    writeFileSync(path.join(cwd, 'src', 'a.txt'), 'a-from-I1\n');
  });
  // Register an unreviewed job in the runner (simulating e.g. #202 risk-tier skipped or unrelated unreviewed job)
  const unrevJobId = '20261206-180999-unrev1';
  h.jobs.set(unrevJobId, {
    job_id: unrevJobId,
    cwd: repo,
    scope: ['src/a.txt'],
    status: 'completed',
    execution_status: 'completed',
    verification_status: 'unreviewed',
    context: { owner: sessionId, write: true, task: 'unreviewed sneak', routing: {} },
  });
  injectCommitOnBranch('intent/bbbb2222/I1', `${unrevJobId}: unreviewed sneak commit`, (dir) => {
    writeFileSync(path.join(dir, 'src', 'sneak-unrev.txt'), 'unreviewed!\n');
  });

  const revI1 = await h.reviewJob(jobI1.jobId, 'verified', 'I1 verified');
  assert.match(revI1.next, /提交审计未通过|未核验/);
  assert.equal(git(repo, 'rev-parse', 'main').trim(), initialMainHead, 'main must NOT advance on unverified commit');
  const health2a = Object.values(h.readMergeHealth().entries).find((e) => e.source === 'intent_merge' && e.intent_id === 'I1');
  assert.ok(health2a, 'merge-health must record per-intent block for I1');
  assert.equal(health2a.status, 'blocked');
  assert.equal(health2a.reason, 'unverified_commits');
  const list2a = await h.tools.get('codex_intent').execute({ action: 'list' }, h.exec);
  assert.equal(list2a.intents.find((i) => i.id === 'I1').state, 'blocked');

  // --- Sub-case 2b: Unattributed commit (no valid job_id) mixed into I2's branch ---
  const jobI2 = await h.runAndCompleteWrite({
    intent_id: 'I2',
    task: '修改 src/b.txt',
    scope: ['src/b.txt'],
  }, ({ cwd }) => {
    writeFileSync(path.join(cwd, 'src', 'b.txt'), 'b-from-I2\n');
  });
  injectCommitOnBranch('intent/bbbb2222/I2', 'manual untracked commit without job id', (dir) => {
    writeFileSync(path.join(dir, 'src', 'manual.txt'), 'orphan!\n');
  });

  const revI2 = await h.reviewJob(jobI2.jobId, 'verified', 'I2 verified');
  assert.match(revI2.next, /找不到归属|提交审计未通过/);
  assert.equal(git(repo, 'rev-parse', 'main').trim(), initialMainHead, 'main must NOT advance on unattributed commit');
  const health2b = Object.values(h.readMergeHealth().entries).find((e) => e.source === 'intent_merge' && e.intent_id === 'I2');
  assert.ok(health2b, 'merge-health must record per-intent block for I2');
  assert.equal(health2b.status, 'blocked');
  assert.equal(health2b.reason, 'unattributed_commits');
  const list2b = await h.tools.get('codex_intent').execute({ action: 'list' }, h.exec);
  assert.equal(list2b.intents.find((i) => i.id === 'I2').state, 'blocked');

  // --- Sub-case 2c: Out-of-scope deletion commit mixed into I3's branch ---
  const jobI3 = await h.runAndCompleteWrite({
    intent_id: 'I3',
    task: '只修改 src/allowed.txt',
    scope: ['src/allowed.txt'],
  }, ({ cwd }) => {
    writeFileSync(path.join(cwd, 'src', 'allowed.txt'), 'allowed-v2\n');
  });
  // Inject a commit attributed to jobI3 that deletes src/protected.txt (outside jobI3's scope!)
  injectCommitOnBranch('intent/bbbb2222/I3', `${jobI3.jobId}: accidental out-of-scope deletion`, (dir) => {
    rmSync(path.join(dir, 'src', 'protected.txt'));
  });

  const revI3 = await h.reviewJob(jobI3.jobId, 'verified', 'I3 verified');
  assert.match(revI3.next, /unexpected_deletions|超出 scope/);
  assert.equal(git(repo, 'rev-parse', 'main').trim(), initialMainHead, 'main must NOT advance on out-of-scope deletion');
  assert.equal(existsSync(path.join(repo, 'src', 'protected.txt')), true, 'protected file in main must remain intact');
  const health2c = Object.values(h.readMergeHealth().entries).find((e) => e.source === 'intent_merge' && e.intent_id === 'I3');
  assert.ok(health2c, 'merge-health must record per-intent block for I3');
  assert.equal(health2c.status, 'blocked');
  assert.equal(health2c.reason, 'unexpected_deletions');
  assert.deepEqual(health2c.files, ['src/protected.txt']);

  // --- Sub-case 2d: Conductor merge commit (legitimate 2-parent merge passes; forged merge commit with extra edit fails) ---
  const unitRepo = createTempRepo('case2d-conductor-merge').repo;
  const conv = await openWorktree({ repo: unitRepo, owner: 'session-cccc3333-0', maxUntracked: 10 });
  const ensured = await ensureIntentBranch({ repo: unitRepo, convBranch: conv.branch, intentId: 'I1', baseBranch: 'main' });
  const slot1 = await acquireJobWorktree({ repo: unitRepo, convBranch: conv.branch, baseCommit: ensured.head, jobBranch: 'job/cccc3333/j1', existingSlots: [] });
  const slot2 = await acquireJobWorktree({ repo: unitRepo, convBranch: conv.branch, baseCommit: ensured.head, jobBranch: 'job/cccc3333/j2', existingSlots: [slot1] });
  writeFileSync(path.join(slot1.path, 'src', 'a.txt'), 'a-from-j1\n');
  commitAll(slot1.path, 'job-p1: update a');
  writeFileSync(path.join(slot2.path, 'src', 'b.txt'), 'b-from-j2\n');
  commitAll(slot2.path, 'job-p2: update b');

  const m1 = await mergeJobToIntent({ repo: unitRepo, intentBranch: ensured.branch, jobPath: slot1.path, jobBranch: slot1.branch, jobId: 'job-p1', jobBase: slot1.base, scope: ['src/a.txt'] });
  const m2 = await mergeJobToIntent({ repo: unitRepo, intentBranch: ensured.branch, jobPath: slot2.path, jobBranch: slot2.branch, jobId: 'job-p2', jobBase: slot2.base, scope: ['src/b.txt'] });
  assert.equal(m1.status, 'merged');
  assert.equal(m2.status, 'merged');
  assert.equal(m2.fast_forward, false, 'second parallel job produces a conductor 2-parent merge commit');

  const jobsById = new Map([
    ['job-p1', { job_id: 'job-p1', status: 'completed', write: true, verification_status: 'verified', scope: ['src/a.txt'], cwd: unitRepo }],
    ['job-p2', { job_id: 'job-p2', status: 'completed', write: true, verification_status: 'verified', scope: ['src/b.txt'], cwd: unitRepo }],
  ]);
  const auditOk = await auditIntentCommits(unitRepo, 'main', ensured.branch, { jobsById });
  assert.equal(auditOk.ok, true, `legitimate conductor merge commit must pass audit, got: ${JSON.stringify(auditOk)}`);

  // If job-p2 is unverified, conductor merge commit + job-p2 commit must BOTH be caught
  jobsById.get('job-p2').verification_status = 'unreviewed';
  const auditFailUnrev = await auditIntentCommits(unitRepo, 'main', ensured.branch, { jobsById });
  assert.equal(auditFailUnrev.ok, false);
  assert.equal(auditFailUnrev.reason, 'unverified_commits');

  // Forged conductor merge commit with smuggled file edit must be rejected even if job-p1 & job-p2 are verified
  jobsById.get('job-p2').verification_status = 'verified';
  const p1Sha = git(unitRepo, 'rev-parse', slot1.branch).trim();
  const p2Sha = git(unitRepo, 'rev-parse', slot2.branch).trim();
  const forgeWt = path.join(tmp, 'forge-wt');
  git(unitRepo, 'worktree', 'add', '--detach', forgeWt, p1Sha);
  writeFileSync(path.join(forgeWt, 'src', 'smuggled.txt'), 'evil\n');
  git(forgeWt, 'add', '-A');
  const forgedTree = git(forgeWt, 'write-tree').trim();
  git(unitRepo, 'worktree', 'remove', '--force', forgeWt);
  const forgedCommit = git(unitRepo, 'commit-tree', forgedTree, '-p', p1Sha, '-p', p2Sha, '-m', '合并任务 job-p2（forged）').trim();
  git(unitRepo, 'update-ref', 'refs/heads/intent/cccc3333/I9', forgedCommit);
  const auditForged = await auditIntentCommits(unitRepo, 'main', 'intent/cccc3333/I9', { jobsById });
  assert.equal(auditForged.ok, false, 'forged conductor merge commit with extra edits must be rejected');
  assert.equal(auditForged.reason, 'unattributed_commits');
});

test('intent-merge #3: depends_on gate blocks B until A merges into main, then automatically cascades B into main once A merges', async () => {
  const { repo, stateDir, wtRoot } = createTempRepo('case3-depends-on');
  const sessionId = 'session-dddd4444-case3';
  const log = [userEvent('先建基础模块A，再基于A开发扩展模块B')];
  const h = createPluginHarness({ repo, stateDir, wtRoot, sessionId, log, perJob: true });

  await h.tools.get('codex_intent').execute({ action: 'open', quote: '先建基础模块A', tag: '基础模块A' }, h.exec);
  await h.tools.get('codex_intent').execute({ action: 'open', quote: '基于A开发扩展模块B', tag: '扩展模块B', depends_on: ['I1'] }, h.exec);

  // Job 1 on I1 creates src/dep-base.txt (unreviewed so far -> I1 NOT merged to main yet)
  const jobA = await h.runAndCompleteWrite({
    intent_id: 'I1',
    task: '创建基础模块 src/dep-base.txt',
    scope: ['src/dep-base.txt'],
  }, ({ cwd }) => {
    writeFileSync(path.join(cwd, 'src', 'dep-base.txt'), 'base-module-v1\n');
  });

  // Job 2 on I2 (depends_on I1) runs BEFORE I1 merges to main -> must branch off intent/dddd4444/I1!
  const jobB = await h.runAndCompleteWrite({
    intent_id: 'I2',
    task: '基于基础模块创建 src/dep-ext.txt',
    scope: ['src/dep-ext.txt'],
  }, ({ cwd }) => {
    assert.equal(existsSync(path.join(cwd, 'src', 'dep-base.txt')), true, 'I2 slot must see unmerged dependency I1 changes');
    const baseText = readFileSync(path.join(cwd, 'src', 'dep-base.txt'), 'utf8').trim();
    writeFileSync(path.join(cwd, 'src', 'dep-ext.txt'), `ext-on-${baseText}\n`);
  });

  // Verify B FIRST while A is still unreviewed -> B MUST wait and NOT merge into main!
  const revB = await h.reviewJob(jobB.jobId, 'verified', 'B verified first');
  assert.match(revB.next, /依赖的前置目的.*I1.*尚未并入主线/);
  assert.equal(existsSync(path.join(repo, 'src', 'dep-base.txt')), false, 'main must not have A yet');
  assert.equal(existsSync(path.join(repo, 'src', 'dep-ext.txt')), false, 'main must not have B before A merges');
  assert.equal(gitOk(repo, 'rev-parse', '--verify', '--quiet', 'refs/heads/intent/dddd4444/I2'), true);

  // Now verify A -> A merges into main AND B automatically cascades into main!
  const revA = await h.reviewJob(jobA.jobId, 'verified', 'A verified now');
  assert.match(revA.next, /目的 I1.*自动合并回/);
  assert.match(revA.next, /目的 I2.*自动合并回/);
  assert.equal(readFileSync(path.join(repo, 'src', 'dep-base.txt'), 'utf8'), 'base-module-v1\n');
  assert.equal(readFileSync(path.join(repo, 'src', 'dep-ext.txt'), 'utf8'), 'ext-on-base-module-v1\n');
  assert.equal(gitOk(repo, 'rev-parse', '--verify', '--quiet', 'refs/heads/intent/dddd4444/I1'), false);
  assert.equal(gitOk(repo, 'rev-parse', '--verify', '--quiet', 'refs/heads/intent/dddd4444/I2'), false);

  const listEnd = await h.tools.get('codex_intent').execute({ action: 'list' }, h.exec);
  assert.deepEqual(listEnd.intents.map((i) => [i.id, i.state]), [['I1', 'done'], ['I2', 'done']]);
});

test('intent-merge #4: main checkout dirty overlap stops without overwriting user file, then retry succeeds after cleanup', async () => {
  const { repo, stateDir, wtRoot } = createTempRepo('case4-dirty-overlap');
  const sessionId = 'session-eeee5555-case4';
  const log = [userEvent('修改配置文件 a.txt')];
  const h = createPluginHarness({ repo, stateDir, wtRoot, sessionId, log, perJob: true });

  await h.tools.get('codex_intent').execute({ action: 'open', quote: '修改配置文件 a.txt', tag: '改配置a' }, h.exec);

  const jobA = await h.runAndCompleteWrite({
    intent_id: 'I1',
    task: '修改 src/a.txt',
    scope: ['src/a.txt'],
  }, ({ cwd }) => {
    writeFileSync(path.join(cwd, 'src', 'a.txt'), 'a-from-intent\n');
  });

  // User has uncommitted local edits on src/a.txt in the main repo
  writeFileSync(path.join(repo, 'src', 'a.txt'), 'user-unsaved-edit\n');
  const mainBefore = git(repo, 'rev-parse', 'main').trim();

  const rev = await h.reviewJob(jobA.jobId, 'verified', 'verified');
  assert.match(rev.next, /未覆盖用户文件|重叠/);
  assert.equal(readFileSync(path.join(repo, 'src', 'a.txt'), 'utf8'), 'user-unsaved-edit\n', 'user file in main MUST NOT be overwritten');
  assert.equal(git(repo, 'rev-parse', 'main').trim(), mainBefore, 'main HEAD must not advance');

  const health = Object.values(h.readMergeHealth().entries).find((e) => e.source === 'intent_merge' && e.intent_id === 'I1');
  assert.ok(health, 'merge-health must record checkout_dirty_overlap for I1');
  assert.equal(health.status, 'blocked');
  assert.equal(health.reason, 'checkout_dirty_overlap');
  assert.deepEqual(health.files, ['src/a.txt']);

  // Also verify staged_changes blocks without overwriting
  git(repo, 'checkout', '--', 'src/a.txt');
  writeFileSync(path.join(repo, 'src', 'b.txt'), 'staged-unrelated\n');
  git(repo, 'add', 'src/b.txt');
  const stagedRes = await mergeIntentToMain({
    repo,
    intentBranch: 'intent/eeee5555/I1',
    baseBranch: 'main',
    intentId: 'I1',
    jobsById: new Map([[jobA.jobId, { job_id: jobA.jobId, status: 'completed', write: true, verification_status: 'verified', scope: ['src/a.txt'], cwd: repo }]]),
  });
  assert.equal(stagedRes.status, 'blocked');
  assert.equal(stagedRes.reason, 'staged_changes');
  git(repo, 'reset', '-q', 'HEAD', 'src/b.txt');
  git(repo, 'checkout', '--', 'src/b.txt');

  // Trigger periodic reconcile timer -> retryBlockedIntentMerges auto-merges I1, deletes branch, and clears merge-health!
  const reconcileTimer = h.intervals.find((t) => t.ms >= 60_000);
  assert.ok(reconcileTimer, 'periodic reconcile timer should exist');
  reconcileTimer.fn();

  let cleared = false;
  for (let i = 0; i < 60; i++) {
    if (Object.keys(h.readMergeHealth().entries).length === 0 &&
        readFileSync(path.join(repo, 'src', 'a.txt'), 'utf8') === 'a-from-intent\n') {
      cleared = true;
      break;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(cleared, true, 'retryBlockedIntentMerges must merge I1 and clear merge-health after main repo is cleaned');
  assert.equal(gitOk(repo, 'rev-parse', '--verify', '--quiet', 'refs/heads/intent/eeee5555/I1'), false);
  assert.equal(Object.keys(h.readMergeHealth().entries).length, 0, 'merge-health entry must be cleared');

  const listEnd = await h.tools.get('codex_intent').execute({ action: 'list' }, h.exec);
  assert.equal(listEnd.intents[0].state, 'done');
});

test('intent-merge #5: two intents editing same file conflict; later intent marked blocked with receipt hint while main stays unaffected', async () => {
  const { repo, stateDir, wtRoot } = createTempRepo('case5-conflict');
  const sessionId = 'session-ffff6666-case5';
  const log = [userEvent('目的A改共享文件，目的B也改同一个共享文件')];
  const h = createPluginHarness({ repo, stateDir, wtRoot, sessionId, log, perJob: true });

  await h.tools.get('codex_intent').execute({ action: 'open', quote: '目的A改共享文件', tag: 'A改共享' }, h.exec);
  await h.tools.get('codex_intent').execute({ action: 'open', quote: '目的B也改同一个共享文件', tag: 'B改共享' }, h.exec);

  const jobA = await h.runAndCompleteWrite({
    intent_id: 'I1',
    task: 'A 修改 src/shared.txt',
    scope: ['src/shared.txt'],
  }, ({ cwd }) => {
    writeFileSync(path.join(cwd, 'src', 'shared.txt'), 'line1-from-I1\nline2-initial\n');
  });
  const jobB = await h.runAndCompleteWrite({
    intent_id: 'I2',
    task: 'B 修改 src/shared.txt',
    scope: ['src/shared.txt'],
  }, ({ cwd }) => {
    writeFileSync(path.join(cwd, 'src', 'shared.txt'), 'line1-from-I2\nline2-initial\n');
  });

  // First intent merges cleanly into main
  const revA = await h.reviewJob(jobA.jobId, 'verified', 'I1 ok');
  assert.match(revA.next, /自动合并回/);
  const headAfterA = git(repo, 'rev-parse', 'main').trim();
  assert.equal(readFileSync(path.join(repo, 'src', 'shared.txt'), 'utf8'), 'line1-from-I1\nline2-initial\n');

  // Second intent conflicts with main -> marked blocked, main untouched, receipt tells planner to dispatch conflict-resolution job with intent_id I2
  const revB = await h.reviewJob(jobB.jobId, 'verified', 'I2 ok');
  assert.match(revB.next, /发生冲突/);
  assert.match(revB.next, /src\/shared\.txt/);
  assert.match(revB.next, /解冲突写单/);
  assert.match(revB.next, /I2/);
  assert.equal(git(repo, 'rev-parse', 'main').trim(), headAfterA, 'main HEAD must remain unaffected');
  assert.equal(readFileSync(path.join(repo, 'src', 'shared.txt'), 'utf8'), 'line1-from-I1\nline2-initial\n');
  assert.equal(git(repo, 'status', '--porcelain').trim(), '', 'main working tree must stay clean');

  const health = Object.values(h.readMergeHealth().entries).find((e) => e.source === 'intent_merge' && e.intent_id === 'I2');
  assert.ok(health, 'merge-health must record conflict for I2');
  assert.equal(health.status, 'conflict');
  assert.deepEqual(health.files, ['src/shared.txt']);

  const listMid = await h.tools.get('codex_intent').execute({ action: 'list' }, h.exec);
  assert.deepEqual(listMid.intents.map((i) => [i.id, i.state]), [['I1', 'done'], ['I2', 'blocked']]);

  // Verify Stage B intra-intent conflict leaves conflict markers in job slot and marks intent blocked
  const { repo: repoStageB } = createTempRepo('case5b-stage-b-conflict');
  const conv = await openWorktree({ repo: repoStageB, owner: 'session-12345678-0', maxUntracked: 10 });
  const ensured = await ensureIntentBranch({ repo: repoStageB, convBranch: conv.branch, intentId: 'I1', baseBranch: 'main' });
  const s1 = await acquireJobWorktree({ repo: repoStageB, convBranch: conv.branch, baseCommit: ensured.head, jobBranch: 'job/12345678/c1', existingSlots: [] });
  const s2 = await acquireJobWorktree({ repo: repoStageB, convBranch: conv.branch, baseCommit: ensured.head, jobBranch: 'job/12345678/c2', existingSlots: [s1] });
  writeFileSync(path.join(s1.path, 'src', 'shared.txt'), 'slot1-version\nline2-initial\n');
  commitAll(s1.path, 'job-c1: edit shared');
  writeFileSync(path.join(s2.path, 'src', 'shared.txt'), 'slot2-version\nline2-initial\n');
  commitAll(s2.path, 'job-c2: edit shared');

  const res1 = await mergeJobToIntent({ repo: repoStageB, intentBranch: ensured.branch, jobPath: s1.path, jobBranch: s1.branch, jobId: 'job-c1', jobBase: s1.base, scope: ['src/shared.txt'] });
  assert.equal(res1.status, 'merged');
  const res2 = await mergeJobToIntent({ repo: repoStageB, intentBranch: ensured.branch, jobPath: s2.path, jobBranch: s2.branch, jobId: 'job-c2', jobBase: s2.base, scope: ['src/shared.txt'] });
  assert.equal(res2.status, 'conflict');
  assert.deepEqual(res2.files, ['src/shared.txt']);
  assert.match(readFileSync(path.join(s2.path, 'src', 'shared.txt'), 'utf8'), /^<{7} /m, 'conflict markers must be left in slot s2');
  assert.equal(readFileSync(path.join(repoStageB, 'src', 'shared.txt'), 'utf8'), 'line1-initial\nline2-initial\n', 'main must remain untouched');
});

test('intent-merge #6: legacy path without intent_id keeps conv/<tag> behavior unchanged, and computeIntentState tracks intentBranchAhead', async () => {
  const { repo, stateDir, wtRoot } = createTempRepo('case6-legacy');
  const sessionId = 'session-77778888-case6';
  const log = [userEvent('直接改 src/a.txt，不建目的清单')];
  const h = createPluginHarness({ repo, stateDir, wtRoot, sessionId, log, perJob: true });

  // No codex_intent opened -> no intent_id -> legacy conv/<tag> path!
  const job = await h.runAndCompleteWrite({
    task: '更新 src/a.txt（旧路径）',
    scope: ['src/a.txt'],
  }, ({ cwd }) => {
    writeFileSync(path.join(cwd, 'src', 'a.txt'), 'a-from-legacy-conv\n');
  });

  assert.equal(job.job.context.routing.intent_id, undefined);
  assert.equal(job.job.context.routing.worktree_intent_branch, undefined);
  assert.equal(gitOk(repo, 'rev-parse', '--verify', '--quiet', 'refs/heads/conv/77778888'), true);
  assert.equal(Number(git(repo, 'rev-list', '--count', 'main..conv/77778888').trim()), 1, 'legacy perJob job merges into conv/<tag>');
  assert.equal(git(repo, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/intent/').trim(), '', 'no intent/* branch created when intent_id absent');

  const rev = await h.reviewJob(job.jobId, 'verified', 'legacy verified');
  assert.match(rev.next, /合并回/);
  assert.equal(readFileSync(path.join(repo, 'src', 'a.txt'), 'utf8'), 'a-from-legacy-conv\n');

  // Pure computeIntentState checks intentBranchAhead for ready_to_merge vs done
  const intent = { id: 'I1', tag: '测试', verbatim: [], depends_on: [], lifecycle: 'active' };
  const verifiedWriteJob = { job_id: 'j1', status: 'completed', verification_status: 'verified', context: { write: true }, worktree_commit: 'abc' };
  assert.equal(computeIntentState(intent, { jobs: [verifiedWriteJob], intentBranchAhead: 2 }).state, 'ready_to_merge');
  assert.equal(computeIntentState(intent, { jobs: [verifiedWriteJob], intentBranchAhead: 0 }).state, 'done');
  assert.equal(computeIntentState(intent, { jobs: [verifiedWriteJob], intentBranchMerged: false }).state, 'ready_to_merge');
  assert.equal(computeIntentState(intent, { jobs: [verifiedWriteJob], intentBranchMerged: true }).state, 'done');

  // buildSessionIntents uses real git intent branch ahead count
  const { repo: repoState, stateDir: sd2 } = createTempRepo('case6b-state');
  const conv2 = await openWorktree({ repo: repoState, owner: 'session-99990000-0', maxUntracked: 10 });
  const ensured2 = await ensureIntentBranch({ repo: repoState, convBranch: conv2.branch, intentId: 'I1', baseBranch: 'main' });
  const slot = await acquireJobWorktree({ repo: repoState, convBranch: conv2.branch, baseCommit: ensured2.head, jobBranch: 'job/99990000/s1', existingSlots: [] });
  writeFileSync(path.join(slot.path, 'src', 'a.txt'), 'a-branch-state\n');
  const sha = commitAll(slot.path, 'job-s1: update a');
  await mergeJobToIntent({ repo: repoState, intentBranch: ensured2.branch, jobPath: slot.path, jobBranch: slot.branch, jobId: 'job-s1', jobBase: slot.base, scope: ['src/a.txt'] });

  writeFileSync(path.join(sd2, 'session-worktrees.json'), JSON.stringify({
    [`session-99990000-0::${repoState.toLowerCase().replace(/\\/g, '/')}`]: {
      status: 'open', repo: repoState, path: conv2.path, branch: conv2.branch, base_branch: 'main',
    },
  }));
  writeFileSync(path.join(sd2, 'session-intents.json'), JSON.stringify({
    'session-99990000-0': {
      intents: [{ id: 'I1', tag: '分支状态', verbatim: [{ u: 'u1', quote: '分支状态', at: '2026-12-06T00:00:00Z' }], depends_on: [], lifecycle: 'active', created_at: '2026-12-06T00:00:00Z' }],
      job_links: {},
    },
  }));
  const mockJobs = [{
    job_id: 'job-s1', status: 'completed', execution_status: 'completed', verification_status: 'verified', worktree_commit: sha,
    context: { owner: 'session-99990000-0', write: true, intent_id: 'I1', worktree_repo: repoState, worktree_intent_branch: ensured2.branch },
  }];
  const snapBefore = await buildSessionIntents({ sessionId: 'session-99990000-0', stateDirectory: sd2, jobs: mockJobs, activeQuestions: [] });
  assert.equal(snapBefore.intents[0].state, 'ready_to_merge', 'unmerged intent branch with ahead > 0 must be ready_to_merge');

  const mergedRes = await mergeIntentToMain({
    repo: repoState, intentBranch: ensured2.branch, baseBranch: 'main', intentId: 'I1',
    jobsById: new Map([['job-s1', { job_id: 'job-s1', status: 'completed', write: true, verification_status: 'verified', scope: ['src/a.txt'], cwd: repoState }]]),
  });
  assert.equal(mergedRes.status, 'merged');
  const snapAfter = await buildSessionIntents({ sessionId: 'session-99990000-0', stateDirectory: sd2, jobs: mockJobs, activeQuestions: [] });
  assert.equal(snapAfter.intents[0].state, 'done', 'once intent branch is merged & deleted, state must become done');
});
